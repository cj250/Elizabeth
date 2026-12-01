'use strict';
// Piper neural text-to-speech: natural-sounding voices that run fully offline.
// https://github.com/rhasspy/piper (now maintained at https://github.com/OHF-Voice/piper1-gpl)
//
// Two engines are supported:
//   - "process": the standalone piper executable. One process is kept running per
//     voice using --json-input, so the model is loaded once and each sentence is fast.
//   - "http": an already-running `python -m piper.http_server` (set PIPER_URL).

const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const MAX_TEXT_CHARACTERS = 1000;
const VOICE_CACHE_MS = 10000;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// "en_GB-jenny_dioco-medium" -> { name: "Jenny Dioco", lang: "en-GB", quality: "medium" }
function describeVoice(id, config = {}) {
  const parts = id.split('-');
  const langCode = config.language?.code || (/^[a-z]{2,3}_[A-Z]{2}$/.test(parts[0]) ? parts[0] : '');
  const rawName = parts.length >= 3 ? parts.slice(1, -1).join('-') : (config.dataset || id);
  const name = rawName.split(/[_-]+/).filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  return {
    id,
    name: name || id,
    lang: langCode.replace('_', '-'),
    quality: config.audio?.quality || (parts.length >= 3 ? parts[parts.length - 1] : ''),
    speakers: Number(config.num_speakers) || 1
  };
}

function sortVoices(voices) {
  const rank = voice => (voice.lang === 'en-GB' ? 0 : voice.lang.startsWith('en') ? 1 : 2);
  return voices.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

// Finds voices in a folder: each needs <id>.onnx plus its <id>.onnx.json config.
async function listVoiceFiles(dir) {
  let names;
  try { names = await fs.readdir(dir); } catch { return []; }
  const voices = [];
  for (const file of names) {
    if (!file.endsWith('.onnx')) continue;
    const id = file.slice(0, -'.onnx'.length);
    if (!VOICE_ID.test(id) || !names.includes(`${file}.json`)) continue;
    let config = {};
    try { config = JSON.parse(await fs.readFile(path.join(dir, `${file}.json`), 'utf8')); } catch { continue; }
    voices.push({ ...describeVoice(id, config), modelPath: path.join(dir, file) });
  }
  return sortVoices(voices);
}

function wavIsComplete(buffer) {
  return buffer.length >= 44 && buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WAVE' && buffer.readUInt32LE(4) + 8 <= buffer.length;
}

// Piper prints the output path *before* its file stream is closed, so the last
// bytes may land a moment later. Wait until the WAV is as long as its header says.
async function readCompleteWav(file, attempts = 80, delayMs = 25) {
  let buffer = Buffer.alloc(0);
  for (let i = 0; i < attempts; i++) {
    try { buffer = await fs.readFile(file); } catch { buffer = Buffer.alloc(0); }
    if (wavIsComplete(buffer)) return buffer;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  if (buffer.length > 44) return buffer;
  throw new Error('Piper did not produce any audio.');
}

class PiperProcess {
  constructor({ command, commandArgs = [], modelPath, tmpDir, timeoutMs = 30000, idleMs = 10 * 60 * 1000 }) {
    Object.assign(this, { command, commandArgs, modelPath, tmpDir, timeoutMs, idleMs });
    this.child = null;
    this.waiter = null;
    this.queue = Promise.resolve();
    this.stderrTail = '';
    this.idleTimer = null;
    this.spawnCount = 0;
  }

  start() {
    this.spawnCount++;
    this.stderrTail = '';
    let stdoutBuffer = '';
    const child = spawn(this.command, [
      ...this.commandArgs,
      '--model', this.modelPath,
      '--json-input',
      '--output_dir', this.tmpDir
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => {}); // reported through 'exit' instead
    // Each request waits on the process it was sent to, so a late event from a
    // killed process can never complete or fail a request sent to its replacement.
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line && this.waiter?.child === child) this.waiter.resolve(line);
      }
    });
    child.stderr.on('data', chunk => { this.stderrTail = (this.stderrTail + chunk).slice(-2000); });
    const fail = error => {
      if (this.child === child) this.child = null;
      if (this.waiter?.child === child) this.waiter.reject(error);
    };
    child.on('error', error => fail(error.code === 'ENOENT'
      ? httpError(503, `Piper was not found at ${this.command}. Run "npm run setup:piper".`)
      : error));
    child.on('exit', code => fail(new Error(
      `Piper stopped unexpectedly (exit ${code}). ${this.stderrTail.trim().split('\n').slice(-3).join(' ')}`.trim())));
  }

  synthesize(text) {
    const job = this.queue.then(() => this.run(text));
    this.queue = job.catch(() => {});
    return job;
  }

  async run(text) {
    clearTimeout(this.idleTimer);
    if (!this.child) this.start();
    const outputFile = path.join(this.tmpDir, `${crypto.randomUUID()}.wav`);
    const child = this.child;
    const printed = new Promise((resolve, reject) => { this.waiter = { resolve, reject, child }; });
    const timer = setTimeout(() => {
      this.waiter?.reject(httpError(504, 'Piper took too long to respond.'));
      this.kill();
    }, this.timeoutMs);
    try {
      child.stdin.write(JSON.stringify({ text, output_file: outputFile }) + '\n');
      await printed;
      return await readCompleteWav(outputFile);
    } finally {
      clearTimeout(timer);
      this.waiter = null;
      fs.rm(outputFile, { force: true }).catch(() => {});
      this.idleTimer = setTimeout(() => this.kill(), this.idleMs);
      this.idleTimer.unref?.();
    }
  }

  kill() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.stdin.end(); } catch (_) {}
      try { child.kill(); } catch (_) {}
    }
  }
}

