# Transcribe

[![tests](https://github.com/Siocraft/transcribe/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Siocraft/transcribe/actions/workflows/test.yml)

Free audio transcription at **[transcribe.santisiordia.com](https://transcribe.santisiordia.com)**. Upload a recording, get the text back with timestamps. It runs [Whisper](https://github.com/ggml-org/whisper.cpp) large-v3-turbo on a Mac at my home, so there is no bill per minute and nothing to sell.

- No account, no API key, no cookies, no analytics, no third-party requests.
- English and Spanish pages; Whisper handles many more languages on Auto.
- REST API with Swagger docs at [/docs](https://transcribe.santisiordia.com/docs).
- If it saves you time, [buy me a coffee](https://buymeacoffee.com/santisiordia). Supporters get an API key with higher limits.

## Files over 100 MB, and cutting parts out

Uploads stop at 100 MB (Cloudflare's free plan), so the page makes bigger files smaller **in the browser, before anything is uploaded**: mono 24 kbps speech audio, with pauses over 2 seconds shortened to half a second. The page then puts every timestamp back where it was in the original. Smaller files get their long silences shortened the same way, because Whisper loses words around them; with no silence to shorten, or in a browser that cannot do it, they are sent as they are. The same step can leave out parts you mark on the waveform. It is [`public/shrink.js`](public/shrink.js), on top of [Mediabunny](https://mediabunny.dev) (`public/mediabunny.min.js`, MPL-2.0, unmodified), loaded only when needed. It needs a browser that can encode Opus or AAC (WebCodecs); others are told what to do instead. The API does not do this: send it files under 100 MB.

## Live meetings

Supporters can caption a meeting while it happens: the **Live meeting** tab listens to the microphone, and to the browser tab with the call if there is one. Words show in grey while they are being spoken and turn black once they are settled. Questions people ask are answered at the side by the local model, each marked as said earlier in the meeting, found in your notes, or general knowledge (which can be wrong). The floating window keeps both on top of the call in Chrome and Edge. When it ends, the meeting is saved in the library like any other transcript, with its answers and a summary.

It is [`public/live.js`](public/live.js) on the page, and `whisper-server` (part of whisper.cpp) on the server, started with the meeting and stopped with it. One meeting runs at a time, for up to 3 hours. Files sent meanwhile are still transcribed, and both are slower while they share the GPU.

## Your data: check it yourself

The whole server is one file, [`server.mjs`](server.mjs), with no dependencies. If you cut a part out after your file was uploaded, that upload is deleted before the shorter one is sent.

| What | Where it lives | When it goes away | Code |
|---|---|---|---|
| Your audio | A temp file | The moment its job ends, success or failure; after 10 minutes if you chose a file but never pressed Transcribe; also wiped at every start | `transcribe()`, its `finally` block, and the first lines of `createServer()` |
| Live meeting audio | Server memory, never disk | As soon as it is captioned | `feed()`, `captions()` |
| Live captions, answers and your notes | Server memory, never disk | Notes and answers when the meeting ends, or a minute after its page closes; the text one hour later | `endMeeting()` |
| The transcript | Server memory, never disk | One hour after the job ends, or immediately when the page fetches it and sends `DELETE` | the sweep at the bottom, `DELETE /api/jobs/{id}` |
| Readable paragraphs | Made by a second local model (Gemma via Ollama on `127.0.0.1`), held in server memory with the transcript | Same as the transcript | `polish()`; `sameWords()` rejects any output that changes a word |
| Summary | Written by the same local model; new text, so it is labelled as AI-written | Same as the transcript | `summarize()` |
| Who said what | Speaker numbers on the lines, worked out on the same machine by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). Voices are only compared within one file: no voice print is saved. Names you type stay in your browser | Same as the transcript | `diarize()`, `bySpeaker()` |
| Usage totals | `data/stats.json`: per day, how many callers, files and audio minutes. No IPs: callers are counted through a hash salted with a random value that is only in memory and changes daily | Kept | `count()` |
| Your IP address | Server memory, for the hourly limit | One hour | `limiter()` |
| Who is on the site | Server memory: your IP and the location Cloudflare reports for it (country, and city, postal code and approximate coordinates when Cloudflare sends them), to count open pages for the "here now" number and let the owner see where visitors are | 40 seconds after your page last asked | `presence()` |
| Donor email | Only as a SHA-256 hash, next to the key | When a donation is refunded | `grant()`, `revoke()` |
| Donor email, when they ask for their key | Passed to [Resend](https://resend.com), which sends the email; not kept or logged here | Resend's own retention applies | `mailKey()` |
| Names and jargon you send as `prompt` (API) | Server memory, with the job | Same as the transcript | `options()` |
| Your library | Your browser's `localStorage` | When you delete it | `index.html` |

The only log line per job is its status, the audio length and `free` or `donor`. The site is served through a Cloudflare tunnel.

## API

```sh
curl --data-binary @recording.mp3 'https://transcribe.santisiordia.com/api/transcribe?language=auto'
# {"id":"…","status":"queued","position":0}
curl 'https://transcribe.santisiordia.com/api/jobs/ID?wait=30'        # answers when it is done, or after 30 seconds
# {"status":"done","language":"en","duration":372,"segments":[{"start":0,"end":2.7,"text":"…"}],"text":"…"}
curl 'https://transcribe.santisiordia.com/api/jobs/ID?format=srt'     # or vtt, txt
```

Complete scripts, every option and the list of error codes are at [/docs](https://transcribe.santisiordia.com/docs).

| | Without a key | Supporter key |
|---|---|---|
| Transcriptions per hour | 3 per IP | 30 |
| File | 100 MB, 3 hours | 100 MB, 8 hours |
| Queue | normal | goes first |

A donation on Buy Me a Coffee creates a key automatically (webhook → `POST /api/bmc-webhook`). Ask for it in the About and API dialog or with `POST /api/claim {"email": "…"}`: it is sent to that email, and the answer never says whether there was a donation. Then send `Authorization: Bearer <key>`.

## Run your own

Needs Node 20.6+, ffmpeg and whisper.cpp. Readable paragraphs are optional and need [Ollama](https://ollama.com) with `gemma3:4b` (`brew install ollama && ollama pull gemma3:12b`; it is loaded when a job starts and released when the job's paragraphs and summary are done, so it only uses memory (about 11 GB) while there is work, then run it with `OLLAMA_NUM_PARALLEL=4 ollama serve`; `com.santi.transcribe-llm.plist` is the LaunchAgent I use); without it the Paragraphs view just joins Whisper's text. On a Mac:

```sh
brew install ffmpeg whisper-cpp
mkdir -p ~/Library/Application\ Support/transcribe
curl -L -o ~/Library/Application\ Support/transcribe/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
cp .env.example .env
node --env-file=.env server.mjs      # http://127.0.0.1:3015
node server.test.mjs                 # checks (see Tests below for the end-to-end suite)
```

Speaker labels are optional too. They need sherpa-onnx and two small models (about 80 MB in all); without them transcripts simply have no speakers:

```sh
D=~/Library/Application\ Support/transcribe/speakers; R=https://github.com/k2-fsa/sherpa-onnx/releases/download
mkdir -p "$D"
curl -L $R/v2.0.4/sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts.tar.bz2 | tar xj -C "$D" --strip-components 1
curl -L $R/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2 | tar xjO sherpa-onnx-pyannote-segmentation-3-0/model.onnx > "$D/segmentation.onnx"
curl -L -o "$D/embedding.onnx" $R/speaker-recongition-models/nemo_en_titanet_small.onnx
```

The models are pyannote segmentation 3.0 (MIT) and NVIDIA TitaNet small (CC BY 4.0). On eight labelled recordings of 3 minutes, with 1 to 5 people, 94% of the time one person was talking it was given to the right one. Expect less when people talk over each other, and extra speakers in long meetings recorded with one microphone.

Supporter keys are emailed through Resend: set `RESEND_API_KEY` and `MAIL_FROM` in `.env`, or nobody can claim one.

Paths, port, public URL and links are environment variables listed in `.env.example` and at the top of `server.mjs`. `com.santi.transcribe.plist` is the LaunchAgent I use to keep it running. The server listens on `127.0.0.1` only and trusts `CF-Connecting-IP`, so put it behind a Cloudflare tunnel or change `ip()` for your proxy.

Page copy and the SEO landing pages live in `pages.json`; `index.html` is the single template.

## Tests

```sh
npm install && npx playwright install chromium   # once; Playwright is the only dependency and only the tests use it
npm test          # server logic: limits, keys, the no-changed-words guard, usage counts
npm run e2e       # 74 browser and API flows in English and Spanish, about a minute
npm run e2e:real  # the same flows against the real Whisper and Gemma on this machine, about 2 minutes
```

GitHub runs the first two on every push. To also run them before `main` is pushed, and stop the push if they fail, turn the hook on once per clone: `git config core.hooksPath .githooks`.

The end-to-end tests start their own server on port 3115 (or `E2E_PORT`, so `--shard` parts can run side by side) with temporary data, so they never touch a running service. By default Whisper and the language model are replaced by stand-ins (`e2e/fake-whisper.mjs`, `e2e/fake-whisper-server.mjs`, `e2e/fake-speakers.mjs` and a stub in `e2e/stack.mjs`), which keeps the run fast and lets it run on GitHub; ffmpeg is real in both modes. `E2E_LOGS=1` shows the server's log, and a failing test leaves a screenshot and a trace in `test-results/`.

What they cover, each in both languages: choosing a file through to a transcript that survives a reload; the three views with copy and download; who said what, and naming a speaker; removing a file; cancelling a running transcription; reloading mid-job; error and rate-limit messages; the library; supporter keys from webhook to claim; every landing page, the language switch, the docs, sitemap and robots; phone width; and that the page makes no request to any other website.

## License

MIT

Bundled in `public/`: Swagger UI (Apache-2.0) and the Inter typeface (SIL OFL 1.1), self-hosted so the page makes no third-party requests.
