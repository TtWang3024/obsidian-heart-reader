'use strict';
/*
 * Heart Reader: offline text-to-speech for Obsidian using Kokoro.
 *
 * This file is hand-written and needs no build step.
 * - The plugin itself (this file, manifest.json, styles.css) is small and syncs with the vault.
 * - The speech runtime and the voice model are downloaded once per computer into a
 *   local folder outside the vault, then everything works offline.
 * - Speech is generated in a Web Worker so the editor stays responsive.
 * - A floating player shows the sentence being read, with sentence navigation,
 *   speed control and optional noise for listening practice. The sentence and word being
 *   read can also be highlighted in the note itself.
 */

const obsidian = require('obsidian');

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const HF_PREFIX = 'https://huggingface.co/';

// Runtime files are pinned to exact versions and verified by SHA-256 before use.
const RUNTIME_FILES = {
  kokoro: {
    file: 'kokoro.web.js',
    url: 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js',
    sha256: 'YGdxL+TEPNs2x2L4YKWrjZbqHZyIgkZkOOufPQ0gvo8=',
    type: 'text/javascript',
    label: 'speech library',
  },
  ortMjs: {
    file: 'ort-wasm-simd-threaded.jsep.mjs',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/ort-wasm-simd-threaded.jsep.mjs',
    sha256: 'CPuG7EM8eL+wMsXYSmi46OWo2BJo+jniQxQXmldnpbk=',
    type: 'text/javascript',
    label: 'runtime loader',
  },
  ortWasm: {
    file: 'ort-wasm-simd-threaded.jsep.wasm',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/ort-wasm-simd-threaded.jsep.wasm',
    sha256: 'xGZV6KlK/EUzjUyyuEBHX4jlAS1SRQmRblBQecAL+jk=',
    type: 'application/wasm',
    label: 'runtime',
  },
};

const QUALITIES = {
  gpu: { dtype: 'fp32', device: 'webgpu', label: 'GPU (fast, about 330 MB download)' },
  compact: { dtype: 'q8', device: 'wasm', label: 'CPU only (slower than real time, about 90 MB download)' },
};

// "auto" picks the GPU engine when the computer supports WebGPU.
function resolveQuality(setting) {
  if (setting === 'gpu' || setting === 'compact') return setting;
  return typeof navigator !== 'undefined' && navigator.gpu ? 'gpu' : 'compact';
}

const VOICES = {
  af_heart: 'Heart (American, female)',
  af_bella: 'Bella (American, female)',
  af_nicole: 'Nicole (American, female)',
  af_sarah: 'Sarah (American, female)',
  af_aoede: 'Aoede (American, female)',
  af_kore: 'Kore (American, female)',
  af_alloy: 'Alloy (American, female)',
  af_nova: 'Nova (American, female)',
  af_sky: 'Sky (American, female)',
  af_jessica: 'Jessica (American, female)',
  af_river: 'River (American, female)',
  am_michael: 'Michael (American, male)',
  am_fenrir: 'Fenrir (American, male)',
  am_puck: 'Puck (American, male)',
  am_echo: 'Echo (American, male)',
  am_eric: 'Eric (American, male)',
  am_liam: 'Liam (American, male)',
  am_onyx: 'Onyx (American, male)',
  am_adam: 'Adam (American, male)',
  bf_emma: 'Emma (British, female)',
  bf_isabella: 'Isabella (British, female)',
  bf_alice: 'Alice (British, female)',
  bf_lily: 'Lily (British, female)',
  bm_george: 'George (British, male)',
  bm_fable: 'Fable (British, male)',
  bm_lewis: 'Lewis (British, male)',
  bm_daniel: 'Daniel (British, male)',
};

const DEFAULT_SETTINGS = {
  voice: 'af_heart',
  speed: 1,
  quality: 'auto',
  fx: { noise: 0, muffle: 0, echo: 0, dropouts: 0, telephone: false },
  hideText: false,
  mixVoices: false,
  effect: 0,
  effects: null,
  noteHighlight: true,
  autoScroll: true,
  showMore: false,
  panelPos: null,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function sha256Base64(buffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let s = '';
  for (const b of digest) s += String.fromCharCode(b);
  return btoa(s);
}

async function readWithProgress(response, onProgress) {
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body) return await response.arrayBuffer();
  const reader = response.body.getReader();
  const parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    if (onProgress) onProgress(loaded, total);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out.buffer;
}

// Model files are requested by URL. Map each URL to a safe local file name.
function cacheKeyToName(key) {
  if (typeof key !== 'string' || !key.startsWith(HF_PREFIX)) return null;
  return 'models/' + key.slice(HF_PREFIX.length).replace(/[^A-Za-z0-9._-]+/g, '_');
}

function formatBytes(n) {
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
}

// ---------------------------------------------------------------------------
// Text helpers: Markdown to sentences, and word timing
// ---------------------------------------------------------------------------

const ABBREVIATIONS = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|St|vs|etc|e\.g|i\.e|Fig|Figs|Eq|Eqs|Ref|Refs|al|approx|ca|cf)\.$/i;
const CJK = /[　-〿぀-ヿ㐀-鿿豈-﫿＀-￯]+/g;

// What the voice should say for a sentence, when that differs from what is written.
// The voice library reads clock times only from 1:00 to 12:59, so 24-hour times and
// times with a leading zero are rewritten: "16:00" -> "4 PM", "16:30" -> "4:30 PM",
// "09:05" -> "9:05 AM", "00:00" -> "midnight".
function spokenForm(text) {
  return text.replace(/(^|[^\d:.])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])(\s*[ap]\.?m\b)?/gi, (m, pre, h, min, suffix) => {
    const hour = Number(h);
    if (suffix || (hour >= 1 && hour <= 12 && h[0] !== '0')) return m;
    if (hour === 0 && min === '00') return pre + 'midnight';
    const hour12 = hour % 12 || 12;
    return pre + hour12 + (min === '00' ? '' : ':' + min) + (hour < 12 ? ' AM' : ' PM');
  });
}

