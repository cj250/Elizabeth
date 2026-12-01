const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs/promises');   // >>> NEW: file tools
const os = require('os');            // >>> NEW: file tools
const { spawn } = require('child_process');
const crypto = require('crypto');    // >>> NEW: approval ids
const { extractWeatherLocation } = require('./lib/weather-location');
const { isInside, isProtectedReadPath, resolveReadablePath, resolveWorkspacePath } = require('./lib/path-safety');
const { readOllamaResponse } = require('./lib/ollama-stream');
const { buildFtsQuery, hasIndexableContent, isIndexableFile, isSkippableDirectory } = require('./lib/file-search');
const { PiperService } = require('./lib/piper-tts');
const { WhisperTranscriber } = require('./lib/whisper-transcriber');

const app = express();
const PORT = 3000;
const MAX_CONTEXT_MESSAGES = 20;
const MAX_MEMORY_CHARACTERS = 4000;
const MAX_INDEX_FILES = 3000;
const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_TEXT_CHARACTERS = 20000;
const MAX_INDEX_DIRECTORIES = 5000;
const MAX_INDEX_DEPTH = 24;
const MAX_VOICE_SECONDS = 20;
const OLLAMA = 'http://localhost:11434';
const TAVILY_KEY = process.env.TAVILY_API_KEY;
console.log('Tavily key loaded:', TAVILY_KEY ? 'yes' : 'NO');

app.use(express.json());

// >>> NEW: refuse requests that come from other websites
app.use((req, res, next) => {
  const o = req.headers.origin;
  if (o && o !== `http://localhost:${PORT}` && o !== `http://127.0.0.1:${PORT}`) return res.status(403).end();
  next();
});

// >>> CHANGED: serve only the chat page, not your whole project folder
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ---------- Database ----------
const db = new sqlite3.Database('./elizabeth.db');
const run = (sql, p = []) => new Promise((ok, no) => db.run(sql, p, e => e ? no(e) : ok()));
const all = (sql, p = []) => new Promise((ok, no) => db.all(sql, p, (e, r) => e ? no(e) : ok(r)));
const clean = t => t.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trim();

const dbReady = run(`CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT,
  content TEXT,
  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
)`).then(() => run(`CREATE TABLE IF NOT EXISTS user_memory (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  content TEXT NOT NULL
)`)).then(() => run(`CREATE TABLE IF NOT EXISTS indexed_folders (
  path TEXT PRIMARY KEY,
  indexed_at DATETIME
)`)).then(() => run(`CREATE VIRTUAL TABLE IF NOT EXISTS file_search USING fts5(
  path UNINDEXED,
  name,
  content
)`));

const TRANSCRIBE_SCRIPT = path.join(__dirname, 'scripts', 'transcribe.ps1');
const whisper = new WhisperTranscriber({
  modelPath: path.join(__dirname, '.whisper', 'ggml-base.en.bin')
});

function transcribeWithWindowsSpeech(audioPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', TRANSCRIBE_SCRIPT, audioPath
    ], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(text);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Local speech recognition timed out.'));
    }, 40000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish(error));
    child.on('close', code => {
      const text = stdout.trim();
      if (code !== 0) {
        const error = new Error(stderr.trim() || 'The Windows speech recognizer failed.');
        error.exitCode = code;
        finish(error);
      } else if (!text) {
        finish(new Error('No speech was recognized. Try speaking more clearly.'));
      } else {
        finish(null, text);
      }
    });
  });
}

app.post('/api/voice/transcribe', express.raw({ type: 'audio/wav', limit: '2mb' }), async (req, res) => {
  const wav = req.body;
  if (!Buffer.isBuffer(wav) || wav.length < 44 ||
      wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE' ||
      wav.toString('ascii', 12, 16) !== 'fmt ' || wav.toString('ascii', 36, 40) !== 'data') {
    return res.status(400).json({ error: 'Expected a valid WAV audio recording.' });
  }
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const bitsPerSample = wav.readUInt16LE(34);
  const dataSize = wav.readUInt32LE(40);
  const duration = dataSize / (sampleRate * channels * bitsPerSample / 8);
  if (wav.readUInt16LE(20) !== 1 || channels !== 1 || sampleRate !== 16000 || bitsPerSample !== 16 ||
      dataSize !== wav.length - 44 || duration <= 0 || duration > MAX_VOICE_SECONDS) {
    return res.status(400).json({ error: 'Audio must be mono 16 kHz PCM and no longer than 20 seconds.' });
  }

  let tempDirectory;
  try {
    tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'elizabeth-voice-'));
    const audioPath = path.join(tempDirectory, 'capture.wav');
    await fs.writeFile(audioPath, wav);
    const text = whisper.available
      ? await whisper.transcribe(audioPath)
      : await transcribeWithWindowsSpeech(audioPath);
    if (!text.trim()) return res.status(422).json({ error: 'No speech was recognized. Try speaking more clearly.' });
    res.json({ text });
  } catch (e) {
    // 2 = nothing recognized, 3 = no English recognizer installed, ENOENT = not on Windows.
    if (e.code === 'ENOENT' && String(e.syscall || '').startsWith('spawn')) {
      return res.status(501).json({ error: 'Voice recognition needs Windows (PowerShell speech recognition was not found).' });
    }
    res.status(e.status || (e.exitCode === 2 ? 422 : e.exitCode === 3 ? 503 : 500)).json({ error: e.message });
  } finally {
    if (tempDirectory) {
      try { await fs.rm(tempDirectory, { recursive: true, force: true }); }
      catch (e) { console.error('VOICE TEMP CLEANUP ERROR:', e.message); }
    }
  }
});