class PiperHttp {
  constructor(url, timeoutMs = 30000) {
    this.url = url.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  async voices() {
    const response = await fetch(`${this.url}/voices`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Piper server returned ${response.status}.`);
    const data = await response.json();
    return sortVoices(Object.entries(data || {})
      .filter(([id]) => VOICE_ID.test(id))
      .map(([id, config]) => describeVoice(id, config)));
  }

  async synthesize(text, voiceId) {
    const response = await fetch(`${this.url}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: voiceId }),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!response.ok) throw httpError(502, `Piper server returned ${response.status}.`);
    return Buffer.from(await response.arrayBuffer());
  }
}

class PiperService {
  constructor({ exePath, voicesDir, url = '', commandArgs = [], maxProcesses = 2, timeoutMs = 30000, idleMs } = {}) {
    Object.assign(this, { exePath, voicesDir, commandArgs, maxProcesses, timeoutMs, idleMs });
    this.http = url ? new PiperHttp(url, timeoutMs) : null;
    this.processes = new Map(); // voice id -> PiperProcess, in least-recently-used order
    this.processesCreated = 0;
    this.cache = null;
    this.tmpDir = null;
    this.tmpDirPromise = null;
  }

  // What the UI needs: is Piper usable, and which voices are installed?
  async status({ fresh = false } = {}) {
    if (!fresh && this.cache && Date.now() - this.cache.at < VOICE_CACHE_MS) return this.cache.value;
    let value;
    if (this.http) {
      try {
        const voices = await this.http.voices();
        value = { available: voices.length > 0, engine: 'http', voices,
          reason: voices.length ? '' : 'The Piper server has no voices.' };
      } catch (error) {
        value = { available: false, engine: 'http', voices: [], reason: `Cannot reach the Piper server at ${this.http.url}: ${error.message}` };
      }
    } else {
      let installed = true;
      try { await fs.access(this.exePath); } catch { installed = false; }
      const voices = await listVoiceFiles(this.voicesDir);
      value = {
        available: installed && voices.length > 0,
        engine: 'process',
        voices,
        reason: !installed ? 'Piper is not installed. Run "npm run setup:piper".'
          : !voices.length ? `No Piper voices found in ${this.voicesDir}. Run "npm run setup:piper".` : ''
      };
    }
    this.cache = { at: Date.now(), value };
    return value;
  }

  // Public view without local file paths.
  async publicStatus() {
    const { voices, ...rest } = await this.status();
    return { ...rest, voices: voices.map(({ modelPath, ...voice }) => voice) };
  }

  async synthesize(text, voiceId) {
    if (typeof text !== 'string' || !text.trim()) throw httpError(400, 'Text to speak is required.');
    if (text.length > MAX_TEXT_CHARACTERS) throw httpError(413, `Text to speak is limited to ${MAX_TEXT_CHARACTERS} characters per request.`);
    if (typeof voiceId !== 'string' || !VOICE_ID.test(voiceId)) throw httpError(400, 'A valid Piper voice is required.');
    const status = await this.status();
    if (!status.available) throw httpError(503, status.reason || 'Piper is not available.');
    const voice = status.voices.find(item => item.id === voiceId);
    if (!voice) throw httpError(404, `The Piper voice "${voiceId}" is not installed.`);
    const clean = text.replace(/\s+/g, ' ').trim();

    if (this.http) return this.http.synthesize(clean, voice.id);
    return (await this.processFor(voice)).synthesize(clean);
  }

  async processFor(voice) {
    if (!this.tmpDirPromise) this.tmpDirPromise = fs.mkdtemp(path.join(os.tmpdir(), 'elizabeth-piper-'));
    this.tmpDir = await this.tmpDirPromise;
    // No awaits below this line: concurrent requests must share one process per voice.
    let proc = this.processes.get(voice.id);
    if (proc) {
      this.processes.delete(voice.id); // refresh LRU position
    } else {
      this.processesCreated++;
      proc = new PiperProcess({
        command: this.exePath, commandArgs: this.commandArgs, modelPath: voice.modelPath,
        tmpDir: this.tmpDir, timeoutMs: this.timeoutMs, idleMs: this.idleMs
      });
    }
    this.processes.set(voice.id, proc);
    while (this.processes.size > this.maxProcesses) {
      const [oldestId, oldest] = this.processes.entries().next().value;
      oldest.kill();
      this.processes.delete(oldestId);
    }
    return proc;
  }

  close() {
    for (const proc of this.processes.values()) proc.kill();
    this.processes.clear();
    if (this.tmpDir) {
      try { require('fs').rmSync(this.tmpDir, { recursive: true, force: true }); } catch (_) {}
      this.tmpDir = null;
      this.tmpDirPromise = null;
    }
  }
}

module.exports = { PiperService, PiperProcess, PiperHttp, listVoiceFiles, describeVoice, wavIsComplete, MAX_TEXT_CHARACTERS };