// Split one paragraph into sentences. Returns [start, end) index pairs.
function sentenceRanges(str) {
  const MAX = 280;
  const pieces = [];
  const re = /.+?(?:[.!?]+["')\]]*(?=\s|$)|$)\s*/g;
  let m;
  while ((m = re.exec(str)) && m[0].length) pieces.push([m.index, m.index + m[0].length]);
  const ranges = [];
  let carry = -1;
  pieces.forEach(([a, b], k) => {
    const from = carry >= 0 ? carry : a;
    // Do not end a sentence on "e.g." or "Fig." and similar.
    if (k < pieces.length - 1 && ABBREVIATIONS.test(str.slice(from, b).trim())) {
      carry = from;
      return;
    }
    carry = -1;
    // The voice model has a length limit, so break very long sentences at a comma or space.
    let x = from;
    while (b - x > MAX) {
      let cut = str.lastIndexOf(', ', x + MAX);
      if (cut < x + MAX * 0.4) cut = str.lastIndexOf(' ', x + MAX);
      if (cut <= x) cut = x + MAX - 1;
      ranges.push([x, cut + 1]);
      x = cut + 1;
    }
    ranges.push([x, b]);
  });
  return ranges;
}

// Turn a Markdown note into the sentences to read aloud.
//
// Skipped entirely: frontmatter, code blocks, formulas, tables, callouts, images, embeds,
// comments, link addresses, lines that hold only links, and non-English (CJK) text.
//
// Every character that is not spoken is masked in place, so each sentence and word keeps
// its position in the note. That is what lets the note itself be highlighted while reading.
// Returns [{ text, speak, paragraphEnd, from, to, words: [{ from, to }] }], where "speak" is
// what the voice says (see spokenForm) and "text" is what is written.
function parseForSpeech(source, baseOffset) {
  const base = baseOffset || 0;
  const DEL = '\u0000'; // a removed character that leaves no gap
  let s = String(source || '').replace(/\r\n?/g, '\n');
  const inLink = new Uint8Array(s.length);
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  const del = (m) => DEL.repeat(m.length);
  const rep = (re, fn) => {
    s = s.replace(re, fn);
  };

  // Blocks that are never read.
  rep(/^---\n[\s\S]*?\n---(?=\n|$)/, blank); // frontmatter
  rep(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1.*$/gm, blank); // fenced code
  rep(/^[ \t]*(```|~~~)[\s\S]*$/m, blank); // an unclosed code fence
  rep(/\$\$[\s\S]*?\$\$/g, blank); // display formulas
  rep(/\$[^$\n]+\$/g, blank); // inline formulas
  rep(/<!--[\s\S]*?-->/g, blank);
  rep(/%%[\s\S]*?%%/g, blank); // Obsidian comments
  rep(/!\[\[[^\]\n]*\]\]/g, blank); // embeds
  rep(/!\[[^\]\n]*\]\([^)\n]*\)/g, blank); // images

  // Tables, callouts and footnote definitions are found line by line.
  const lines = s.split('\n');
  const skip = new Uint8Array(lines.length);
  const tableRule = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('|') && tableRule.test(lines[i])) {
      skip[i] = 1;
      if (i > 0 && lines[i - 1].includes('|')) skip[i - 1] = 1;
      for (let j = i + 1; j < lines.length && lines[j].trim() && lines[j].includes('|'); j++) skip[j] = 1;
    } else if (/^\s*\|.*\|\s*$/.test(lines[i])) {
      skip[i] = 1;
    } else if (/^\s*>\s*\[![^\]]*\]/.test(lines[i])) {
      for (let j = i; j < lines.length && /^\s*>/.test(lines[j]); j++) skip[j] = 1;
    } else if (/^\[\^[^\]]+\]:/.test(lines[i])) {
      skip[i] = 1;
    }
  }
  s = lines.map((line, i) => (skip[i] ? blank(line) : line)).join('\n');

  // Links: keep the words, drop the address.
  const markLink = (from, length) => inLink.fill(1, from, from + length);
  rep(/\[\[([^\]|\n]*)\|([^\]\n]*)\]\]/g, (m, target, alias, offset) => {
    markLink(offset + target.length + 3, alias.length);
    return DEL.repeat(target.length + 3) + alias + DEL.repeat(2);
  });
  rep(/\[\[([^\]#|\n]*)(#[^\]\n]*)?\]\]/g, (m, target, heading, offset) => {
    markLink(offset + 2, target.length);
    return DEL.repeat(2) + target + DEL.repeat((heading || '').length + 2);
  });
  rep(/\[\^[^\]\n]*\]/g, del); // footnote marks
  rep(/\[([^\]\n]*)\]\(([^)\n]*)\)/g, (m, text, url, offset) => {
    markLink(offset + 1, text.length);
    return DEL + text + DEL.repeat(url.length + 3);
  });
  rep(/<https?:[^>\n]+>/g, blank);
  rep(/<\/?[A-Za-z][^>\n]*>/g, blank); // html tags
  rep(/\bhttps?:\/\/\S+/g, blank); // bare addresses

  // Markdown marks around the words.
  rep(/^[ \t]*(?:>[ \t]*)+/gm, blank); // quote marks
  rep(/^[ \t]*[-*_]{3,}[ \t]*$/gm, blank); // horizontal rules
  rep(/^[ \t]*#{1,6}[ \t]+/gm, blank); // heading marks
  rep(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[.\][ \t]+)?/gm, blank); // list and task marks
  rep(/[ \t]\^[A-Za-z0-9-]+[ \t]*$/gm, blank); // block ids
  rep(/`+/g, del);
  rep(/\*\*|__|~~|==/g, del);
  rep(/(^|[\s(\u0000])[*_](?=[^\s*_])([^*_\n]*?)[*_](?=$|[\s).,;:!?\u0000])/gm, (m, pre, inner) => pre + DEL + inner + DEL);
  rep(/(^|\s)#(?=[A-Za-z][\w/-]*)/g, (m, pre) => pre + DEL); // tags: read the word, not the #
  rep(CJK, blank);

  // Each line is one paragraph. Collapse it to spoken text while remembering positions.
  const out = [];
  let lineStart = 0;
  for (const line of s.split('\n')) {
    let str = '';
    const pos = [];
    let lastSpace = true;
    let spoken = false;
    let onlyLinks = true;
    for (let k = 0; k < line.length; k++) {
      const ch = line[k];
      if (ch === DEL) continue;
      if (ch === ' ' || ch === '\t') {
        if (!lastSpace) {
          str += ' ';
          pos.push(lineStart + k);
          lastSpace = true;
        }
        continue;
      }
      str += ch;
      pos.push(lineStart + k);
      lastSpace = false;
      if (/[A-Za-z0-9]/.test(ch)) {
        spoken = true;
        if (!inLink[lineStart + k]) onlyLinks = false;
      }
    }
    lineStart += line.length + 1;
    if (!spoken || onlyLinks) continue;

    const before = out.length;
    for (const range of sentenceRanges(str)) {
      let a = range[0];
      let b = range[1];
      while (a < b && str[a] === ' ') a++;
      while (b > a && str[b - 1] === ' ') b--;
      const text = str.slice(a, b);
      if (!/[A-Za-z0-9]/.test(text)) continue;
      const words = [];
      const wordRe = /\S+/g;
      let w;
      while ((w = wordRe.exec(text))) {
        words.push({ from: base + pos[a + w.index], to: base + pos[a + w.index + w[0].length - 1] + 1 });
      }
      out.push({ text, speak: spokenForm(text), paragraphEnd: false, from: base + pos[a], to: base + pos[b - 1] + 1, words });
    }
    if (out.length > before) out[out.length - 1].paragraphEnd = true;
  }
  return out;
}

// The voice model returns audio and the phonemes it spoke, but no word timings.
// Word timing is worked out in three steps:
//   1. Match each written word to the phoneme words spoken for it. A number such as "16:00"
//      is spoken as several words ("sixteen: zero zero"), so it takes several.
//   2. Share the speaking time between phonemes by their length.
//   3. Pin the punctuation marks to the pauses that can be heard in the audio.
const PHONEME_VOWEL = /[aeiouyæɑɒɔəɚɛɜɝɪʊʌᵻɐɨʉøœAIOWY]/;
const PHONEME_PAUSE = /[;:,.!?\u2014\u2026]/;
const PHONEME_OTHER_MARK = /["«»“”(){}\[\]¡¿]/;

function phonemeLength(piece) {
  let x = 0;
  for (const ch of piece) {
    if (ch === 'ˈ') x += 0.3;
    else if (ch === 'ˌ') x += 0.15;
    else if (ch === 'ː') x += 0.6;
    else if (/[̀-ͯ]/.test(ch) || PHONEME_OTHER_MARK.test(ch) || PHONEME_PAUSE.test(ch)) continue;
    else if (PHONEME_VOWEL.test(ch)) x += 1.3;
    else x += 1;
  }
  return x;
}

// Step 1: for each written word, how many phoneme words it uses. Returns counts per word.
function alignWordsToPhonemes(words, phonemeWords) {
  const W = words.length;
  const P = phonemeWords.length;
  if (W === P) return words.map(() => 1);
  const SAME_SOUND = 'bdfhklmnpstvwzɹ';
  const length = phonemeWords.map((p) => Math.max(0.5, phonemeLength(p)));
  const endsWithPause = (s) => /[;:,.!?\u2014\u2026]["')\]\u00bb\u201d]*$/.test(s);
  const expected = words.map((w) => {
    const letters = (w.match(/[A-Za-z]/g) || []).length;
    const digits = (w.match(/\d/g) || []).length;
    const symbols = (w.match(/[$£€%&@+=#\/]/g) || []).length;
    // Words that are spoken as several words: numbers, symbols, "e.g.", "kJ/mol".
    const grows = digits + symbols > 0 || /[A-Z]\.[A-Za-z]|[a-z]\.[a-z]|[a-z][A-Z]/.test(w);
    // Words in capitals such as "MD" are spelled out letter by letter.
    const spelled = /^[^A-Za-z]*[A-Z]{2,}[^a-z]*$/.test(w);
    let initial = grows ? '' : ((w.match(/^[^A-Za-z]*([A-Za-z])/) || [])[1] || '').toLowerCase();
    if (initial === 'r') initial = 'ɹ';
    if (!SAME_SOUND.includes(initial) || /^[^A-Za-z]*[A-Z]{2,}/.test(w)) initial = '';
    return { size: Math.max(1.5, letters * (spelled ? 3 : 1.05) + digits * 5 + symbols * 6), grows, initial };
  });
  const MAX_GROUP = 9;
  const INF = 1e9;
  // best[i][j]: lowest cost of matching the first i words to the first j phoneme words.
  const best = [];
  const take = [];
  for (let i = 0; i <= W; i++) {
    best.push(new Float64Array(P + 1).fill(INF));
    take.push(new Int16Array(P + 1));
  }
  best[0][0] = 0;
  for (let i = 1; i <= W; i++) {
    const e = expected[i - 1];
    const wordPause = endsWithPause(words[i - 1]);
    for (let j = 0; j <= P; j++) {
      // A word with no phoneme word of its own: the voice often runs two small words
      // together, such as "for the".
      if (best[i - 1][j] + 1.2 < best[i][j]) {
        best[i][j] = best[i - 1][j] + 1.2;
        take[i][j] = 0;
      }
      let sum = 0;
      for (let n = 1; n <= MAX_GROUP && n <= j; n++) {
        sum += length[j - n];
        if (best[i - 1][j - n] >= INF) continue;
        let cost = Math.abs(sum - e.size) / (e.size + 2);
        if (n > 1) cost += e.grows ? 0.05 * (n - 1) : 0.9 * (n - 1);
        const spokenPause = endsWithPause(phonemeWords[j - 1]);
        if (wordPause !== spokenPause) cost += 1.5;
        // Most consonant letters sound like themselves, which keeps words and sounds in step.
        if (e.initial) {
          const sound = phonemeWords[j - n].replace(/^[^A-Za-z\u0250-\u02af]+/, '')[0] || '';
          if (sound === e.initial) cost -= 0.5;
          else if (SAME_SOUND.includes(sound)) cost += 0.5;
        }
        if (best[i - 1][j - n] + cost < best[i][j]) {
          best[i][j] = best[i - 1][j - n] + cost;
          take[i][j] = n;
        }
      }
    }
  }
  if (best[W][P] >= INF) return null;
  const counts = new Array(W);
  for (let i = W, j = P; i > 0; i--) {
    counts[i - 1] = take[i][j];
    j -= take[i][j];
  }
  return counts;
}

function estimateWordTimes(text, samples, rate, phonemes) {
  const words = text.split(/\s+/).filter(Boolean);

  // Loudness in 10 ms steps, to find where speech starts, ends and pauses.
  const hop = Math.max(1, Math.round(rate * 0.01));
  const step = hop / rate;
  const frames = Math.floor(samples.length / hop);
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let peak = 0;
    const end = (f + 1) * hop;
    for (let i = f * hop; i < end; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    env[f] = peak;
  }
  const quiet = 0.02;
  let first = 0;
  while (first < frames && env[first] < quiet) first++;
  let last = frames - 1;
  while (last > first && env[last] < quiet) last--;
  if (first >= frames) {
    first = 0;
    last = Math.max(0, frames - 1);
  }
  const speechStart = first * step;
  const speechEnd = (last + 1) * step;
  // Pauses of at least 120 ms inside the speech. Shorter gaps are usually just consonants.
  const gaps = [];
  let run = -1;
  for (let f = first; f <= last; f++) {
    if (env[f] < quiet) {
      if (run < 0) run = f;
    } else {
      if (run >= 0 && f - run >= 12) gaps.push([run * step, f * step]);
      run = -1;
    }
  }

  // Spoken units in order: pieces of phonemes, and pause marks between them.
  // Without phonemes, fall back to the letters of the written words.
  let phonemeWords = String(phonemes || '').split(/\s+/).filter(Boolean);
  let counts = phonemeWords.length ? alignWordsToPhonemes(words, phonemeWords) : null;
  if (!counts) {
    phonemeWords = words.map((w) => w.replace(/\d/g, 'aaaa'));
    counts = words.map(() => 1);
  }
  const units = []; // { mark: bool, size, time }
  const firstUnitOf = []; // first unit of each phoneme word
  for (const word of phonemeWords) {
    firstUnitOf.push(units.length);
    let piece = '';
    for (const ch of word) {
      if (PHONEME_PAUSE.test(ch)) {
        if (piece) units.push({ mark: false, size: Math.max(0.5, phonemeLength(piece)) });
        piece = '';
        if (units.length && !units[units.length - 1].mark) units.push({ mark: true, size: 0 });
      } else {
        piece += ch;
      }
    }
    if (piece) units.push({ mark: false, size: Math.max(0.5, phonemeLength(piece)) });
  }
  while (units.length && units[units.length - 1].mark) units.pop(); // marks at the very end
  const marks = [];
  units.forEach((u, k) => {
    if (u.mark) marks.push(k);
  });

  // Lay the units out in time. "pinned" maps a mark to the pause it was matched with.
  const layout = (pinned) => {
    let t0 = speechStart;
    let from = 0;
    const fill = (to, t1) => {
      let total = 0;
      for (let k = from; k < to; k++) total += units[k].mark ? 1.5 : units[k].size;
      let acc = 0;
      for (let k = from; k < to; k++) {
        units[k].time = t0 + ((t1 - t0) * acc) / (total || 1);
        acc += units[k].mark ? 1.5 : units[k].size;
      }
    };
    for (const k of marks) {
      const gap = pinned.get(k);
      if (!gap) continue;
      fill(k, gap[0]);
      units[k].time = gap[0];
      from = k + 1;
      t0 = gap[1];
    }
    fill(units.length, speechEnd);
  };

  // Match marks to pauses in order, by closeness in time. Some marks have no audible
  // pause, and a few pauses belong to no mark, so both may be left unmatched.
  const match = () => {
    const M = marks.length;
    const G = gaps.length;
    const limit = Math.max(1, (speechEnd - speechStart) * 0.15);
    const cost = [];
    const move = [];
    for (let m = 0; m <= M; m++) {
      cost.push(new Float64Array(G + 1));
      move.push(new Int8Array(G + 1));
      for (let g = 0; g <= G; g++) {
        if (m === 0 && g === 0) continue;
        let bestCost = Infinity;
        let bestMove = 0;
        if (m > 0 && cost[m - 1][g] + 0.25 < bestCost) {
          bestCost = cost[m - 1][g] + 0.25;
          bestMove = 1; // mark without a pause
        }
        if (g > 0 && cost[m][g - 1] + 0.7 < bestCost) {
          bestCost = cost[m][g - 1] + 0.7;
          bestMove = 2; // pause without a mark
        }
        if (m > 0 && g > 0) {
          const distance = Math.abs(units[marks[m - 1]].time - gaps[g - 1][0]);
          if (distance <= limit && cost[m - 1][g - 1] + distance < bestCost) {
            bestCost = cost[m - 1][g - 1] + distance;
            bestMove = 3;
          }
        }
        cost[m][g] = bestCost;
        move[m][g] = bestMove;
      }
    }
    const pinned = new Map();
    for (let m = M, g = G; m > 0 || g > 0; ) {
      const step = move[m][g];
      if (step === 3) {
        pinned.set(marks[m - 1], gaps[g - 1]);
        m--;
        g--;
      } else if (step === 1) m--;
      else g--;
    }
    return pinned;
  };

  let pinned = new Map();
  layout(pinned);
  if (marks.length && gaps.length) {
    // Two rounds: the second starts from the better layout of the first.
    for (let round = 0; round < 2; round++) {
      pinned = match();
      layout(pinned);
    }
  }

  // Each written word starts with its first phoneme word.
  const starts = [];
  let p = 0;
  for (let i = 0; i < words.length; i++) {
    const unit = p < firstUnitOf.length ? units[Math.min(firstUnitOf[p], units.length - 1)] : null;
    let time = unit ? unit.time : starts.length ? starts[starts.length - 1] : speechStart;
    // A word that shares its sound with the word before it gets the second half of it.
    if (counts[i] === 0 && i > 0) time = (starts[i - 1] + (unit ? unit.time : speechEnd)) / 2;
    starts.push(time);
    p += counts[i];
  }
  return { words, starts, speechStart, speechEnd, alignedToPauses: pinned.size, counts };
}

// ---------------------------------------------------------------------------
// Worker: runs inside a Web Worker. Must be fully self-contained.
// ---------------------------------------------------------------------------

function workerMain() {
  'use strict';

  // Obsidian may expose Node inside workers. The speech library must take its browser path.
  try {
    if (typeof process !== 'undefined') {
      Object.defineProperty(self, 'process', { value: undefined, configurable: true, writable: true });
    }
  } catch (e) {
    /* ignore */
  }

  let rpcSeq = 0;
  const rpcPending = new Map();
  function rpc(message, transfer) {
    return new Promise((resolve) => {
      const id = ++rpcSeq;
      rpcPending.set(id, resolve);
      message.rpc = id;
      self.postMessage(message, transfer || []);
    });
  }

  // Replace the browser cache with one backed by the host (a local folder on disk).
  // Both the model loader and the voice loader use caches.open(...).match / put.
  const hostCache = {
    async match(request) {
      const key = typeof request === 'string' ? request : request.url;
      const r = await rpc({ type: 'cache-get', key });
      if (!r.found) return undefined;
      return new Response(r.buffer, {
        status: 200,
        headers: { 'content-length': String(r.buffer.byteLength) },
      });
    },
    async put(request, response) {
      const key = typeof request === 'string' ? request : request.url;
      const buffer = await response.arrayBuffer();
      await rpc({ type: 'cache-put', key, buffer }, [buffer]);
    },
  };
  Object.defineProperty(self, 'caches', {
    value: { open: async () => hostCache },
    configurable: true,
  });

  // When offline, optional model files should count as "missing" instead of crashing the load.
  const realFetch = self.fetch.bind(self);
  self.fetch = async (input, init) => {
    try {
      return await realFetch(input, init);
    } catch (e) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.startsWith('https://huggingface.co/')) {
        return new Response('', { status: 404, statusText: 'Offline' });
      }
      throw e;
    }
  };

  let tts = null;
  let kokoro = null;
  let queue = Promise.resolve();

  async function init(cfg) {
    const mod = await import(cfg.kokoroUrl);
    kokoro = mod;
    mod.env.wasmPaths = { mjs: cfg.ortMjsUrl, wasm: cfg.ortWasmUrl };
    tts = await mod.KokoroTTS.from_pretrained(cfg.modelId, {
      dtype: cfg.dtype,
      device: cfg.device,
      progress_callback: (p) => {
        if (p && p.status === 'progress' && /\.onnx$/.test(p.file || '')) {
          self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
        }
      },
    });
  }

  // One sentence in, one audio clip out. The streaming call is used because it also reports
  // the phonemes (the sounds actually spoken), which the word highlight is timed from.
  async function synthesize(m) {
    const splitter = new kokoro.TextSplitterStream();
    splitter.push(m.text);
    splitter.close();
    const parts = [];
    const phonemes = [];
    let rate = 24000;
    let total = 0;
    for await (const chunk of tts.stream(splitter, { voice: m.voice, speed: m.speed })) {
      parts.push(chunk.audio.audio);
      total += chunk.audio.audio.length;
      rate = chunk.audio.sampling_rate;
      phonemes.push(chunk.phonemes || '');
    }
    if (!parts.length) throw new Error('No audio was produced.');
    let samples = parts[0];
    if (parts.length > 1) {
      samples = new Float32Array(total);
      let offset = 0;
      for (const part of parts) {
        samples.set(part, offset);
        offset += part.length;
      }
    }
    return { samples, rate, phonemes: phonemes.join(' ') };
  }

  async function generate(m) {
    const started = performance.now();
    try {
      const r = await synthesize(m);
      self.postMessage(
        { type: 'result', id: m.id, samples: r.samples, rate: r.rate, phonemes: r.phonemes, ms: performance.now() - started },
        [r.samples.buffer]
      );
    } catch (e) {
      self.postMessage({ type: 'gen-error', id: m.id, message: String((e && e.message) || e) });
    }
  }

  self.onmessage = (event) => {
    const m = event.data;
    if (m.reply) {
      const resolve = rpcPending.get(m.reply);
      rpcPending.delete(m.reply);
      if (resolve) resolve(m);
      return;
    }
    if (m.type === 'init') {
      init(m.cfg).then(
        () => self.postMessage({ type: 'ready' }),
        (e) => self.postMessage({ type: 'fatal', message: String((e && e.message) || e) })
      );
    } else if (m.type === 'gen') {
      // The model handles one request at a time.
      queue = queue.then(() => generate(m));
    }
  };
}

// ---------------------------------------------------------------------------
// Engine: owns the worker and the local file store. No Obsidian or Node APIs here.
// ---------------------------------------------------------------------------

class Engine {
  /**
   * store: { get(name) -> ArrayBuffer|null, put(name, ArrayBuffer) }
   * handlers: { onStatus(text) }
   */
  constructor(store, handlers) {
    this.store = store;
    this.handlers = handlers;
    this.worker = null;
    this.ready = null;
    this.quality = null;
    this.urls = [];
    this.seq = 0;
    this.pending = new Map();
  }

  start(quality) {
    if (this.ready && this.quality === quality) return this.ready;
    this.dispose();
    this.quality = quality;
    const ready = this._start(quality).catch((e) => {
      if (this.ready === ready) this.dispose();
      throw e;
    });
    this.ready = ready;
    return ready;
  }

  async _runtimeFile(spec) {
    const name = 'runtime/' + spec.file;
    let buffer = await this.store.get(name);
    if (buffer && (await sha256Base64(buffer)) !== spec.sha256) buffer = null;
    if (!buffer) {
      this.handlers.onStatus('Downloading ' + spec.label + '…');
      let response;
      try {
        response = await fetch(spec.url);
      } catch (e) {
        throw new Error('The voice engine is not installed yet and needs internet for the first download.');
      }
      if (!response.ok) throw new Error('Download failed (' + response.status + ') for ' + spec.file);
      buffer = await readWithProgress(response, (loaded, total) => {
        if (total) this.handlers.onStatus('Downloading ' + spec.label + ' ' + Math.round((100 * loaded) / total) + '%');
      });
      if ((await sha256Base64(buffer)) !== spec.sha256) {
        throw new Error('Integrity check failed for ' + spec.file + '. Nothing was installed.');
      }
      await this.store.put(name, buffer);
    }
    const url = URL.createObjectURL(new Blob([buffer], { type: spec.type }));
    this.urls.push(url);
    return url;
  }

  async _start(quality) {
    const q = QUALITIES[quality] || QUALITIES.compact;
    const kokoroUrl = await this._runtimeFile(RUNTIME_FILES.kokoro);
    const ortMjsUrl = await this._runtimeFile(RUNTIME_FILES.ortMjs);
    const ortWasmUrl = await this._runtimeFile(RUNTIME_FILES.ortWasm);
    this.handlers.onStatus('Loading voice…');

    const workerUrl = URL.createObjectURL(
      new Blob(['(' + workerMain.toString() + ')();'], { type: 'text/javascript' })
    );
    this.urls.push(workerUrl);
    const worker = new Worker(workerUrl, { type: 'module', name: 'heart-reader' });
    this.worker = worker;

    await new Promise((resolve, reject) => {
      worker.onerror = (e) => reject(new Error((e && e.message) || 'The speech worker failed to start.'));
      worker.onmessage = (event) => {
        this._onMessage(worker, event.data, resolve, reject).catch((e) => reject(e));
      };
      worker.postMessage({
        type: 'init',
        cfg: { kokoroUrl, ortMjsUrl, ortWasmUrl, modelId: MODEL_ID, dtype: q.dtype, device: q.device },
      });
    });
  }

  async _onMessage(worker, m, resolveReady, rejectReady) {
    switch (m.type) {
      case 'cache-get': {
        const name = cacheKeyToName(m.key);
        const buffer = name ? await this.store.get(name) : null;
        worker.postMessage({ reply: m.rpc, found: !!buffer, buffer }, buffer ? [buffer] : []);
        break;
      }
      case 'cache-put': {
        const name = cacheKeyToName(m.key);
        if (name) await this.store.put(name, m.buffer);
        worker.postMessage({ reply: m.rpc });
        break;
      }
      case 'progress':
        if (m.total) {
          this.handlers.onStatus('Downloading voice model ' + Math.round((100 * m.loaded) / m.total) + '%');
        }
        break;
      case 'ready':
        resolveReady();
        break;
      case 'fatal':
        rejectReady(new Error(m.message));
        break;
      case 'result': {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (p) p.resolve({ samples: m.samples, rate: m.rate, phonemes: m.phonemes || '', ms: m.ms });
        break;
      }
      case 'gen-error': {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (p) p.reject(new Error(m.message));
        break;
      }
    }
  }

  // Generate the audio for one sentence.
  generate(text, voice, speed) {
    return new Promise((resolve, reject) => {
      if (!this.worker) {
        reject(new Error('The voice engine is not running.'));
        return;
      }
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'gen', id, text, voice, speed });
    });
  }

  dispose() {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.ready = null;
    for (const p of this.pending.values()) p.reject(new Error('The voice engine was stopped.'));
    this.pending.clear();
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls = [];
  }
}

// ---------------------------------------------------------------------------
// AudioOut: plays one sentence at a time and applies the listening-challenge effects.
// ---------------------------------------------------------------------------

class AudioOut {
  constructor() {
    this.ctx = null;
    this.source = null;
    this.startedAt = 0;
    this.fx = { noise: 0, muffle: 0, echo: 0, dropouts: 0, telephone: false };
    this.noiseActive = false;
  }

  _init() {
    if (this.ctx) return;
    const ctx = new AudioContext();
    this.ctx = ctx;
    // voice -> highpass -> lowpass x2 -> dropouts -> voice level -> dry ---------> master
    //                                                           \-> echo -> wet -> master
    // noise -> noise level ------------------------------------------------------> master
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.lowpass = ctx.createBiquadFilter();
    this.lowpass.type = 'lowpass';
    this.lowpass2 = ctx.createBiquadFilter();
    this.lowpass2.type = 'lowpass';
    this.dropGain = ctx.createGain();
    this.voiceGain = ctx.createGain();
    this.dryGain = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.wetGain.gain.value = 0;
    this.echo = ctx.createConvolver();
    this.echo.buffer = this._echoBuffer(ctx);
    this.master = ctx.createGain();
    this.noiseGain = ctx.createGain();
    this.noiseGain.gain.value = 0;

    this.highpass.connect(this.lowpass);
    this.lowpass.connect(this.lowpass2);
    this.lowpass2.connect(this.dropGain);
    this.dropGain.connect(this.voiceGain);
    this.voiceGain.connect(this.dryGain);
    this.dryGain.connect(this.master);
    this.voiceGain.connect(this.echo);
    this.echo.connect(this.wetGain);
    this.wetGain.connect(this.master);
    this.noiseGain.connect(this.master);
    this.master.connect(ctx.destination);

    const noise = ctx.createBufferSource();
    noise.buffer = this._noiseBuffer(ctx);
    noise.loop = true;
    noise.connect(this.noiseGain);
    noise.start();
    this._apply(0);
  }

  // Noise shaped like speech: most of its energy sits where the voice is (about 100 Hz to
  // 4 kHz), so it covers the words instead of rumbling underneath them.
  _noiseBuffer(ctx) {
    const rate = ctx.sampleRate;
    const length = rate * 6;
    const buffer = ctx.createBuffer(1, length, rate);
    const data = buffer.getChannelData(0);
    const lowpassStep = 1 - Math.exp((-2 * Math.PI * 900) / rate);
    const highpassStep = 1 - Math.exp((-2 * Math.PI * 120) / rate);
    let low = 0;
    let rumble = 0;
    let sum = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      low += lowpassStep * (white - low);
      rumble += highpassStep * (low - rumble);
      data[i] = low - rumble;
      sum += data[i] * data[i];
    }
    // Bring the noise to a known loudness (0.1 RMS) and fade the loop ends together.
    const scale = 0.1 / Math.sqrt(sum / length);
    const fade = Math.round(rate * 0.05);
    for (let i = 0; i < length; i++) {
      let edge = 1;
      if (i < fade) edge = i / fade;
      else if (i > length - fade) edge = (length - i) / fade;
      data[i] *= scale * edge;
    }
    return buffer;
  }

  // The echo of a large hall: two seconds of fading noise.
  _echoBuffer(ctx) {
    const rate = ctx.sampleRate;
    const length = rate * 2;
    const buffer = ctx.createBuffer(2, length, rate);
    for (let channel = 0; channel < 2; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.exp((-i / rate) * 3.2);
      }
    }
    return buffer;
  }

  // Filter and level settings for the current effects.
  _targets() {
    const fx = this.fx;
    // Muffle 0 leaves the voice untouched; muffle 1 keeps only sound below about 300 Hz.
    let low = fx.muffle > 0 ? 5000 * Math.pow(300 / 5000, fx.muffle) : 20000;
    let high = 10;
    if (fx.telephone) {
      high = 300;
      low = Math.min(low, 3400);
    }
    return {
      low,
      high,
      // At about 0.25 the noise is as loud as the voice; at 1 it is far louder.
      noise: this.noiseActive ? fx.noise * 1.9 : 0,
      voice: 1 - 0.5 * fx.noise,
      wet: fx.echo * 4,
      dry: 1 - 0.5 * fx.echo,
    };
  }

  _apply(seconds) {
    if (!this.ctx) return;
    const t = this._targets();
    const now = this.ctx.currentTime;
    const set = (param, value) => {
      if (seconds > 0) param.setTargetAtTime(value, now, seconds);
      else param.value = value;
    };
    set(this.lowpass.frequency, t.low);
    set(this.lowpass2.frequency, t.low);
    set(this.highpass.frequency, t.high);
    set(this.noiseGain.gain, t.noise);
    set(this.voiceGain.gain, t.voice);
    set(this.wetGain.gain, t.wet);
    set(this.dryGain.gain, t.dry);
  }

  setFx(fx) {
    this.fx = {
      noise: fx.noise || 0,
      muffle: fx.muffle || 0,
      echo: fx.echo || 0,
      dropouts: fx.dropouts || 0,
      telephone: !!fx.telephone,
    };
    this._apply(0.05);
  }

  setNoiseActive(active) {
    if (this.noiseActive === active) return;
    this.noiseActive = active;
    this._apply(0.08);
  }

  // "Bad connection": cut short random pieces out of the sentence.
  _scheduleDropouts(start, duration) {
    const gain = this.dropGain.gain;
    gain.cancelScheduledValues(0);
    gain.setValueAtTime(1, start);
    const amount = this.fx.dropouts;
    if (!(amount > 0)) return;
    let t = start + 0.2;
    for (;;) {
      t += (-Math.log(1 - Math.random()) * 1) / (0.4 + 3 * amount);
      const length = 0.05 + Math.random() * (0.08 + 0.2 * amount);
      if (t + length > start + duration) break;
      gain.setValueAtTime(0, t);
      gain.setValueAtTime(1, t + length);
      t += length + 0.08;
    }
  }

  play(samples, rate, onEnded) {
    this._init();
    this.stopVoice();
    const ctx = this.ctx;
    const buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.highpass);
    source.onended = () => {
      if (this.source !== source) return;
      this.source = null;
      onEnded();
    };
    this.startedAt = ctx.currentTime + 0.02;
    this._scheduleDropouts(this.startedAt, buffer.duration);
    source.start(this.startedAt);
    this.source = source;
  }

  // Seconds of the current sentence that have been played.
  elapsed() {
    return this.source && this.ctx ? Math.max(0, this.ctx.currentTime - this.startedAt) : 0;
  }

  stopVoice() {
    const source = this.source;
    this.source = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch (e) {
        /* already stopped */
      }
    }
  }

  pause() {
    if (this.ctx) this.ctx.suspend();
  }

  resume() {
    this._init();
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  close() {
    this.stopVoice();
    if (this.ctx) this.ctx.close();
    this.ctx = null;
  }
}

// ---------------------------------------------------------------------------
// Reader: the reading session. Generates sentences ahead and plays them in order.
// ---------------------------------------------------------------------------

const SPEEDS = [0.8, 1, 1.2, 1.5, 2];
const MIX_VOICES = ['af_heart', 'am_michael', 'bf_emma', 'bm_george', 'af_bella', 'am_fenrir'];

class Reader {
  /**
   * opts: { quality() -> 'auto'|'gpu'|'compact', onChange(), onError(message) }
   * state: 'idle' | 'loading' | 'buffering' | 'playing' | 'finished'
   */
  constructor(store, opts) {
    this.opts = opts;
    this.engine = new Engine(store, {
      onStatus: (text) => {
        this.statusText = text;
        this._changed();
      },
    });
    this.audio = new AudioOut();
    this.voice = 'af_heart';
    this.speed = 1;
    this.mixVoices = false;
    this.sentences = [];
    this.cache = new Map();
    this.index = 0;
    this.state = 'idle';
    this.paused = false;
    this.statusText = '';
    this.session = 0;
    this.generating = false;
    this.playToken = 0;
    this.gapTimer = null;
    this.gpuFailed = false;
    this.errorShown = false;
  }

  _changed() {
    if (this.opts.onChange) this.opts.onChange();
  }

  _setState(state) {
    this.state = state;
    this.audio.setNoiseActive(state === 'playing');
    this._changed();
  }

  get active() {
    return this.state === 'buffering' || this.state === 'playing' || this.state === 'finished';
  }

  // In automatic mode, fall back to the CPU engine if the GPU one fails.
  async _startEngine() {
    const setting = this.opts.quality ? this.opts.quality() : 'auto';
    const quality = this.gpuFailed ? 'compact' : resolveQuality(setting);
    try {
      await this.engine.start(quality);
    } catch (e) {
      if (quality !== 'gpu' || setting === 'gpu') throw e;
      console.warn('Heart Reader: GPU engine failed, using the CPU engine instead.', e);
      this.gpuFailed = true;
      await this.engine.start('compact');
    }
  }

  // Begin reading. Takes Markdown text, or sentences from parseForSpeech, and optionally
  // the sentence to start from.
  // Returns false when there is nothing to read.
  start(input, startIndex) {
    this.stop();
    const sentences = Array.isArray(input) ? input : parseForSpeech(input);
    if (!sentences.length) return false;
    const session = ++this.session;
    this.sentences = sentences;
    this.index = Math.max(0, Math.min(sentences.length - 1, startIndex || 0));
    this.errorShown = false;
    this.statusText = '';
    this._setState('loading');
    this.audio.resume();
    this._startEngine().then(
      () => {
        if (session !== this.session) return;
        this._setState('buffering');
        this._pump();
      },
      (e) => {
        if (session !== this.session) return;
        this._setState('idle');
        if (this.opts.onError) this.opts.onError(String((e && e.message) || e));
      }
    );
    return true;
  }

  _voiceFor(i) {
    if (!this.mixVoices) return this.voice;
    return MIX_VOICES[(i * 7 + this.session * 3) % MIX_VOICES.length];
  }

  // Index of the next sentence worth generating, or -1 when enough audio is waiting.
  _nextToGenerate() {
    let ahead = 0;
    for (let i = this.index; i < this.sentences.length && i < this.index + 14; i++) {
      const entry = this.cache.get(i);
      if (!entry) return i;
      ahead += entry.duration;
      if (ahead > 45) return -1;
    }
    return -1;
  }

  _pump() {
    if (this.generating || !this.active) return;
    const i = this._nextToGenerate();
    if (i < 0) return;
    const session = this.session;
    const speed = this.speed;
    const voice = this._voiceFor(i);
    const sentence = this.sentences[i];
    this.generating = true;
    const finish = (entry) => {
      if (session !== this.session) return;
      this.generating = false;
      // Drop audio made with settings that changed while it was being generated.
      if (entry && speed === this.speed && voice === this._voiceFor(i)) {
        this.cache.set(i, entry);
        for (const key of this.cache.keys()) if (key < this.index - 30) this.cache.delete(key);
        if (this.state === 'buffering' && this._readyToPlay()) this._playCurrent();
      }
      this._pump();
    };
    this.engine.generate(sentence.speak || sentence.text, voice, speed).then(
      (r) => {
        const timing = estimateWordTimes(sentence.text, r.samples, r.rate, r.phonemes);
        finish({
          samples: r.samples,
          rate: r.rate,
          duration: r.samples.length / r.rate,
          speed,
          voice,
          timing,
          ms: r.ms,
        });
      },
      (e) => {
        if (session !== this.session) return;
        if (!this.errorShown && this.opts.onError) {
          this.errorShown = true;
          this.opts.onError('Could not read one sentence: ' + String((e && e.message) || e));
        }
        // Skip the sentence with a short silence so reading can go on.
        const samples = new Float32Array(2400);
        finish({
          samples,
          rate: 24000,
          duration: 0.1,
          speed,
          voice,
          timing: estimateWordTimes(sentence.text, samples, 24000),
          ms: 0,
        });
      }
    );
  }

  // After a wait, a very short sentence holds back until the next one is ready too,
  // so reading does not stop again right after it starts.
  _readyToPlay() {
    const entry = this.cache.get(this.index);
    if (!entry) return false;
    return entry.duration >= 3.5 || this.index >= this.sentences.length - 1 || this.cache.has(this.index + 1);
  }

  _playCurrent() {
    const token = ++this.playToken;
    clearTimeout(this.gapTimer);
    this.audio.stopVoice();
    const entry = this.cache.get(this.index);
    if (!entry || entry.speed !== this.speed || entry.voice !== this._voiceFor(this.index)) {
      this.cache.delete(this.index);
      this._setState('buffering');
      this._pump();
      return;
    }
    this._setState('playing');
    this.audio.play(entry.samples, entry.rate, () => {
      if (token !== this.playToken) return;
      if (this.index >= this.sentences.length - 1) {
        this._setState('finished');
        return;
      }
      const gap = this.sentences[this.index].paragraphEnd ? 0.4 : 0.15;
      const advance = () => {
        if (token !== this.playToken) return;
        // Paused between two sentences: move on only after resuming.
        if (this.paused) {
          this.afterResume = advance;
          return;
        }
        this.index++;
        this._playCurrent();
      };
      this.gapTimer = setTimeout(advance, (gap * 1000) / Math.max(1, this.speed));
    });
    this._pump();
  }

  // Move to a sentence and play it. Navigation also resumes a paused reading.
  jump(i) {
    if (!this.active) return;
    this.index = Math.max(0, Math.min(this.sentences.length - 1, i));
    this.afterResume = null;
    if (this.paused) {
      this.paused = false;
      this.audio.resume();
    }
    this._playCurrent();
  }

  next() {
    if (this.index < this.sentences.length - 1) this.jump(this.index + 1);
  }

  prev() {
    this.jump(this.index - 1);
  }

  repeat() {
    this.jump(this.index);
  }

  togglePause() {
    if (this.state === 'finished') {
      this.jump(0);
      return;
    }
    if (!this.active) return;
    this.paused = !this.paused;
    if (this.paused) this.audio.pause();
    else this.audio.resume();
    this._changed();
    if (!this.paused && this.afterResume) {
      const advance = this.afterResume;
      this.afterResume = null;
      advance();
    }
  }

  // Audio is generated at the chosen speed, so a change applies from the next sentence.
  _invalidate() {
    const keep = this.state === 'playing' ? this.cache.get(this.index) : null;
    this.cache.clear();
    if (keep) this.cache.set(this.index, keep);
    // The sentence being played keeps its old settings until it ends.
    if (keep) {
      keep.speed = this.speed;
      keep.voice = this._voiceFor(this.index);
    }
    this._pump();
    this._changed();
  }

  setSpeed(speed) {
    if (speed === this.speed) return;
    this.speed = speed;
    this._invalidate();
  }

  setVoice(voice) {
    if (voice === this.voice) return;
    this.voice = voice;
    this._invalidate();
  }

  setMixVoices(on) {
    if (!!on === this.mixVoices) return;
    this.mixVoices = !!on;
    this._invalidate();
  }

  setFx(fx) {
    this.audio.setFx(fx);
  }

  // Index of the word being spoken in the current sentence, or -1.
  wordIndex() {
    if (this.state !== 'playing') return -1;
    const entry = this.cache.get(this.index);
    if (!entry || !this.audio.source) return -1;
    const t = this.audio.elapsed();
    const starts = entry.timing.starts;
    let w = -1;
    for (let i = 0; i < starts.length; i++) {
      if (starts[i] <= t + 0.03) w = i;
      else break;
    }
    return w;
  }

  // Reading position from 0 to 1 over the whole text.
  progress() {
    const n = this.sentences.length;
    if (!n) return 0;
    if (this.state === 'finished') return 1;
    let inside = 0;
    const entry = this.cache.get(this.index);
    if (this.state === 'playing' && entry && this.audio.source) {
      inside = Math.min(1, this.audio.elapsed() / entry.duration);
    }
    return (this.index + inside) / n;
  }

  // Estimated seconds of reading left.
  secondsLeft() {
    if (this.state === 'finished') return 0;
    let chars = 0;
    let seconds = 0;
    for (const [i, entry] of this.cache) {
      chars += this.sentences[i].text.length;
      seconds += entry.duration + 0.2;
    }
    const perChar = chars > 40 ? seconds / chars : 0.068 / this.speed;
    let left = 0;
    for (let i = this.index; i < this.sentences.length; i++) left += this.sentences[i].text.length;
    const entry = this.cache.get(this.index);
    const done = entry && this.audio.source ? this.audio.elapsed() : 0;
    return Math.max(0, left * perChar - done);
  }

  stop() {
    this.session++;
    this.playToken++;
    clearTimeout(this.gapTimer);
    this.audio.stopVoice();
    this.generating = false;
    this.afterResume = null;
    this.cache.clear();
    this.sentences = [];
    this.index = 0;
    if (this.paused) {
      this.paused = false;
      if (this.audio.ctx) this.audio.resume();
    }
    this._setState('idle');
  }

  dispose() {
    this.stop();
    this.engine.dispose();
    this.audio.close();
  }
}

// ---------------------------------------------------------------------------
// Panel: the floating player window.
// ---------------------------------------------------------------------------

const FX_SLIDERS = [
  ['noise', 'Noise volume'],
  ['muffle', 'Muffle'],
  ['echo', 'Echo (large hall)'],
  ['dropouts', 'Bad connection'],
];
const NO_EFFECT = { noise: 0, muffle: 0, echo: 0, dropouts: 0, telephone: false };
// Starting points for the three effects. Each one is replaced by whatever the user sets.
const DEFAULT_EFFECTS = [
  { noise: 0.1, muffle: 0.3, echo: 0, dropouts: 0, telephone: false },
  { noise: 0.2, muffle: 0.5, echo: 0.2, dropouts: 0, telephone: false },
  { noise: 0.35, muffle: 0.65, echo: 0.4, dropouts: 0.3, telephone: false },
];

// The listening challenge has four buttons: Off and three effects the user sets up.
// prefs.effect is 0 (off) or 1 to 3; prefs.effects holds the three remembered effects.
// This fills in anything missing and sets prefs.fx to the effect in use.
function prepareEffects(prefs) {
  const firstRun = !Array.isArray(prefs.effects);
  const earlier = prefs.fx || {};
  prefs.effects = [0, 1, 2].map((i) => Object.assign({}, DEFAULT_EFFECTS[i], firstRun ? null : prefs.effects[i]));
  if (firstRun) {
    // Settings from an earlier version become Effect 1.
    prefs.effect = 0;
    if (earlier.telephone || FX_SLIDERS.some(([key]) => earlier[key] > 0)) {
      prefs.effects[0] = Object.assign({}, NO_EFFECT, earlier);
      prefs.effect = 1;
    }
  }
  if (![0, 1, 2, 3].includes(prefs.effect)) prefs.effect = 0;
  prefs.fx = Object.assign({}, prefs.effect ? prefs.effects[prefs.effect - 1] : NO_EFFECT);
  return prefs.fx;
}

function formatTime(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

class Panel {
  /**
   * prefs: { speed, fx: { noise, muffle, telephone }, hideText, noteHighlight, autoScroll,
   *          mixVoices, showMore, panelPos }
   * hooks: { save(), close(), icon(el, name), tick(), isSelection(), readWhole() }
   */
  constructor(reader, prefs, hooks) {
    this.reader = reader;
    this.prefs = prefs;
    prepareEffects(prefs);
    this.hooks = hooks || {};
    this.el = null;
    this.visible = false;
    this.shownIndex = -1;
    this.shownSentences = null;
    this.shownWord = -1;
    this.frame = 0;
  }

  _el(tag, cls, text, parent) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    if (parent) parent.appendChild(el);
    return el;
  }

  _button(parent, cls, label, icon, fallback, onClick) {
    const b = this._el('button', 'hr-btn ' + cls, '', parent);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    this._icon(b, icon, fallback);
    b.addEventListener('click', onClick);
    return b;
  }

  _icon(el, icon, fallback) {
    el.textContent = '';
    if (icon && this.hooks.icon) this.hooks.icon(el, icon);
    else el.textContent = fallback;
  }

  _save() {
    if (this.hooks.save) this.hooks.save();
  }

  _build() {
    const reader = this.reader;
    const prefs = this.prefs;
    const el = this._el('div', 'heart-reader-panel');
    el.tabIndex = 0;
    this.el = el;

    // Header: drag handle, status and close.
    const header = this._el('div', 'hr-header', '', el);
    this._el('span', 'hr-title', '♥ Heart Reader', header);
    this.statusEl = this._el('span', 'hr-state', '', header);
    this.wholeBtn = this._el('button', 'hr-chip hr-whole', 'Read whole note', header);
    this.wholeBtn.type = 'button';
    this.wholeBtn.title = 'You are listening to a selection. Continue with the whole note from here.';
    this.wholeBtn.addEventListener('click', () => {
      if (this.hooks.readWhole) this.hooks.readWhole();
    });
    this._button(header, 'hr-close', 'Stop and close', 'x', '×', () => {
      if (this.hooks.close) this.hooks.close();
    });
    this._makeDraggable(header);

    // Text: previous, current and next sentence.
    const text = this._el('div', 'hr-text', '', el);
    this.prevEl = this._el('div', 'hr-line hr-near', '', text);
    this.curEl = this._el('div', 'hr-line hr-current', '', text);
    this.nextEl = this._el('div', 'hr-line hr-near', '', text);
    this.prevEl.addEventListener('click', () => reader.prev());
    this.nextEl.addEventListener('click', () => reader.next());

    // Progress bar. Click anywhere on it to jump.
    this.barEl = this._el('div', 'hr-bar', '', el);
    this.barEl.title = 'Click to jump';
    this.fillEl = this._el('div', 'hr-fill', '', this.barEl);
    this.barEl.addEventListener('click', (e) => {
      const rect = this.barEl.getBoundingClientRect();
      const n = reader.sentences.length;
      if (!n || !rect.width) return;
      reader.jump(Math.min(n - 1, Math.floor(((e.clientX - rect.left) / rect.width) * n)));
    });
    const meta = this._el('div', 'hr-meta', '', el);
    this.countEl = this._el('span', '', '', meta);
    this.leftEl = this._el('span', '', '', meta);

    // Transport and speed.
    const controls = this._el('div', 'hr-controls', '', el);
    const transport = this._el('div', 'hr-group', '', controls);
    this._button(transport, '', 'Previous sentence', 'skip-back', '⏮', () => reader.prev());
    this.playEl = this._button(transport, 'hr-play', 'Pause or resume', 'pause', '⏸', () => reader.togglePause());
    this._button(transport, '', 'Next sentence', 'skip-forward', '⏭', () => reader.next());
    this._button(transport, '', 'Repeat this sentence', 'rotate-ccw', '↻', () => reader.repeat());
    const speeds = this._el('div', 'hr-group hr-speeds', '', controls);
    this.speedEls = SPEEDS.map((speed) => {
      const b = this._el('button', 'hr-chip', speed.toFixed(1) + '×', speeds);
      b.type = 'button';
      b.title = 'Speed ' + speed.toFixed(1) + ' times. Applies from the next sentence.';
      b.addEventListener('click', () => {
        prefs.speed = speed;
        reader.setSpeed(speed);
        this._save();
        this.render();
      });
      return b;
    });

    // Listening challenge: Off, and three effects that remember their own sliders.
    const challenge = this._el('div', 'hr-challenge', '', el);
    this._el('span', 'hr-label', 'Listening challenge', challenge);
    const presets = this._el('div', 'hr-group', '', challenge);
    this.presetEls = ['Off', 'Effect 1', 'Effect 2', 'Effect 3'].map((label, k) => {
      const b = this._el('button', 'hr-chip', label, presets);
      b.type = 'button';
      b.addEventListener('click', () => {
        prefs.effect = k;
        this._fxChanged();
      });
      return b;
    });
    this.moreBtn = this._el('button', 'hr-chip hr-more-btn', 'Adjust', challenge);
    this.moreBtn.title = 'Show or hide the sliders for noise, muffle, echo and bad connection';
    this.moreBtn.type = 'button';
    this.moreBtn.addEventListener('click', () => {
      prefs.showMore = !prefs.showMore;
      this._save();
      this.render();
    });

    // Switches for following the text.
    const follow = this._el('div', 'hr-challenge', '', el);
    this._el('span', 'hr-label', 'Follow along', follow);
    const followGroup = this._el('div', 'hr-group', '', follow);
    const toggle = (label, title, get, set) => {
      const b = this._el('button', 'hr-chip', label, followGroup);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', () => {
        set(!get());
        this._save();
        this.render();
      });
      b._get = get;
      return b;
    };
    this.toggleEls = [
      toggle('Text here', 'Show or hide the text in this player', () => !prefs.hideText, (v) => {
        prefs.hideText = !v;
      }),
      toggle('Highlight in note', 'Highlight the sentence and word in the note itself', () => prefs.noteHighlight, (v) => {
        prefs.noteHighlight = v;
      }),
      toggle('Auto-scroll', 'Scroll the note to follow the reading', () => prefs.autoScroll, (v) => {
        prefs.autoScroll = v;
      }),
    ];

    // Fine controls.
    this.moreEl = this._el('div', 'hr-more', '', el);
    this.hintEl = this._el('div', 'hr-hint', '', this.moreEl);
    const slider = (label, key) => {
      const row = this._el('label', 'hr-row', '', this.moreEl);
      this._el('span', 'hr-label', label, row);
      const input = this._el('input', '', '', row);
      input.type = 'range';
      input.min = '0';
      input.max = '1';
      input.step = '0.05';
      input.addEventListener('input', () => {
        // A change is stored in the effect that is selected.
        if (!prefs.effect) return;
        prefs.effects[prefs.effect - 1][key] = Number(input.value);
        this._fxChanged();
      });
      return input;
    };
    this.sliderEls = {};
    for (const [key, label] of FX_SLIDERS) this.sliderEls[key] = slider(label, key);
    const checks = this._el('div', 'hr-checks', '', this.moreEl);
    const check = (label, get, set) => {
      const row = this._el('label', 'hr-check', '', checks);
      const input = this._el('input', '', '', row);
      input.type = 'checkbox';
      this._el('span', '', label, row);
      input.addEventListener('change', () => {
        set(input.checked);
        this._save();
        this.render();
      });
      input._get = get;
      return input;
    };
    this.checkEls = [
      check('Telephone sound', () => prefs.fx.telephone, (v) => {
        if (!prefs.effect) return;
        prefs.effects[prefs.effect - 1].telephone = v;
        reader.setFx(prepareEffects(prefs));
      }),
      check('Mix voices', () => prefs.mixVoices, (v) => {
        prefs.mixVoices = v;
        reader.setMixVoices(v);
      }),
    ];

    // Keys while the panel has focus.
    el.addEventListener('keydown', (e) => {
      if (e.target && e.target.tagName === 'INPUT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      let handled = true;
      if (e.key === ' ') reader.togglePause();
      else if (e.key === 'ArrowLeft') reader.prev();
      else if (e.key === 'ArrowRight') reader.next();
      else if (e.key === 'r' || e.key === 'R') reader.repeat();
      else handled = false;
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    document.body.appendChild(el);
  }

  _fxChanged() {
    this.reader.setFx(prepareEffects(this.prefs));
    this._save();
    this.render();
  }

  _makeDraggable(handle) {
    let drag = null;
    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = this.el.getBoundingClientRect();
      drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      this.dragging = true;
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
      if (!drag) return;
      this._place(e.clientX - drag.dx, e.clientY - drag.dy);
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      this.dragging = false;
      const rect = this.el.getBoundingClientRect();
      this.prefs.panelPos = { x: Math.round(rect.left), y: Math.round(rect.top) };
      this.home = this.prefs.panelPos;
      this._save();
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  // Position the panel, keeping it inside the window.
  _place(x, y) {
    const rect = this.el.getBoundingClientRect();
    const maxX = Math.max(0, window.innerWidth - rect.width);
    const maxY = Math.max(0, window.innerHeight - rect.height);
    this.el.style.left = Math.min(maxX, Math.max(0, x)) + 'px';
    this.el.style.top = Math.min(maxY, Math.max(0, y)) + 'px';
  }

  show() {
    if (!this.el) this._build();
    this.el.style.display = '';
    this.visible = true;
    this.render();
    const rect = this.el.getBoundingClientRect();
    const pos = this.prefs.panelPos;
    // "home" is where the panel wants to be. It moves up only as far as needed to stay
    // inside the window, and goes back when there is room again.
    this.home = pos || { x: window.innerWidth - rect.width - 32, y: window.innerHeight - rect.height - 64 };
    this._place(this.home.x, this.home.y);
    if (!this.frame) this._loop();
  }

  hide() {
    this.visible = false;
    if (this.el) this.el.style.display = 'none';
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  destroy() {
    this.hide();
    if (this.el) this.el.remove();
    this.el = null;
  }

  _loop() {
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (!this.visible) return;
      this._tick();
      this._loop();
    });
  }

  // Runs every frame: move the word highlight and the progress bar.
  _tick() {
    const reader = this.reader;
    const w = reader.wordIndex();
    if (w !== this.shownWord) {
      const spans = this.curEl.children;
      if (this.shownWord >= 0 && spans[this.shownWord]) spans[this.shownWord].classList.remove('is-now');
      if (w >= 0 && spans[w]) spans[w].classList.add('is-now');
      for (let i = 0; i < spans.length; i++) spans[i].classList.toggle('is-done', w >= 0 && i < w);
      this.shownWord = w;
    }
    this.fillEl.style.width = (reader.progress() * 100).toFixed(2) + '%';
    if (this.hooks.tick) this.hooks.tick();
  }

  // Runs when the reading state changes.
  render() {
    if (!this.el || !this.visible) return;
    const reader = this.reader;
    const prefs = this.prefs;
    const n = reader.sentences.length;
    const i = reader.index;

    let status = '';
    if (reader.state === 'loading') status = reader.statusText || 'Preparing voice…';
    else if (reader.state === 'buffering') status = 'Generating speech…';
    else if (reader.state === 'finished') status = 'Finished';
    else if (reader.paused) status = 'Paused';
    const selection = !!(this.hooks.isSelection && this.hooks.isSelection());
    if (selection && !status) status = 'Selection';
    this.statusEl.textContent = status;
    this.wholeBtn.style.display = selection ? '' : 'none';

    if (this.shownIndex !== i || this.shownSentences !== reader.sentences) {
      this.shownIndex = i;
      this.shownSentences = reader.sentences;
      this.shownWord = -1;
      this.prevEl.textContent = i > 0 ? reader.sentences[i - 1].text : '';
      this.nextEl.textContent = i < n - 1 ? reader.sentences[i + 1].text : '';
      this.curEl.textContent = '';
      const words = n ? reader.sentences[i].text.split(/\s+/).filter(Boolean) : [];
      words.forEach((word, k) => {
        this._el('span', 'hr-word', word, this.curEl);
        if (k < words.length - 1) this.curEl.appendChild(document.createTextNode(' '));
      });
    }
    const hide = !!prefs.hideText;
    this.el.classList.toggle('is-text-hidden', hide);

    this.countEl.textContent = n ? 'Sentence ' + (i + 1) + ' of ' + n : '';
    this.leftEl.textContent = n && reader.state !== 'loading' ? formatTime(reader.secondsLeft()) + ' left' : '';

    const showPlay = reader.paused || reader.state === 'finished';
    if (this.playShown !== showPlay) {
      this.playShown = showPlay;
      this._icon(this.playEl, showPlay ? 'play' : 'pause', showPlay ? '▶' : '⏸');
    }
    SPEEDS.forEach((speed, k) => this.speedEls[k].classList.toggle('is-on', speed === reader.speed));
    const percent = (value) => Math.round((value || 0) * 100) + '%';
    this.presetEls.forEach((b, k) => {
      b.classList.toggle('is-on', k === prefs.effect);
      if (k > 0) {
        const e = prefs.effects[k - 1];
        b.title =
          'Noise ' + percent(e.noise) + ', muffle ' + percent(e.muffle) + ', echo ' + percent(e.echo) +
          ', bad connection ' + percent(e.dropouts) + (e.telephone ? ', telephone' : '');
      }
    });
    for (const b of this.toggleEls) b.classList.toggle('is-on', !!b._get());
    this.moreBtn.classList.toggle('is-on', !!prefs.showMore);
    this.moreEl.style.display = prefs.showMore ? '' : 'none';
    const off = !prefs.effect;
    this.hintEl.textContent = off
      ? 'Choose Effect 1, 2 or 3 to set it up.'
      : 'Effect ' + prefs.effect + ' remembers these settings.';
    for (const [key] of FX_SLIDERS) {
      this.sliderEls[key].value = String(prefs.fx[key] || 0);
      this.sliderEls[key].disabled = off;
    }
    for (const input of this.checkEls) input.checked = !!input._get();
    this.checkEls[0].disabled = off;
    // A long sentence makes the panel taller, so keep it inside the window.
    if (this.home && !this.dragging) this._place(this.home.x, this.home.y);
    this._tick();
  }
}

// ---------------------------------------------------------------------------
// DomHighlighter: highlights the spoken sentence and word in rendered text
// (reading view) without changing the page, using the CSS Custom Highlight API.
// ---------------------------------------------------------------------------

const HIGHLIGHT_SENTENCE = 'heart-reader-sentence';
const HIGHLIGHT_WORD = 'heart-reader-word';
const NOT_SPOKEN = 'pre, table, .math, mjx-container, .callout, .frontmatter, .metadata-container, .footnote-ref, .footnotes, .heart-reader-panel';

class DomHighlighter {
  constructor() {
    this.key = null;
    this.found = null;
    this.cursor = 0;
    this.win = null;
  }

  // Collect the visible text with collapsed spaces, remembering where each character lives.
  _index(container) {
    const doc = container.ownerDocument;
    const walker = doc.createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes = [];
    const nodeOf = [];
    const offsetOf = [];
    let text = '';
    let lastSpace = true;
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest(NOT_SPOKEN)) continue;
      const value = node.nodeValue;
      const n = nodes.length;
      nodes.push(node);
      for (let k = 0; k < value.length; k++) {
        const ch = value[k];
        if (ch === ' ' || ch === '\n' || ch === '\t' || ch === ' ') {
          if (lastSpace) continue;
          lastSpace = true;
          text += ' ';
        } else {
          lastSpace = false;
          text += ch;
        }
        nodeOf.push(n);
        offsetOf.push(k);
      }
    }
    return { text, nodes, nodeOf, offsetOf };
  }

  _range(index, a, b) {
    const doc = index.nodes[0].ownerDocument;
    const range = doc.createRange();
    range.setStart(index.nodes[index.nodeOf[a]], index.offsetOf[a]);
    range.setEnd(index.nodes[index.nodeOf[b - 1]], index.offsetOf[b - 1] + 1);
    return range;
  }

  _locate(container, sentenceText) {
    const index = this._index(container);
    if (!index.nodes.length) return null;
    let at = index.text.indexOf(sentenceText, this.cursor);
    if (at < 0) at = index.text.indexOf(sentenceText);
    let exact = true;
    let length = sentenceText.length;
    if (at < 0) {
      // The page shows this sentence a little differently. Find it by its first words.
      exact = false;
      const head = sentenceText.split(' ').slice(0, 5).join(' ');
      if (head.length < 12) return null;
      at = index.text.indexOf(head, this.cursor);
      if (at < 0) at = index.text.indexOf(head);
      if (at < 0) return null;
      length = Math.min(sentenceText.length, index.text.length - at);
    }
    this.cursor = at;
    const words = [];
    if (exact) {
      const re = /\S+/g;
      let m;
      while ((m = re.exec(sentenceText))) words.push([at + m.index, at + m.index + m[0].length]);
    }
    return { index, at, length, words, firstNode: index.nodes[index.nodeOf[at]] };
  }

  /**
   * Highlight a sentence (and one of its words) inside container.
   * opts: { highlight, scroll }. Returns true when the sentence was found on the page.
   */
  show(container, key, sentenceText, wordIndex, opts) {
    const win = container.ownerDocument.defaultView;
    if (!win || !win.CSS || !win.CSS.highlights || !win.Highlight) return false;
    const sentenceChanged = key !== this.key || !this.found || !this.found.firstNode.isConnected;
    if (sentenceChanged) {
      this.key = key;
      this.found = this._locate(container, sentenceText);
    }
    const found = this.found;
    this.win = win;
    if (!found || !opts.highlight) {
      win.CSS.highlights.delete(HIGHLIGHT_SENTENCE);
      win.CSS.highlights.delete(HIGHLIGHT_WORD);
    }
    if (!found) return false;
    const sentenceRange = this._range(found.index, found.at, found.at + found.length);
    if (opts.highlight) {
      win.CSS.highlights.set(HIGHLIGHT_SENTENCE, new win.Highlight(sentenceRange));
      const word = found.words[wordIndex];
      if (word) win.CSS.highlights.set(HIGHLIGHT_WORD, new win.Highlight(this._range(found.index, word[0], word[1])));
      else win.CSS.highlights.delete(HIGHLIGHT_WORD);
    }
    if (opts.scroll) this._scrollTo(sentenceRange, win);
    return true;
  }

  // Scroll only when the sentence is near the edge or out of view.
  _scrollTo(range, win) {
    let scroller = range.startContainer.parentElement;
    while (scroller) {
      const overflow = win.getComputedStyle(scroller).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 1) break;
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    const rect = range.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const height = view.height;
    if (rect.top < view.top + height * 0.15 || rect.bottom > view.bottom - height * 0.25) {
      scroller.scrollBy({ top: rect.top - (view.top + height * 0.3), behavior: 'smooth' });
    }
  }

  clear() {
    if (this.win && this.win.CSS && this.win.CSS.highlights) {
      this.win.CSS.highlights.delete(HIGHLIGHT_SENTENCE);
      this.win.CSS.highlights.delete(HIGHLIGHT_WORD);
    }
    this.key = null;
    this.found = null;
    this.cursor = 0;
  }
}

// ---------------------------------------------------------------------------
// DiskStore: the per-computer folder that holds the runtime and the voice model.
// ---------------------------------------------------------------------------

function localDataDir() {
  const os = require('os');
  const path = require('path');
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Heart Reader');
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Heart Reader');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'heart-reader');
}

class DiskStore {
  constructor(dir) {
    this.dir = dir;
    this.fs = require('fs');
    this.path = require('path');
  }

  _file(name) {
    return this.path.join(this.dir, ...name.split('/'));
  }

  async get(name) {
    try {
      const data = await this.fs.promises.readFile(this._file(name));
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    } catch (e) {
      return null;
    }
  }

  async put(name, buffer) {
    const file = this._file(name);
    await this.fs.promises.mkdir(this.path.dirname(file), { recursive: true });
    const tmp = file + '.part';
    await this.fs.promises.writeFile(tmp, new Uint8Array(buffer));
    await this.fs.promises.rename(tmp, file);
  }

  async size() {
    let total = 0;
    const walk = async (dir) => {
      let entries;
      try {
        entries = await this.fs.promises.readdir(dir, { withFileTypes: true });
      } catch (e) {
        return;
      }
      for (const entry of entries) {
        const full = this.path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else total += (await this.fs.promises.stat(full)).size;
      }
    };
    await walk(this.dir);
    return total;
  }

  async clear() {
    await this.fs.promises.rm(this.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// NoteHighlighter: shows the spoken sentence and word in the note itself and scrolls
// the note along. Editing view uses editor decorations; reading view uses DomHighlighter.
// Nothing in the note is changed.
// ---------------------------------------------------------------------------

class NoteHighlighter {
  constructor(plugin) {
    this.plugin = plugin;
    this.dom = new DomHighlighter();
    this.cm = null;
    this.cmView = null;
    this.view = null;
    this.signature = '';
    this.key = null;
  }

  // Editor extension that draws the marks. Obsidian provides the CodeMirror modules.
  extension() {
    try {
      const { StateField, StateEffect } = require('@codemirror/state');
      const { Decoration, EditorView } = require('@codemirror/view');
      const setMarks = StateEffect.define();
      const sentenceMark = Decoration.mark({ class: 'heart-reader-note-sentence' });
      const wordMark = Decoration.mark({ class: 'heart-reader-note-word' });
      const field = StateField.define({
        create: () => Decoration.none,
        update(value, tr) {
          value = value.map(tr.changes);
          for (const effect of tr.effects) {
            if (!effect.is(setMarks)) continue;
            const v = effect.value;
            const length = tr.state.doc.length;
            const marks = [];
            if (v && v.sTo > v.sFrom && v.sTo <= length) {
              marks.push(sentenceMark.range(v.sFrom, v.sTo));
              if (v.wTo > v.wFrom && v.wTo <= length) marks.push(wordMark.range(v.wFrom, v.wTo));
            }
            value = Decoration.set(marks, true);
          }
          return value;
        },
        provide: (f) => EditorView.decorations.from(f),
      });
      this.cm = { setMarks, EditorView };
      return field;
    } catch (e) {
      console.warn('Heart Reader: highlighting in the editor is not available.', e);
      return null;
    }
  }

  // Remember which note is being read. "offsets" is false when positions do not match the note.
  attach(view, offsets) {
    this.clear();
    this.view = view;
    this.path = view && view.file ? view.file.path : null;
    this.offsets = offsets;
    this.docLength = view && view.editor ? view.editor.getValue().length : -1;
  }

  // Called every frame by the player. Does nothing unless the sentence, word or a switch changed.
  update() {
    const view = this.view;
    if (!view) return;
    const reader = this.plugin.reader;
    const prefs = this.plugin.settings;
    const sentence = reader.sentences[reader.index];
    if (!sentence || reader.state === 'idle' || reader.state === 'loading') return;
    const mode = view.getMode();
    const word = reader.wordIndex();
    const key = reader.session + ':' + reader.index;
    const signature = [key, word, prefs.noteHighlight ? 1 : 0, prefs.autoScroll ? 1 : 0, mode].join(':');
    const now = Date.now();
    const retry = this.retryAt && now >= this.retryAt;
    if (signature === this.signature && !retry) return;
    this.signature = signature;
    this.retryAt = 0;

    const sentenceChanged = key !== this.key;
    if (sentenceChanged) {
      this.key = key;
      this.tries = 0;
    }
    const scrollTurnedOn = prefs.autoScroll && !this.lastAutoScroll;
    this.lastAutoScroll = prefs.autoScroll;
    const scroll = prefs.autoScroll && (sentenceChanged || scrollTurnedOn || this.tries > 0);

    // The note was closed or replaced by another one.
    if (!view.containerEl.isConnected || !view.file || view.file.path !== this.path) {
      this._clearMarks();
      return;
    }

    if (mode === 'source') {
      this.dom.clear();
      const cm = view.editor && view.editor.cm;
      if (!cm || !this.cm || !this.offsets) return;
      // If the note was edited, positions no longer match, so stop marking it.
      if (cm.state.doc.length !== this.docLength) {
        this._clearMarks();
        return;
      }
      const w = word >= 0 ? sentence.words[word] : null;
      const marks = prefs.noteHighlight
        ? { sFrom: sentence.from, sTo: sentence.to, wFrom: w ? w.from : 0, wTo: w ? w.to : 0 }
        : null;
      const effects = [this.cm.setMarks.of(marks)];
      if (scroll) {
        const margin = Math.round(cm.dom.clientHeight * 0.3);
        effects.push(this.cm.EditorView.scrollIntoView(sentence.from, { y: 'nearest', yMargin: margin }));
      }
      cm.dispatch({ effects });
      this.cmView = cm;
    } else {
      this._clearEditorMarks();
      const container = view.previewMode && view.previewMode.containerEl;
      if (!container) return;
      const found = this.dom.show(container, key, sentence.text, word, { highlight: prefs.noteHighlight, scroll });
      // Reading view only draws the part of the note near the screen. If the sentence is
      // not drawn yet, jump to its line and look again shortly.
      if (!found && this.tries < 4) {
        this.tries++;
        if (this.tries === 1 && prefs.autoScroll && this.offsets && view.editor) {
          try {
            view.previewMode.applyScroll(view.editor.offsetToPos(sentence.from).line);
          } catch (e) {
            /* ignore */
          }
        }
        this.retryAt = now + 250;
      }
    }
  }

  _clearEditorMarks() {
    const cm = this.cmView;
    this.cmView = null;
    if (!cm || !this.cm) return;
    try {
      cm.dispatch({ effects: [this.cm.setMarks.of(null)] });
    } catch (e) {
      /* the editor is gone */
    }
  }

  _clearMarks() {
    this.dom.clear();
    this._clearEditorMarks();
  }

  clear() {
    this._clearMarks();
    this.view = null;
    this.signature = '';
    this.key = null;
    this.retryAt = 0;
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

class HeartReaderPlugin extends obsidian.Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    this.settings.fx = Object.assign({}, DEFAULT_SETTINGS.fx, saved.fx);
    prepareEffects(this.settings);
    if (!SPEEDS.includes(this.settings.speed)) this.settings.speed = 1;

    this.store = new DiskStore(localDataDir());
    this.reader = new Reader(this.store, {
      quality: () => this.settings.quality,
      onChange: () => {
        if (this.panel) this.panel.render();
        if (this.highlighter && this.reader.state === 'idle') this.highlighter.clear();
        this.renderStatus();
      },
      onError: (message) => new obsidian.Notice('Heart Reader: ' + message, 10000),
    });
    this.reader.voice = this.settings.voice;
    this.reader.speed = this.settings.speed;
    this.reader.mixVoices = !!this.settings.mixVoices;
    this.reader.setFx(this.settings.fx);

    this.panel = new Panel(this.reader, this.settings, {
      save: () => this.saveSettingsSoon(),
      close: () => this.stop(),
      icon: (el, name) => obsidian.setIcon(el, name),
      tick: () => this.highlighter.update(),
      isSelection: () => !!(this.where && this.where.selection && this.reader.state !== 'idle'),
      readWhole: () => this.readWhole(),
    });

    this.highlighter = new NoteHighlighter(this);
    const extension = this.highlighter.extension();
    if (extension) this.registerEditorExtension(extension);

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('heart-reader-status');
    this.registerDomEvent(this.statusEl, 'click', () => this.reader.togglePause());
    this.renderStatus();

    this.addRibbonIcon('heart', 'Heart Reader: read aloud / stop', () => {
      if (this.reader.state === 'idle') this.readActive('auto');
      else this.stop();
    });

    const reader = this.reader;
    this.addCommand({ id: 'read-note', name: 'Read current note aloud', callback: () => this.readActive('note') });
    this.addCommand({ id: 'read-selection', name: 'Read selection aloud', callback: () => this.readActive('selection') });
    this.addCommand({ id: 'pause-resume', name: 'Pause or resume reading', callback: () => reader.togglePause() });
    this.addCommand({ id: 'stop', name: 'Stop reading', callback: () => this.stop() });
    this.addCommand({ id: 'next-sentence', name: 'Next sentence', callback: () => reader.next() });
    this.addCommand({ id: 'previous-sentence', name: 'Previous sentence', callback: () => reader.prev() });
    this.addCommand({ id: 'repeat-sentence', name: 'Repeat this sentence', callback: () => reader.repeat() });
    this.addCommand({ id: 'faster', name: 'Read faster', callback: () => this.stepSpeed(1) });
    this.addCommand({ id: 'slower', name: 'Read slower', callback: () => this.stepSpeed(-1) });

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor) => {
        const selection = editor.getSelection();
        if (!selection || !selection.trim()) return;
        menu.addItem((item) =>
          item
            .setTitle('Read selection aloud')
            .setIcon('heart')
            .onClick(() => this.readActive('selection'))
        );
      })
    );

    this.addSettingTab(new HeartReaderSettingTab(this.app, this));
  }

  onunload() {
    clearTimeout(this.saveTimer);
    this.highlighter.clear();
    this.reader.dispose();
    this.panel.destroy();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // The panel changes settings often (sliders, dragging), so save a moment later.
  saveSettingsSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveSettings(), 600);
  }

  stepSpeed(direction) {
    const i = SPEEDS.indexOf(this.reader.speed) + direction;
    if (i < 0 || i >= SPEEDS.length) return;
    this.settings.speed = SPEEDS[i];
    this.reader.setSpeed(SPEEDS[i]);
    this.saveSettingsSoon();
  }

  renderStatus() {
    if (!this.statusEl) return;
    const reader = this.reader;
    let text = '';
    if (reader.state === 'loading') text = reader.statusText || 'Preparing voice…';
    else if (reader.paused) text = 'Paused · click to resume';
    else if (reader.state === 'buffering' || reader.state === 'playing') text = 'Reading · click to pause';
    this.statusEl.setText(text ? '♥ ' + text : '');
    this.statusEl.toggleClass('is-active', !!text);
  }

  // what: 'note' reads the whole note, 'selection' reads the selected text,
  // 'auto' reads the selection when there is one and the whole note otherwise.
  async readActive(what) {
    const view = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (!view) {
      new obsidian.Notice('Heart Reader: open a note first.');
      return;
    }
    // "base" is where the text starts in the note; "offsets" says whether positions in the
    // text match positions in the note, which the in-note highlight needs.
    let text = '';
    let base = 0;
    let offsets = false;
    let selection = false;
    const editing = view.getMode() === 'source' && view.editor;
    if (what !== 'note') {
      if (editing) {
        text = view.editor.getSelection();
        if (text.trim()) {
          base = view.editor.posToOffset(view.editor.getCursor('from'));
          offsets = true;
        }
      } else {
        text = (activeWindow.getSelection() || '').toString();
      }
      selection = !!text.trim();
      if (!selection && what === 'selection') {
        new obsidian.Notice('Heart Reader: select some text first.');
        return;
      }
    }
    if (!selection) {
      const whole = await this.wholeNote(view);
      if (whole === null || !whole.trim()) {
        new obsidian.Notice('Heart Reader: this note is empty.');
        return;
      }
      text = whole;
      base = 0;
      offsets = true;
    }
    this.read(text, { view, base, offsets, selection });
  }

  async wholeNote(view) {
    if (view.getMode() === 'source' && view.editor) return view.editor.getValue();
    return view.file ? await this.app.vault.cachedRead(view.file) : null;
  }

  // From a selection, carry on with the whole note, starting at the sentence being read.
  async readWhole() {
    const where = this.where;
    const view = where && where.view;
    if (!view || !view.containerEl.isConnected || !view.file) {
      new obsidian.Notice('Heart Reader: that note is no longer open.');
      return;
    }
    const current = this.reader.sentences[this.reader.index];
    const whole = await this.wholeNote(view);
    if (whole === null) return;
    const sentences = parseForSpeech(whole, 0);
    let startIndex = 0;
    if (current) {
      const found = where.offsets
        ? sentences.findIndex((s) => s.to > current.from)
        : sentences.findIndex((s) => s.text === current.text);
      if (found > 0) startIndex = found;
    }
    this.read(whole, { view, base: 0, offsets: true, selection: false }, startIndex);
  }

  read(markdown, where, startIndex) {
    const sentences = parseForSpeech(markdown, where ? where.base : 0);
    if (!sentences.length) {
      new obsidian.Notice('Heart Reader: nothing to read here. Code, tables, formulas and callouts are skipped.');
      return;
    }
    this.reader.start(sentences, startIndex);
    this.where = where || null;
    this.highlighter.attach(where ? where.view : null, !!(where && where.offsets));
    this.panel.show();
  }

  stop() {
    this.reader.stop();
    this.panel.hide();
  }
}

class HeartReaderSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const plugin = this.plugin;
    containerEl.empty();

    new obsidian.Setting(containerEl)
      .setName('Voice')
      .setDesc('English voices only. Speed, highlighting and the listening challenge are set in the floating player.')
      .addDropdown((dropdown) => {
        for (const id of Object.keys(VOICES)) dropdown.addOption(id, VOICES[id]);
        dropdown.setValue(plugin.settings.voice).onChange(async (value) => {
          plugin.settings.voice = value;
          plugin.reader.setVoice(value);
          await plugin.saveSettings();
        });
      })
      .addButton((button) =>
        button.setButtonText('Test').onClick(() => plugin.read('Hello. This is how I sound when I read your notes.'))
      );

    new obsidian.Setting(containerEl)
      .setName('Voice engine')
      .setDesc('Automatic uses the GPU engine when this computer supports it, and the CPU engine otherwise.')
      .addDropdown((dropdown) => {
        dropdown.addOption('auto', 'Automatic (now: ' + QUALITIES[resolveQuality('auto')].label + ')');
        for (const id of Object.keys(QUALITIES)) dropdown.addOption(id, QUALITIES[id].label);
        dropdown.setValue(plugin.settings.quality).onChange(async (value) => {
          plugin.stop();
          plugin.reader.engine.dispose();
          plugin.reader.gpuFailed = false;
          plugin.settings.quality = value;
          await plugin.saveSettings();
        });
      });

    const storage = new obsidian.Setting(containerEl)
      .setName('Downloaded voice files')
      .setDesc('Checking…')
      .addButton((button) =>
        button.setButtonText('Remove').onClick(async () => {
          plugin.stop();
          plugin.reader.engine.dispose();
          await plugin.store.clear();
          new obsidian.Notice('Heart Reader: downloaded voice files removed.');
          this.display();
        })
      );
    plugin.store.size().then((bytes) => {
      storage.setDesc(
        (bytes ? formatBytes(bytes) + ' stored' : 'Nothing downloaded yet') +
          ' on this computer in ' +
          plugin.store.dir +
          '. These files stay outside your vault and are never synced. They download once, the first time you read a note.'
      );
    });
  }
}

module.exports = HeartReaderPlugin;
// Exposed for the browser test page.
module.exports.internals = { Reader, Panel, DomHighlighter, parseForSpeech, spokenForm, estimateWordTimes, QUALITIES, VOICES };