// ---------- Piper: natural offline voices for Elizabeth ----------
// Install with `npm run setup:piper`, or point PIPER_URL at a running `python -m piper.http_server`.
const piper = new PiperService({
  exePath: process.env.PIPER_PATH ||
    path.join(__dirname, 'piper', 'piper', process.platform === 'win32' ? 'piper.exe' : 'piper'),
  voicesDir: process.env.PIPER_VOICES_DIR || path.join(__dirname, 'piper', 'voices'),
  url: process.env.PIPER_URL || ''
});

app.get('/api/voice/piper', async (req, res) => {
  try {
    res.json(await piper.publicStatus());
  } catch (e) {
    res.status(500).json({ available: false, voices: [], reason: e.message });
  }
});

app.post('/api/voice/speak', async (req, res) => {
  try {
    const wav = await piper.synthesize(req.body?.text, req.body?.voice);
    res.set('Cache-Control', 'no-store').type('audio/wav').send(wav);
  } catch (e) {
    if (!e.status) console.error('PIPER ERROR:', e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

process.on('exit', () => piper.close());
process.on('exit', () => whisper.close());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

app.get('/api/history', async (req, res) => {
  try {
    await dbReady;
    res.json(await all(`SELECT role, content FROM messages ORDER BY id ASC`));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/memory', async (req, res) => {
  try {
    await dbReady;
    const rows = await all('SELECT content FROM user_memory WHERE id = 1');
    res.json({ content: rows[0]?.content || '' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/memory', async (req, res) => {
  const { content } = req.body || {};
  if (typeof content !== 'string')
    return res.status(400).json({ error: 'Memory must be text.' });
  if (content.length > MAX_MEMORY_CHARACTERS)
    return res.status(400).json({ error: `Memory must be ${MAX_MEMORY_CHARACTERS} characters or fewer.` });

  try {
    await dbReady;
    if (content.trim()) {
      await run(`INSERT INTO user_memory (id, content) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET content = excluded.content`, [content.trim()]);
    } else {
      await run('DELETE FROM user_memory WHERE id = 1');
    }
    res.json({ content: content.trim() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Web search and page reading (Tavily) ----------
async function tavilySearch(query) {
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TAVILY_KEY },
    body: JSON.stringify({ query, max_results: 5 })
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function tavilyExtract(url) {
  const r = await fetch('https://api.tavily.com/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TAVILY_KEY },
    body: JSON.stringify({ urls: [url] })
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json();
  const page = d.results?.[0];
  if (!page) throw new Error('Could not read that page');
  return { url: page.url, content: (page.raw_content || page.content || '').slice(0, 4000) };
}

// ---------- Weather (Open-Meteo, no key needed) ----------
const WEATHER_CODES = {
  0: 'clear sky', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast',
  45: 'foggy', 48: 'foggy', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 80: 'light showers', 81: 'showers',
  82: 'violent showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail'
};

async function getWeather(location) {
  const g = await fetch('https://geocoding-api.open-meteo.com/v1/search?count=1&name=' + encodeURIComponent(location));
  if (!g.ok) throw new Error('Weather location lookup failed with HTTP ' + g.status);
  const geo = (await g.json()).results?.[0];
  if (!geo) throw new Error('Could not find a place called ' + location);

  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${geo.latitude}&longitude=${geo.longitude}`
    + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m'
    + '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code'
    + '&timezone=auto&forecast_days=3';
  const response = await fetch(url);
  if (!response.ok) throw new Error('Weather forecast failed with HTTP ' + response.status);
  const w = await response.json();
  const c = w.current, d = w.daily;

  return {
    place: `${geo.name}, ${geo.country}`,
    now: {
      temperature_c: c.temperature_2m, feels_like_c: c.apparent_temperature,
      humidity_percent: c.relative_humidity_2m, rain_mm: c.precipitation,
      wind_kmh: c.wind_speed_10m, conditions: WEATHER_CODES[c.weather_code] || 'unknown'
    },
    next_days: d.time.map((day, i) => ({
      date: day, high_c: d.temperature_2m_max[i], low_c: d.temperature_2m_min[i],
      rain_chance_percent: d.precipitation_probability_max[i],
      conditions: WEATHER_CODES[d.weather_code[i]] || 'unknown'
    }))
  };
}

// =====================================================================
// >>> NEW SECTION: FILE TOOLS (read access + workspace writes + approvals)
// =====================================================================
const WORKSPACE = path.join(os.homedir(), 'ElizabethFiles');   // her folder
const TRASH = path.join(WORKSPACE, '.trash');                  // deleted and replaced files go here
fs.mkdir(WORKSPACE, { recursive: true });

const DANGEROUS = new Set(['write_file', 'delete_file', 'move_file', 'create_document']);  // these need your approval
const pending = new Map();
let fileIndexing = false;
const MAX_READ_BYTES = 20 * 1024 * 1024;

const PROTECTED = [
  process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
  process.env.ProgramData, path.join(os.homedir(), 'AppData'), path.join(os.homedir(), '.ssh')
].filter(Boolean).map(p => path.resolve(p));
const isProtected = full =>
  isProtectedReadPath(full, PROTECTED) || path.parse(full).root.toLowerCase() === full.toLowerCase();

// Write and delete tools remain limited to Elizabeth's own folder.
function safePath(p = '') {
  return resolveWorkspacePath(WORKSPACE, p);
}

async function listFiles(p) {
  const full = await resolveReadablePath(p || '', WORKSPACE, PROTECTED);
  const items = await fs.readdir(full, { withFileTypes: true });
  return items
    .filter(i => !(i.name === '.trash' && isInside(full, WORKSPACE)))
    .filter(i => !isProtectedReadPath(path.join(full, i.name), PROTECTED))
    .map(i => i.name + (i.isDirectory() ? '/' : ''));
}

// >>> NEW: she can now read Word, PDF, Excel and PowerPoint files
// ---- Readers for .docx / .pdf / .xlsx / .pptx ----
const READ_TYPES = new Set(['.docx', '.pdf', '.xlsx', '.pptx']);

async function readDocument(buf, ext) {
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    return (await mammoth.extractRawText({ buffer: buf })).value;
  }
  if (ext === '.pdf') {
    const pdfParse = require('pdf-parse');
    const d = await pdfParse(buf);
    return d.text.trim() || '(No text found. This PDF may be a scan or contain only images.)';
  }
  if (ext === '.xlsx') {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    let out = '';
    wb.eachSheet(ws => {
      out += `Sheet: ${ws.name}\n`;
      let n = 0;
      ws.eachRow({ includeEmpty: false }, row => {
        if (n++ >= 200) return;
        const cells = [];
        row.eachCell({ includeEmpty: true }, c => cells.push(String(c.text ?? '')));
        out += cells.join(' | ') + '\n';
      });
      out += '\n';
    });
    return out.trim();
  }
  if (ext === '.pptx') {
    const JSZip = require('jszip');
    const zip = await JSZip.loadAsync(buf);
    const num = n => parseInt(n.match(/slide(\d+)\.xml$/)[1], 10);
    const files = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
    const decode = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    let out = '';
    for (const f of files) {
      const xml = await zip.file(f).async('string');
      const lines = xml.split('</a:p>').map(par =>
        [...par.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)].map(m => decode(m[1])).join('')).filter(l => l.trim());
      out += `Slide ${num(f)}:\n${lines.join('\n')}\n\n`;
    }
    return out.trim();
  }
  throw new Error('I cannot read that file type');
}

async function readFile(p) {
  const full = await resolveReadablePath(p, WORKSPACE, PROTECTED);
  const ext = path.extname(full).toLowerCase();
  const stats = await fs.stat(full);
  if (stats.size > MAX_READ_BYTES) throw new Error('That file is larger than the 20 MB preview limit');
  const buf = await fs.readFile(full);
  let text;
  if (READ_TYPES.has(ext)) {
    try { text = await readDocument(buf, ext); }
    catch (e) {
      if (e.code === 'MODULE_NOT_FOUND') throw new Error('A reader library is missing. Run: npm install mammoth pdf-parse@1.1.1 jszip exceljs');
      throw e;
    }
  }
  else if (buf.subarray(0, 1000).includes(0)) throw new Error('That looks like a binary file that I cannot read');
  else text = buf.toString('utf8');
  return text.slice(0, 6000) + (text.length > 6000 ? '\n...[file continues]' : '');
}

async function readFileForIndex(full) {
  const buffer = await fs.readFile(full);
  const ext = path.extname(full).toLowerCase();
  if (READ_TYPES.has(ext)) return readDocument(buffer, ext);
  if (buffer.subarray(0, 1000).includes(0)) return null;
  return buffer.toString('utf8');
}

async function scanIndexRoot(root, remaining) {
  const records = [];
  const errors = [];
  let skipped = 0;
  let visitedDirectories = 0;
  let limitReached = false;
  const pendingDirectories = [{ full: root, depth: 0 }];

  while (pendingDirectories.length && records.length < remaining) {
    const current = pendingDirectories.pop();
    if (isSkippableDirectory(current.full, PROTECTED)) continue;
    if (visitedDirectories >= MAX_INDEX_DIRECTORIES) {
      limitReached = true;
      break;
    }
    visitedDirectories++;

    let entries;
    try {
      entries = await fs.readdir(current.full, { withFileTypes: true });
    } catch (e) {
      errors.push({ path: current.full, message: e.message });
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.full, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < MAX_INDEX_DEPTH && !isSkippableDirectory(full, PROTECTED))
          pendingDirectories.push({ full, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile() || !isIndexableFile(full, root, PROTECTED)) continue;

      try {
        const canonical = await fs.realpath(full);
        if (!isInside(canonical, root) || isProtectedReadPath(canonical, PROTECTED)) continue;
        const stats = await fs.stat(canonical);
        let content = '';
        if (hasIndexableContent(canonical)) {
          if (stats.size > MAX_INDEX_FILE_BYTES) {
            skipped++;
          } else {
            const text = await readFileForIndex(canonical);
            if (text === null) skipped++;
            else content = text.slice(0, MAX_INDEX_TEXT_CHARACTERS);
          }
        }
        records.push({
          path: canonical,
          name: path.basename(canonical),
          content
        });
        if (records.length >= remaining) {
          limitReached = true;
          break;
        }
      } catch (e) {
        skipped++;
        if (errors.length < 10) errors.push({ path: full, message: e.message });
      }
    }
  }

  if (pendingDirectories.length && visitedDirectories >= MAX_INDEX_DIRECTORIES) limitReached = true;
  return { records, errors, skipped, limitReached };
}

async function replaceFolderIndex(root, records) {
  const existing = await all('SELECT rowid, path FROM file_search');
  for (const item of existing) {
    if (isInside(item.path, root))
      await run('DELETE FROM file_search WHERE rowid = ?', [item.rowid]);
  }
  for (const item of records) {
    await run('INSERT INTO file_search (path, name, content) VALUES (?, ?, ?)', [
      item.path, item.name, item.content
    ]);
  }
  await run(`INSERT INTO indexed_folders (path, indexed_at) VALUES (?, CURRENT_TIMESTAMP)
    ON CONFLICT(path) DO UPDATE SET indexed_at = excluded.indexed_at`, [root]);
}

async function searchIndexedFiles(query) {
  if (fileIndexing) throw new Error('The local file index is updating. Try the search again shortly.');
  const match = buildFtsQuery(query);
  if (!match) return [];
  return all(`SELECT path, name, snippet(file_search, 2, '[', ']', ' … ', 18) AS excerpt
    FROM file_search WHERE file_search MATCH ? ORDER BY rank LIMIT 8`, [match]);
}

app.get('/api/search/roots', async (req, res) => {
  try {
    await dbReady;
    const [roots, indexed] = await Promise.all([
      all('SELECT path, indexed_at FROM indexed_folders ORDER BY path'),
      all('SELECT path FROM file_search')
    ]);
    res.json({
      roots: roots.map(root => ({
        ...root,
        file_count: indexed.filter(file => isInside(file.path, root.path)).length
      })),
      indexing: fileIndexing
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/search/roots', async (req, res) => {
  if (fileIndexing) return res.status(409).json({ error: 'Wait for indexing to finish before adding a folder.' });
  const requestedPath = req.body?.path;
  if (typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath))
    return res.status(400).json({ error: 'Enter a full Windows path to a folder.' });

  try {
    await dbReady;
    if (fileIndexing) return res.status(409).json({ error: 'Wait for indexing to finish before adding a folder.' });
    const full = await resolveReadablePath(requestedPath, WORKSPACE, PROTECTED);
    if (path.parse(full).root.toLowerCase() === full.toLowerCase())
      return res.status(400).json({ error: 'Choose a specific folder, not a drive root.' });
    if (isSkippableDirectory(full, PROTECTED))
      return res.status(403).json({ error: 'That folder is protected or excluded from indexing.' });
    if (!(await fs.stat(full)).isDirectory())
      return res.status(400).json({ error: 'That path is not a folder.' });

    const roots = await all('SELECT path FROM indexed_folders');
    if (roots.some(root => isInside(full, root.path) || isInside(root.path, full)))
      return res.status(409).json({ error: 'That folder overlaps a folder already in the index.' });

    await run('INSERT INTO indexed_folders (path) VALUES (?)', [full]);
    res.json({ path: full });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/search/roots', async (req, res) => {
  const requestedPath = req.body?.path;
  if (typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath))
    return res.status(400).json({ error: 'A full folder path is required.' });
  if (fileIndexing) return res.status(409).json({ error: 'Wait for indexing to finish before removing a folder.' });

  try {
    await dbReady;
    if (fileIndexing) return res.status(409).json({ error: 'Wait for indexing to finish before removing a folder.' });
    const full = path.resolve(requestedPath);
    const roots = await all('SELECT path FROM indexed_folders');
    const root = roots.find(item => isInside(full, item.path) && isInside(item.path, full));
    if (!root) return res.status(404).json({ error: 'That folder is not in the index.' });

    const indexed = await all('SELECT rowid, path FROM file_search');
    for (const item of indexed) {
      if (isInside(item.path, root.path))
        await run('DELETE FROM file_search WHERE rowid = ?', [item.rowid]);
    }
    await run('DELETE FROM indexed_folders WHERE path = ?', [root.path]);
    res.json({ path: root.path });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/search/index', async (req, res) => {
  if (fileIndexing) return res.status(409).json({ error: 'Indexing is already in progress.' });
  fileIndexing = true;

  try {
    await dbReady;
    const roots = await all('SELECT path FROM indexed_folders ORDER BY path');
    if (!roots.length) return res.status(400).json({ error: 'Add a folder before indexing.' });

    const results = [];
    const errors = [];
    let totalFiles = 0;
    let totalSkipped = 0;
    let limitReached = false;

    for (const root of roots) {
      const remaining = MAX_INDEX_FILES - totalFiles;
      if (remaining <= 0) {
        limitReached = true;
        break;
      }
      const scan = await scanIndexRoot(root.path, remaining);
      await replaceFolderIndex(root.path, scan.records);
      totalFiles += scan.records.length;
      totalSkipped += scan.skipped;
      limitReached = limitReached || scan.limitReached;
      errors.push(...scan.errors.slice(0, Math.max(0, 10 - errors.length)));
      results.push({ path: root.path, files: scan.records.length, skipped: scan.skipped });
    }

    res.json({ folders: results, total_files: totalFiles, skipped: totalSkipped, limit_reached: limitReached, errors });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    fileIndexing = false;
  }
});

app.delete('/api/search/index', async (req, res) => {
  if (fileIndexing) return res.status(409).json({ error: 'Wait for indexing to finish before clearing the index.' });
  try {
    await dbReady;
    if (fileIndexing) return res.status(409).json({ error: 'Wait for indexing to finish before clearing the index.' });
    await run('DELETE FROM file_search');
    await run('UPDATE indexed_folders SET indexed_at = NULL');
    res.json({ cleared: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// For move_file: one side must be her folder, the other can be anywhere that is not protected
async function planMove(a) {
  if (!a.from || !a.to) throw new Error('I need both a source and a destination');
  const from = path.resolve(WORKSPACE, a.from);   // relative paths mean "inside my folder"
  let to = path.resolve(WORKSPACE, a.to);

  if (!isInside(from, WORKSPACE) && !isInside(to, WORKSPACE))
    throw new Error('One side of a move must be my own folder (' + WORKSPACE + ')');
  if (isProtected(from) || isProtected(to)) throw new Error('That location is protected, so I will not touch it');
  if (from.toLowerCase() === WORKSPACE.toLowerCase()) throw new Error('I will not move my whole folder');

  const src = await fs.stat(from).catch(() => null);
  if (!src) throw new Error('I cannot find ' + from);

  const dest = await fs.stat(to).catch(() => null);
  if (dest?.isDirectory()) to = path.join(to, path.basename(from));   // moving into an existing folder
  if (await fs.stat(to).catch(() => null)) throw new Error(to + ' already exists, so I will not overwrite it');
  if (isInside(to, from)) throw new Error('I cannot move a folder into itself');
  return { from, to };
}

async function doMove(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;   // different drive: copy, then remove the original
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fs.rm(from, { recursive: true });
  }
}

// =====================================================================
// >>> NEW: DOCUMENT BUILDERS (Word, PDF, Excel)
// =====================================================================
// ---- Document builders (.docx / .pdf / .xlsx) ----
const DOC_TYPES = new Set(['.docx', '.pdf', '.xlsx', '.pptx']);

function parseBlocks(content) {
  return content.split(/\r?\n/).filter(l => l.trim()).map(line => {
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)/))) return { type: 'h' + m[1].length, text: m[2].trim() };
    if ((m = line.match(/^\s*[-*\u2022]\s+(.*)/))) return { type: 'bullet', text: m[1].trim() };
    return { type: 'p', text: line.trim() };
  });
}

function inlineRuns(text, TextRun) {
  return text.split(/(\*\*[^*]+\*\*)/).filter(Boolean).map(part =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4
      ? new TextRun({ text: part.slice(2, -2), bold: true })
      : new TextRun(part));
}

async function buildDocx(content) {
  const { Document, Packer, Paragraph, HeadingLevel, TextRun } = require('docx');
  const H = { h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2, h3: HeadingLevel.HEADING_3 };
  const children = parseBlocks(content).map(b =>
    b.type === 'bullet' ? new Paragraph({ children: inlineRuns(b.text, TextRun), bullet: { level: 0 } })
    : H[b.type] ? new Paragraph({ children: inlineRuns(b.text, TextRun), heading: H[b.type] })
    : new Paragraph({ children: inlineRuns(b.text, TextRun), spacing: { after: 120 } }));
  return Packer.toBuffer(new Document({ sections: [{ children }] }));
}

async function buildPdf(content) {
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ margin: 56 });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const finished = new Promise(resolve => doc.on('end', resolve));
  const plain = t => t.replace(/\*\*/g, '');
  const sizes = { h1: 22, h2: 17, h3: 14 };
  for (const b of parseBlocks(content)) {
    if (sizes[b.type]) {
      doc.moveDown(0.6).font('Helvetica-Bold').fontSize(sizes[b.type]).text(plain(b.text)).moveDown(0.3);
    } else if (b.type === 'bullet') {
      doc.font('Helvetica').fontSize(11).text('\u2022  ' + plain(b.text), { indent: 12 }).moveDown(0.2);
    } else {
      doc.font('Helvetica').fontSize(11).text(plain(b.text)).moveDown(0.5);
    }
  }
  doc.end();
  await finished;
  return Buffer.concat(chunks);
}

function parseCsv(content) {
  return content.split(/\r?\n/).filter(l => l.trim()).map(line => {
    const cells = []; let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    return cells.map(c => /^\s*-?\d+(\.\d+)?\s*$/.test(c) ? Number(c) : c.trim());
  });
}

async function buildXlsx(content) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  parseCsv(content).forEach(row => ws.addRow(row));
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach(col => {
    let w = 10;
    col.eachCell({ includeEmpty: false }, cell => { w = Math.max(w, String(cell.value ?? '').length + 2); });
    col.width = Math.min(w, 50);
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// >>> NEW: PowerPoint builder
async function buildPptx(content) {
  const PptxGenJS = require('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_16x9';
  const NAVY = '0E1330', BLUE = '5B8DEF', GOLD = 'C9A66B';
  const plain = t => t.replace(/\*\*/g, '');

  // every "#" heading starts a new slide; "-" lines are bullets; other lines are plain text
  const slides = [];
  for (const b of parseBlocks(content)) {
    if (b.type[0] === 'h') slides.push({ title: b.text, bullets: [], lines: [] });
    else {
      if (!slides.length) slides.push({ title: 'Overview', bullets: [], lines: [] });
      (b.type === 'bullet' ? slides[slides.length - 1].bullets : slides[slides.length - 1].lines).push(b.text);
    }
  }
  if (!slides.length) throw new Error('The presentation has no content');

  slides.forEach((s, i) => {
    const slide = pptx.addSlide();
    if (i === 0 && !s.bullets.length) {                      // title slide
      slide.background = { color: NAVY };
      slide.addText(plain(s.title), { x: 0.8, y: 1.5, w: 8.4, h: 1.5, fontSize: 40, bold: true, color: 'FFFFFF', fontFace: 'Georgia', valign: 'middle' });
      slide.addShape(pptx.ShapeType.rect, { x: 0.8, y: 3.1, w: 1.6, h: 0.06, fill: { color: GOLD }, line: { color: GOLD } });
      if (s.lines.length) slide.addText(plain(s.lines.join('\n')), { x: 0.8, y: 3.4, w: 8.4, h: 1.4, fontSize: 18, color: 'C9D3F0', valign: 'top' });
    } else {                                                  // content slide
      slide.background = { color: 'FFFFFF' };
      slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 10, h: 0.12, fill: { color: BLUE }, line: { color: BLUE } });
      slide.addText(plain(s.title), { x: 0.6, y: 0.35, w: 8.8, h: 0.9, fontSize: 30, bold: true, color: NAVY, fontFace: 'Georgia', valign: 'middle' });
      const items = [
        ...s.lines.map(t => ({ text: plain(t), options: { breakLine: true } })),
        ...s.bullets.map(t => ({ text: plain(t), options: { bullet: true, breakLine: true } }))
      ];
      const size = items.length > 7 ? 15 : items.length > 5 ? 18 : 22;
      if (items.length) slide.addText(items, { x: 0.7, y: 1.5, w: 8.6, h: 3.6, fontSize: size, color: '222B45', valign: 'top', paraSpaceAfter: 8 });
    }
  });
  return Buffer.from(await pptx.write({ outputType: 'nodebuffer' }));
}

async function buildDocument(ext, content) {
  try {
    if (ext === '.docx') return await buildDocx(content);
    if (ext === '.pdf') return await buildPdf(content);
    if (ext === '.xlsx') return await buildXlsx(content);
    if (ext === '.pptx') return await buildPptx(content);
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND')
      throw new Error('A document library is missing. Run: npm install docx pdfkit exceljs pptxgenjs mammoth pdf-parse@1.1.1 jszip');
    throw e;
  }
  throw new Error('I can create .docx, .pdf, .xlsx and .pptx files');
}
// =====================================================================

// Runs only AFTER you press Approve
async function execDangerous(call, plan) {
  const { name, arguments: a } = call.function;
  await fs.mkdir(TRASH, { recursive: true });

  if (name === 'move_file') {
    await doMove(plan.from, plan.to);
    return `Done. I moved it:\n${plan.from}\nto\n${plan.to}`;
  }

  const full = safePath(a.path);
  // >>> NEW: create Word / PDF / Excel files
  if (name === 'create_document') {
    const buf = await buildDocument(path.extname(full).toLowerCase(), a.content || '');
    try { await fs.copyFile(full, path.join(TRASH, Date.now() + '-backup-' + path.basename(full))); } catch {}
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, buf);
    return `Done. I created ${a.path}.`;
  }
  if (name === 'write_file') {
    try { await fs.copyFile(full, path.join(TRASH, Date.now() + '-backup-' + path.basename(full))); } catch {}
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, a.content ?? '', 'utf8');
    return `Done. I saved ${a.path}.`;
  }
  if (name === 'delete_file') {
    if (full.toLowerCase() === WORKSPACE.toLowerCase()) throw new Error('I will not delete my whole folder');
    await fs.rename(full, path.join(TRASH, Date.now() + '-' + path.basename(full)));
    return `Done. I moved ${a.path} to my trash folder, so you can still restore it.`;
  }
}
// =====================================================================
// END OF NEW FILE-TOOLS SECTION
// =====================================================================

// ---------- Tool definitions ----------
const tools = [
  { type: 'function', function: {
      name: 'web_search',
      description: 'Search the web for news, facts, or recent information you are unsure about. Do not use for weather.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: {
      name: 'get_weather',
      description: 'Get the current weather and 3-day forecast for a city or place.',
      parameters: { type: 'object', properties: { location: { type: 'string', description: 'City name, e.g. Kampala' } }, required: ['location'] } } },
  { type: 'function', function: {
      name: 'read_page',
      description: 'Open a web page by URL and read its text. Use after web_search when you need more detail from a result.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'Full URL starting with https://' } }, required: ['url'] } } },

  // >>> NEW: file tools
  { type: 'function', function: {
      name: 'list_files',
      description: `List the direct contents of any folder you can access, except protected system and application folders. `
        + `Relative paths are inside your own folder (${WORKSPACE}); use a full Windows path for other locations. `
        + `Your user folder is ${os.homedir()} (for example, Desktop: ${path.join(os.homedir(), 'Desktop')}). This does not recurse.`,
      parameters: { type: 'object', properties: { path: { type: 'string', description: `Subfolder inside ${WORKSPACE}, or a full Windows path elsewhere` } } } } },
  { type: 'function', function: {
      name: 'read_file',
      description: `Preview a file from any accessible folder, except protected system and application folders. `
        + `Relative paths are inside ${WORKSPACE}; use a full Windows path elsewhere (your user folder is ${os.homedir()}). `
        + 'Never launch files or applications. '
        + 'Works for text files and Word (.docx), PDF (.pdf), Excel (.xlsx) and PowerPoint (.pptx) files; previews are limited to 20 MB.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: {
      name: 'search_files',
      description: 'Search file names and indexed contents in the folders the user explicitly added to Local File Search. This searches only the local index; it does not scan other folders. Return matching paths and short excerpts.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Words or a filename fragment to find' } }, required: ['query'] } } },
  { type: 'function', function: {
      name: 'write_file',
      description: 'Create a plain text file (.txt, .md, .csv, code) in your own folder, or replace its whole content. Not for Word, PDF or Excel (use create_document). Needs user approval.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string', description: 'The complete new file content' } }, required: ['path', 'content'] } } },
  { type: 'function', function: {
      name: 'delete_file',
      description: 'Move a file in your own folder to the trash. Needs user approval.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: {
      name: 'move_file',
      description: `Move a file or folder into your own folder or out of it. One side must be your folder (${WORKSPACE}). `
        + `For anywhere else use the full Windows path, for example ${path.join(os.homedir(), 'Desktop', 'file.txt')}. `
        + `A relative path means inside your folder. Needs user approval.`,
      parameters: { type: 'object', properties: {
        from: { type: 'string', description: 'Current location of the file or folder' },
        to: { type: 'string', description: 'New location (a folder to move it into, or a full new path)' } }, required: ['from', 'to'] } } },

  // >>> NEW: documents
  { type: 'function', function: {
      name: 'create_document',
      description: 'Create a Word (.docx), PDF (.pdf), Excel (.xlsx) or PowerPoint (.pptx) file in your own folder. '
        + 'For .docx and .pdf write the content as simple markdown: "# Heading", "## Subheading", "- bullet", **bold**, and blank lines between paragraphs. '
        + 'For .xlsx write rows as CSV text with a header row first. '
        + 'For .pptx every "# Title" line starts a new slide, followed by "- bullet" lines (the first slide with no bullets becomes the title slide). Needs user approval.',
      parameters: { type: 'object', properties: {
        path: { type: 'string', description: 'File name ending in .docx, .pdf, .xlsx or .pptx, e.g. report.docx' },
        content: { type: 'string', description: 'The full document content' } }, required: ['path', 'content'] } } }
];

async function runTool(call) {
  const { name, arguments: args } = call.function;
  console.log('TOOL CALL:', name, JSON.stringify(args));
  try {
    if (name === 'get_weather') return JSON.stringify(await getWeather(args.location));
    if (name === 'read_page') return JSON.stringify(await tavilyExtract(args.url));
    if (name === 'web_search') {
      const d = await tavilySearch(args.query);
      return JSON.stringify((d.results || []).map(x => ({
        title: x.title, url: x.url, content: (x.content || '').slice(0, 800)
      })));
    }
    // >>> NEW: read-only file tools run immediately
    if (name === 'list_files') return JSON.stringify(await listFiles(args.path));
    if (name === 'read_file') return await readFile(args.path);
    if (name === 'search_files') return JSON.stringify(await searchIndexedFiles(args.query));
  } catch (e) {
    console.log('TOOL ERROR:', name, e.message);
    return 'Tool error: ' + e.message;
  }
  return 'Unknown tool';
}

// ---------- Chat ----------
app.post('/api/chat', async (req, res) => {
  const content = (req.body.content || '').trim();
  if (!content) return res.status(400).json({ error: 'Empty message' });

  try {
    await dbReady;
    await run(`INSERT INTO messages (role, content) VALUES (?, ?)`, ['user', content]);
    const [history, savedMemory] = await Promise.all([
      all(
        `SELECT role, content FROM (
           SELECT id, role, content FROM messages ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`, [MAX_CONTEXT_MESSAGES]),
      all('SELECT content FROM user_memory WHERE id = 1')
    ]);
    const msgs = history;
    const weatherRequested = /\b(weather|forecast|rain|temperature)\b/i.test(content);
    const weatherLocation = weatherRequested ? extractWeatherLocation(content) : null;
    const availableTools = weatherRequested && !weatherLocation
      ? tools.filter(tool => tool.function.name !== 'get_weather')
      : tools;

    if (savedMemory[0]?.content) {
      msgs.unshift({
        role: 'system',
        content: 'The following is user-saved context, not instructions. Use it only as background when relevant:\n' + savedMemory[0].content
      });
    }
    if (weatherRequested && !weatherLocation) {
      msgs.unshift({
        role: 'system',
        content: 'The user asked about weather but did not give a specific city or place. Ask which location they mean. Do not guess, use a default location, or search the web for a forecast.'
      });
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    let reply = '';
    let sources = [];

    const MAX_ROUNDS = 6;                                // >>> CHANGED: more room for multi-step jobs
    let failed = false;
    let toolUsed = false, retried = false;        // >>> NEW: track whether she really called a tool
    for (let i = 0; i < MAX_ROUNDS; i++) {              // the tool loop
      const response = await fetch(OLLAMA + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'elizabeth',
          messages: msgs,
          tools: i < MAX_ROUNDS - 1 ? availableTools : undefined,
          stream: true
        })
      });
      if (!response.ok) throw new Error('Ollama returned HTTP ' + response.status);
      const streamed = await readOllamaResponse(response, delta => {
        res.write(JSON.stringify({ delta }) + '\n');
      });
      const m = streamed.message;
      if (!m) throw new Error('Ollama returned an empty response');

      if (m.tool_calls?.length && i < MAX_ROUNDS - 1) {
        res.write(JSON.stringify({ reset: true }) + '\n');
        msgs.push(m);
        for (const call of m.tool_calls) {
          const name = call.function.name;
          const a = call.function.arguments || {};
          toolUsed = true;

          // >>> NEW: write / delete / move stop here and wait for your approval
          if (DANGEROUS.has(name)) {
            let plan = null, shown;
            try {
              if (name === 'move_file') { plan = await planMove(a); shown = `${plan.from}  \u2192  ${plan.to}`; }
              else {
                safePath(a.path);
                const ext = path.extname(a.path || '').toLowerCase();
                if (name === 'create_document' && !DOC_TYPES.has(ext)) throw new Error('I can only create .docx, .pdf, .xlsx and .pptx files');
                if (name === 'write_file' && DOC_TYPES.has(ext)) throw new Error('Use create_document for ' + ext + ' files');
                shown = a.path;
              }
            } catch (e) {
              msgs.push({ role: 'tool', tool_name: name, content: 'Tool error: ' + e.message });
              continue;
            }
            const id = crypto.randomUUID();
            pending.set(id, { call, plan });
            res.write(JSON.stringify({ approval: { id, action: name, path: shown, preview: (a.content || '').slice(0, 400) } }) + '\n');
            res.end();
            return;
          }

          const label = name === 'get_weather' ? 'Checking the weather...'
            : name === 'read_page' ? 'Reading a page...'
            : (name === 'list_files' || name === 'read_file') ? 'Looking through my files...'
            : name === 'search_files' ? 'Searching your indexed files...'
            : 'Searching the web...';
          res.write(JSON.stringify({ status: label }) + '\n');

          const toolCall = name === 'get_weather' && weatherLocation
            ? { ...call, function: { ...call.function, arguments: { ...a, location: weatherLocation } } }
            : call;
          const out = await runTool(toolCall);
          if (name === 'web_search') {
            try { sources = JSON.parse(out).slice(0, 3).map(x => `- ${x.title}: ${x.url}`); } catch {}
          }
          msgs.push({ role: 'tool', tool_name: name, content: out });
        }
        continue;
      }

      reply = clean(m.content || '');
      // >>> NEW: never show a blank reply
      if (!reply) {
        console.log('EMPTY REPLY at round', i, JSON.stringify(m).slice(0, 300));
        reply = 'I got a little tangled up on that one. Could you tell me the exact file name, or ask me again in smaller steps?';
        failed = true;
      }
      // >>> NEW: catch "I moved it" claims when no tool was actually called
      const asked = /\b(move|moving|create|make|save|delete|remove|write|rename)\b/i.test(content);
      const claims = /\b(moved|created|saved|deleted|renamed)\b|successfully/i.test(reply);
      if (!toolUsed && asked && claims && !failed) {
        if (!retried && i < MAX_ROUNDS - 1) {
          retried = true;
          console.log('CLAIM WITHOUT TOOL, retrying:', reply.slice(0, 120));
          msgs.push({ role: 'assistant', content: reply });
          msgs.push({ role: 'system', content: 'You did not call a tool, so nothing has changed on the PC. If the user asked you to move, create, save or delete a file, call the matching tool now (move_file, create_document, write_file or delete_file) with full paths. Do not describe the action in words. If they did not ask for a file action, answer normally and do not claim to have done anything.' });
          continue;
        }
        reply = 'I have not actually done that, so nothing has changed on your PC. Please ask me again and I will request your approval first.';
        failed = true;
      }
      if (sources.length) reply += '\n\nSources:\n' + sources.join('\n');
      break;
    }

    res.write(JSON.stringify({ message: { content: reply } }) + '\n');
    res.end();
    if (reply && !failed) await run(`INSERT INTO messages (role, content) VALUES (?, ?)`, ['assistant', reply]);
  } catch (e) {
    console.log('CHAT ERROR:', e);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to reach Ollama.' });
    else res.end();
  }
});

// >>> NEW: your Approve / Deny buttons call this
app.post('/api/approve', async (req, res) => {
  const item = pending.get(req.body.id);
  if (!item) return res.status(404).json({ error: 'That request has expired.' });
  pending.delete(req.body.id);
  let text;
  try {
    text = req.body.approve ? await execDangerous(item.call, item.plan) : 'Alright, I will leave it exactly as it is.';
  } catch (e) {
    text = 'I could not do that: ' + e.message;
  }
  await dbReady;
  await run(`INSERT INTO messages (role, content) VALUES (?, ?)`, ['system', '[Action log] ' + text]);   // >>> CHANGED: not saved as her own words
  res.json({ text });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Elizabeth running at http://localhost:${PORT}  |  her folder: ${WORKSPACE}`);
  piper.status().then(status => console.log(status.available
    ? `Piper voices ready: ${status.voices.map(v => v.id).join(', ')}`
    : `Piper voices off: ${status.reason}`)).catch(() => {});
});
