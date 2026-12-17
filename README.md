# Heart Reader

An Obsidian plugin that reads your notes aloud with the [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) voice model, and helps you train your listening. The voice runs on your own computer: no account, no API key, and nothing to install besides the plugin.

- **A floating player.** Shows the sentence being read, with the current word highlighted. Drag it anywhere; it remembers its place.
- **Follow along in the note.** The sentence and word being spoken are highlighted in the note itself, in editing view and reading view, and the note scrolls to keep up. Both can be switched off.
- **Sentence by sentence.** Go back, go forward or repeat a sentence. Click the progress bar to jump.
- **Five speeds.** 0.8×, 1.0×, 1.2×, 1.5× and 2.0×. The voice itself speaks faster or slower, so the pitch stays natural.
- **Listening challenge.** Make the voice harder to follow, on purpose: background noise shaped like speech, a muffle, the echo of a large hall, a bad connection that drops pieces of the sentence, and a telephone sound. Three effects remember your own settings.
- **Listen without reading.** Hide the text in the player, switch off the highlight, and check yourself afterwards.
- **Works offline.** After a one-time download per computer, no internet is needed.

Desktop only. English only: the voice model in this plugin speaks American and British English, and text in Chinese, Japanese or Korean is skipped.

## Using it

Open a note and click the heart icon in the left ribbon. The player appears and reading starts. Click the heart again, or the × in the player, to stop.

- With text selected, the heart reads the selection. **Read whole note** in the player then carries on with the full note from that sentence.
- The command **Read current note aloud** always reads the whole note.
- With the player focused: `Space` pauses, `←` and `→` move by one sentence, `R` repeats.
- Next, previous, repeat, faster and slower are also commands, so you can give them hotkeys.

### What is read

Headings, paragraphs, lists and quotes are read. These are skipped: frontmatter, code blocks, formulas, tables, callouts, images, embeds, comments, link addresses, and lines that hold nothing but links. The words of a link inside a sentence are still read.

24-hour times are read as clock times: `16:30` is spoken as "four thirty PM".

### Listening challenge

The row has four buttons: **Off**, **Effect 1**, **Effect 2** and **Effect 3**. Choose an effect, open **Adjust**, and move the sliders. That effect remembers them; there is no save button.

| Slider | What it does |
| --- | --- |
| Noise volume | Steady noise in the same range as the voice. A quarter of the way is about as loud as the voice. |
| Muffle | Removes the high sounds, as if heard through a wall. |
| Echo (large hall) | Like an announcement in a station. |
| Bad connection | Cuts short random pieces out of each sentence. |

**Telephone sound** gives a thin phone-line voice, and **Mix voices** changes the speaker from sentence to sentence.

## Installing

Heart Reader is not in the community plugin directory yet.

**With BRAT.** Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin, choose **Add beta plugin**, and enter `TtWang3024/obsidian-heart-reader`.

**By hand.** Download `main.js`, `manifest.json` and `styles.css` from the latest release into `<your vault>/.obsidian/plugins/heart-reader/`, then enable Heart Reader under **Settings → Community plugins**.

## The first read on each computer

The plugin itself is small. The first time you read a note on a computer, it downloads the voice files, which takes a minute or so, and keeps them in a folder outside your vault:

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/Heart Reader/` |
| Windows | `%APPDATA%\Heart Reader\` |
| Linux | `~/.local/share/heart-reader/` |

These files are never synced, so each computer downloads its own copy. **Settings → Heart Reader** shows how much space they use and has a button to remove them.

There are two engines, chosen automatically:

| Engine | Needs | Download | Speed |
| --- | --- | --- | --- |
| GPU | WebGPU support | about 350 MB | faster than real time |
| CPU only | nothing special | about 115 MB | slower than real time, so there are pauses between sentences |

## Network use and privacy

Your notes never leave your computer. Speech is generated locally.

The plugin uses the network only to download the voice files, the first time they are needed:

- From `cdn.jsdelivr.net`: the speech library [kokoro-js](https://www.npmjs.com/package/kokoro-js) 1.2.1 and the ONNX runtime files from [@huggingface/transformers](https://www.npmjs.com/package/@huggingface/transformers) 3.5.1. These contain code, so they are pinned to exact versions and checked against a SHA-256 hash before they are used.
- From `huggingface.co`: the model [onnx-community/Kokoro-82M-v1.0-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) and one small file for each voice you use.

There is no telemetry.

## Limits

- **Word timing is estimated.** The voice model does not report when each word is spoken, so the plugin works it out from the sounds in the sentence and the pauses in the audio. It is usually within a word. Units written with a slash, such as `kJ/mol`, can put the highlight about one word off until the next comma.
- **Editing while listening.** If you edit the note during a reading, the highlight in the note switches off until you start reading again.
- **Tested on one computer so far:** macOS on Apple Silicon. Windows and Linux should work but have not been tried.

## Development

There is no build step. `main.js` is written by hand and loads the speech library at run time.

To try the speech engine and the player outside Obsidian, serve the folder and open the test page:

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8765/test/` in a Chromium-based browser.

To release a version, set it in `manifest.json` and `versions.json`, then push a tag with the same number. A GitHub Action attaches the three plugin files to the release.

## Credits

- [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) voice model by hexgrad, Apache 2.0.
- [kokoro-js](https://github.com/hexgrad/kokoro) and [Transformers.js](https://github.com/huggingface/transformers.js), Apache 2.0.
- [ONNX Runtime](https://github.com/microsoft/onnxruntime), MIT.

## Licence

[MIT](LICENSE)
