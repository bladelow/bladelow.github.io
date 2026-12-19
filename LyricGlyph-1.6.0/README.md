# LyricGlyph Studio 1.6.0

A static, browser-based music-to-lyrics editing studio for preparing word-timed songs for LyricGlyph Bedrock packs. The existing audio, vocal separation, Whisper, lyrics matching, waveform and timeline modules are retained and extended rather than replaced.

## Run and host

- Serve this folder locally with `python -m http.server 8000` and open `http://localhost:8000`.
- Deploy the folder contents to GitHub Pages. The app uses relative asset paths and does not require a runtime server, backend, or database service.
- Use HTTPS for GitHub Pages and browser audio/model features. Opening `index.html` directly with `file://` is not supported because browser module workers and model loading are restricted there.

## Studio workflow

1. **Audio:** import vocal + instrumental stems (recommended, e.g. from [PopPop AI](https://poppop.ai/ai-vocal-remover)), or import a full song. Optional local vocal separation is on the same page.
2. **Lyrics:** use the Google search/copy workflow or paste lyrics. Keep one lyric line per text line: **Line by line** display follows those lines.
3. **Romanization:** original and Romanized lyrics are kept in separate fields. Automatic romanization runs locally: script detection uses Sanscript for Indic writing systems and the bundled Unicode transliteration library for Greek, Cyrillic and Korean. Unsupported writing systems are left unchanged with a line-specific warning. If Romanized lyrics are present, their words are used for timed/exported events; original lyrics remain unchanged.
4. **Processing:** choose English or Hindi. English uses the existing local Whisper engine; its Tiny, Base and Small models and available WebGPU option remain selectable. Hindi uses a separate local AI4Bharat IndicConformer ONNX model, downloaded on first use (about 138 MB) and stored in browser cache. Hindi model inference runs in a worker; audio stays in the browser. Romanized Hindi lyrics are supported. Other Whisper languages remain available in the code but are not currently exposed in the language menu. Keep the tab open while processing.
5. **Timeline:** edit word times and text, play, zoom the timeline, and style words for the addon (below).
6. **Export:** save several songs into one local project and export them into a `.mcaddon`.

## Settings and cache management

Open **Settings** in the top bar for motion and cache preferences. Defaults are reduced motion off, AI model caching on, addon-imported audio caching off, and edited/preview song audio caching on. The ambient green checkerboard subtly shifts with mouse movement without adding a cursor glow or intercepting input. It uses a downscaled canvas at a limited frame rate; the motion toggle stops it and disables interface animations.

Audio cache preferences apply to IndexedDB persistence only. Imported addon audio stays available during the current session, and can be restored by importing the addon again if it was not cached. Turning song caching off preserves titles, lyrics and word timings while removing audio from the saved copy. The Settings card can clear one song's audio, all saved song audio, individual Whisper/Hindi/vocal-separation model caches, or all LyricGlyph model and song-audio caches. It does not clear unrelated browser caches.

## Addon v0.6.1 features in Studio

The addon (LyricGlyph v0.6.0) lets every **player** choose, in Minecraft Settings: lyrics display (word by word / line by line), color (single / rainbow / custom RGB), emphasis color and size, text sizes, and lyric timing offset. Studio cannot change a player's settings. It does two things instead:

**1. "In-game look" panel (preview only).** Same options, same palettes, same rainbow and priority rules as the addon (`js/addon-style.js`). The Lyric Preview shows the current word, or the whole line in line mode, with the chosen colors and sizes. The panel is remembered in this browser (`localStorage`, key `lf.look`) and never changes song data.

**2. Per-word data the addon reads (written on export).** Select words in the timeline list, then use **Selected words**:

| Tool | Writes | Notes |
|---|---|---|
| ★ Emphasize / Remove emphasis | `emphasis: true`, `emphasisSource: "manual"` | Apply or remove emphasis on selected words. The addon draws marked words with the player's emphasis color and size. |
| Word color (palette, custom picker, Clear) | `color: "#RRGGBB"` | Beats the player's global color **and** the emphasis color. Works in both display modes. |
| ↵ New line here / ⤴ Join previous line | `line: n` | Every exported word gets a 1-based `line` number. Lines start from your pasted lyric lines; a pause of 3 s or more inside one lyric line, or 1.3 s / 8 words / 36 letters when no lyrics are available, also starts a new line. "Line N" markers in the list and white blocks on the timeline show where lines start. |

**Auto emphasis** marks only a few longer, meaningful words at lyric-line endings (at most about 12% of the words). Click it again to remove auto marks; manually marked emphasis is preserved. It never changes timestamps. Undo/redo is available from the preview toolbar and with **Ctrl+Z / Ctrl+Y** (or **Ctrl+Shift+Z**). Select words and press **Delete** to remove them.

The addon's **Playback & Audio** settings include a per-player lyric timing offset from -1.0 to +1.0 seconds (default +0.3 s to account for streamed-audio startup). Positive values delay lyrics; negative values advance them. This adjusts runtime playback only; exported word timestamps remain unchanged.

Song file example (same `export default` module as before; plain words are unchanged apart from `line`):

```js
{ time: 4.82, text: "dont", line: 1 },
{ time: 6.08, text: "amazing", color: "#FF5722", emphasis: true, emphasisSource: "manual", line: 1 },
```

Priority per word: its own `color` > emphasis color (only if the word is emphasized and the player has emphasis on) > player's global color mode.

## Project storage

Projects and any enabled audio blobs are stored in browser IndexedDB, on this browser profile and device only. A saved song contains its title, artist, lyrics, Romanized lyrics and timed words including color, emphasis and line data; audio persistence follows the Settings cache preferences. Delete a saved song from the Saved songs list to remove it from this browser. Deleting the song currently open keeps its editor contents available as unsaved work. Audio is never stored in localStorage.

When you choose an addon that already contains songs, Studio safely reads its lyric modules and embedded OGG audio into the project. On the **Export** page, open **Manage songs** to edit title and artist, reorder or delete songs, or open a song's timeline. That floating song manager scrolls independently; the Export page itself remains fixed. While editing an existing song, the audio and lyrics-from-scratch workflow are locked so the song audio is preserved. Deleting an imported addon song removes it from the exported pack; the remaining songs and their original audio are re-slotted in the chosen order. Song artist metadata is retained in the exported lyric module.

## Addon export and template compatibility

Pick your `.mcaddon`. Studio reads its version and shows what it supports. For an addon with existing songs, Studio preserves them as editable project items and applies edits, deletions, and ordering when exporting. New songs are added after the existing project list; when exporting to a fresh addon, free slots are filled before new slots are appended and registered (song index, sound definitions). For **addon v0.6.0 or newer** each song is registered for all three audio channels (`song_NN`, `song_NN.fx`, `song_NN.rec`), because v0.6.0 plays songs on the "Sound effects" channel by default; without those entries a newly added song would be silent. Older addons get only the original entry, and colors / emphasis / line data are ignored by them. Exported pack descriptions show `LyricGlyph is made by @BladeLow` followed by `Last update: <last added song>`.

Each Studio project gets a stable set of pack UUIDs on its first project export; re-exporting keeps them, and a different project gets different ones. The behavior-pack dependency is updated to the matching resource-pack UUID.

## Romanization support and limitations

- Hindi and Bengali romanization uses the bundled Sanscript schemes with readable ITRANS alternatives; modern Bengali pronunciation variants are normalized at the script level.
- Gujarati, Punjabi, Odia, Tamil, Telugu, Kannada, Malayalam and Sinhala use their bundled Sanscript schemes.
- Russian/Ukrainian Cyrillic, Korean Hangul and Greek use the bundled Unicode transliterator.
- Arabic, Japanese, Thai and unrecognized or mixed writing systems are deliberately left unchanged. Their romanization is context-dependent and the bundled generic transliterator is not reliable for them.
- Romanization only writes to the separate Romanized lyrics field. It does not modify original lyrics or timed word events.
- **AI emphasis detection:** not implemented. Auto emphasis is a lightweight heuristic; emphasis can also be marked manually.
- **Changing players' in-game settings:** not possible from a website; the "In-game look" panel only previews them.

## Layout

At 1000 px and wider, the app uses a fixed workspace. The timeline editor stays within the viewport at every size; on very small phones its word/tools panel scrolls internally rather than making the page scroll. Other mobile workflow pages scroll normally, and the step tabs use short labels on phones.

## External dependencies and setup

- JSZip is bundled locally.
- Sanscript 2.0.0 and transliteration 2.7.0 (both MIT-licensed) are bundled locally for offline romanization; no romanization API is contacted.
- Whisper / Transformers.js and selected Whisper models are downloaded on first use from their configured public model/CDN sources. Model caching can be disabled or deleted in Settings.
- Hindi uses the MIT-licensed AI4Bharat IndicConformer export (`OpenVoiceOS-Model-Exports/ai4bharat-indicconformer-hi-onnx`) with ONNX Runtime Web. The quantized model is about 138 MB; browser caching follows the model setting. Audio is never uploaded.
- Local vocal separation downloads the Kim Vocal 2 model on first use (approximately 67 MB). Settings can remove its Cache Storage entry; when model caching is off, the app removes the model entry after loading.
- OGG encoding uses the existing browser-side encoder.
- No API key is required for the current workflow. Google lyrics search opens in a separate tab; LyricGlyph does not scrape or embed Google's results.

## Tests

```bash
npm test
```

Covers lyrics alignment, tags, export validation, color / emphasis / line rules, metadata export, multi-song slot installation, sound definitions for the audio channels, pack descriptions, dependency UUIDs and UUID stability, local transliteration, speech-engine routing, Hindi feature extraction and CTC timestamps, plus cache defaults, retention and scoped deletion. To run the real-addon cases set `LYRICGLYPH_TEST_ADDON` to your `.mcaddon` (v0.5.0 or v0.6.0), or place it at `tests/fixtures/LyricGlyph_v0.6.0.mcaddon`.

Browser behavior, romanization, the floating settings panel, and desktop/mobile layouts were checked in Chromium at 1920×1080, 1280×720, 450×800 and 320×568. The Hindi ONNX model was smoke-tested in Chromium for download, cached reload, and local inference; spoken-Hindi accuracy with real song audio and in-game testing of exported songs still need real-device checks.
