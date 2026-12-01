# Elizabeth

Elizabeth is a local desktop AI assistant powered by Ollama. The app includes streaming chat, editable local memory, weather and web-search tools, guarded file browsing, indexed local file search, Windows speech recognition, and optional spoken replies.

## Requirements

- Windows
- Node.js and npm
- [Ollama](https://ollama.com/) with the `qwen2.5:3b` model available
- An installed English (UK) Windows speech recognizer for microphone transcription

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

4. Optionally create a `.env` file in this folder and set `TAVILY_API_KEY` to enable web search. Keep this file private; it is excluded from Git.

5. Start the app:

   ```powershell
   npm start
   ```

6. Open [http://localhost:3000](http://localhost:3000).

## Tests

```powershell
npm test
```

Chat, memory, file-index data, and voice processing are local to the machine. Microphone transcription uses Windows speech recognition. The browser's spoken replies use installed local speech voices when available.

## Safety notes

- File changes and deletion require approval. File browsing is read-only outside Elizabeth's own folder.
- The file search index only covers folders explicitly added in the app.
- Do not commit `.env`, the local database, or `node_modules`.
