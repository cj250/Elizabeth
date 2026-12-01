# Elizabeth

Elizabeth is a local desktop AI assistant powered by Ollama. The app includes streaming chat, editable local memory, weather and web-search tools, guarded file browsing, indexed local file search, Windows speech recognition, and optional spoken replies.

## Requirements

- Windows
- Node.js 22.9 or newer, and npm
- [Ollama](https://ollama.com/) with the `qwen2.5:3b` model available
- An installed English (UK) Windows speech recognizer for microphone transcription, unless the optional local Whisper model is installed

## Setup

1. Install the Node dependencies:

   ```powershell
   npm install
   ```

2. Make sure Ollama is running and the base model is available:

   ```powershell
   ollama pull qwen2.5:3b
   ```

3. Build Elizabeth's local model from the included Modelfile:

   ```powershell
   ollama create elizabeth -f Modelfile
   ```

4. Optionally copy `.env.example` to `.env` and set `TAVILY_API_KEY` to enable web search. The app starts without it. Keep `.env` private; it is excluded from Git.

5. Start the app:

   ```powershell
   npm start
   ```

6. Open [http://localhost:3000](http://localhost:3000).

## Voice

- **Voice conversation** (waveform button next to the message box): talk hands-free. Elizabeth notices when you start and stop speaking, transcribes locally, replies, speaks her answer sentence by sentence while it is still being written, then listens again. Press **Interrupt** or `Esc` to cut in, and **End** to stop. The microphone is ignored while she speaks, so she does not hear herself; headphones still work best.
- **Dictation** (microphone button): hold it to dictate text you review before sending.
- **Voice settings** (the Voice button): pick her voice, set speaking speed, choose how long a pause ends your turn, and decide whether typed messages are spoken too. Settings are saved in this browser.

Requirements: Windows with an English speech recognizer (Settings > Time & language > Speech; English (UK) is preferred and any English one works) unless you install the optional Whisper model below, and at least one installed speech voice. Use Microsoft Edge or Chrome and allow microphone access. Online voices are off by default. If you turn them on, reply text is sent to the voice provider.

For more accent-tolerant offline transcription, install the local Whisper.cpp English model:

```powershell
npm run setup:whisper
```

The transcription runtime dependency is [`@fugood/whisper.node`](https://www.npmjs.com/package/@fugood/whisper.node) `1.2.0-rc.3`; `npm install` installs it from `package.json` and `package-lock.json`. It runs Whisper.cpp locally on the CPU and does not require Python or a GPU.

The setup command downloads the English `ggml-base.en.bin` model (about 142 MiB) into the ignored `.whisper/` folder and verifies its checksum. Transcription uses roughly 500 MiB of memory. Restart Elizabeth after installing the model. When present, it is used automatically for both dictation and voice conversation; otherwise the app falls back to Windows speech recognition. Recordings stay on this PC.

Hold-to-dictate captures microphone samples directly with the Web Audio API and sends mono 16 kHz PCM WAV to the local server. This avoids browser-dependent decoding of compressed MediaRecorder audio. The server validates the audio format and queues local transcription.

### Natural offline voice (Piper)

[Piper](https://github.com/rhasspy/piper) gives Elizabeth a much more natural voice that still runs entirely on your PC. Install it once:

```powershell
npm run setup:piper
```

This downloads Piper and a British voice (`en_GB-jenny_dioco-medium`) into the `piper/` folder (git-ignored, about 85 MB), then runs a quick self-test. Restart Elizabeth; the Piper voice is selected automatically and appears at the top of the **Voice** menu.

To pick a different voice, browse the [voice list](https://github.com/rhasspy/piper/blob/master/VOICES.md) or [listen to samples](https://rhasspy.github.io/piper-samples/), then install it by name. For example:

```powershell
npm run setup:piper -- en_GB-cori-high en_GB-alan-medium
```

Good British voices include `en_GB-jenny_dioco-medium`, `en_GB-cori-high`, `en_GB-alba-medium` (female) and `en_GB-alan-medium`, `en_GB-northern_english_male-medium` (male). You can also copy any Piper `.onnx` plus `.onnx.json` pair into `piper/voices/`. Each voice has its own licence; check its model card.

How it works: the server keeps one Piper process per voice (at most two) and stops it after 10 idle minutes. Each sentence is generated while the previous one plays. If Piper fails, Elizabeth falls back to a Windows voice. If the self-test fails, install the [Microsoft Visual C++ Redistributable](https://aka.ms/vs/17/release/vc_redist.x64.exe). See `.env.example` to use a Piper installed elsewhere or the maintained Python version (`PIPER_URL`).

## Tests

```powershell
npm test
```

Chat, memory, file-index data, and voice processing are local to the machine. Microphone transcription uses local Whisper when its model is installed, otherwise Windows speech recognition. The browser's spoken replies use installed local speech voices when available.

## Safety notes

- File changes and deletion require approval. File browsing is read-only outside Elizabeth's own folder.
- The file search index only covers folders explicitly added in the app.
- Do not commit `.env`, the local database, or `node_modules`.
