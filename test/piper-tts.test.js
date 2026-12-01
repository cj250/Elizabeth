const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { PiperService, listVoiceFiles, describeVoice, wavIsComplete } = require('../lib/piper-tts');

const FAKE_PIPER = path.join(__dirname, 'fixtures', 'fake-piper.js');

async function makeVoicesDir(ids) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'piper-voices-'));
  for (const id of ids) {
    await fs.writeFile(path.join(dir, `${id}.onnx`), 'model');
    await fs.writeFile(path.join(dir, `${id}.onnx.json`), JSON.stringify({
      language: { code: id.split('-')[0] }, audio: { sample_rate: 22050, quality: id.split('-').pop() }, num_speakers: 1
    }));
  }
  return dir;
}

// Runs the fake piper through Node so the test works on Windows, macOS and Linux.
function fakeService(voicesDir, options = {}) {
  return new PiperService({ exePath: process.execPath, commandArgs: [FAKE_PIPER], voicesDir, ...options });
}

test('describeVoice turns Piper voice ids into friendly names', () => {
  assert.deepEqual(describeVoice('en_GB-jenny_dioco-medium'),
    { id: 'en_GB-jenny_dioco-medium', name: 'Jenny Dioco', lang: 'en-GB', quality: 'medium', speakers: 1 });
  assert.equal(describeVoice('en_GB-northern_english_male-medium').name, 'Northern English Male');
  assert.equal(describeVoice('custom', { language: { code: 'en_US' } }).lang, 'en-US');
});

test('listVoiceFiles needs both .onnx and .onnx.json and lists British voices first', async () => {
  const dir = await makeVoicesDir(['en_US-amy-medium', 'en_GB-alan-medium']);
  await fs.writeFile(path.join(dir, 'orphan.onnx'), 'no config');
  await fs.writeFile(path.join(dir, 'notes.txt'), 'ignore');
  const voices = await listVoiceFiles(dir);
  assert.deepEqual(voices.map(v => v.id), ['en_GB-alan-medium', 'en_US-amy-medium']);
  assert.ok(voices[0].modelPath.endsWith('en_GB-alan-medium.onnx'));
  assert.deepEqual(await listVoiceFiles(path.join(dir, 'missing')), []);
});

test('status explains what is missing', async () => {
  const dir = await makeVoicesDir([]);
  const missingExe = new PiperService({ exePath: path.join(dir, 'nope.exe'), voicesDir: dir });
  assert.match((await missingExe.status()).reason, /not installed/);
  const noVoices = fakeService(dir);
  const status = await noVoices.status();
  assert.equal(status.available, false);
  assert.match(status.reason, /No Piper voices/);
});

test('publicStatus does not expose local file paths', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium']));
  const status = await service.publicStatus();
  assert.equal(status.available, true);
  assert.equal(status.voices[0].modelPath, undefined);
});

test('synthesize returns a complete WAV and reuses one process per voice', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium']));
  try {
    const first = await service.synthesize('Hello there.', 'en_GB-alba-medium');
    const second = await service.synthesize('How are you today?', 'en_GB-alba-medium');
    assert.ok(wavIsComplete(first), 'waits for the file to be fully written');
    assert.equal(first.length, 44 + Math.floor(0.2 * 22050) * 2);
    assert.ok(wavIsComplete(second));
    assert.equal(service.processes.get('en_GB-alba-medium').spawnCount, 1);
  } finally {
    service.close();
  }
});

test('concurrent requests are queued and all succeed', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium']));
  try {
    const results = await Promise.all(['One.', 'Two.', 'Three.'].map(t => service.synthesize(t, 'en_GB-alba-medium')));
    assert.ok(results.every(wavIsComplete));
    assert.equal(service.processesCreated, 1, 'concurrent requests share one piper process');
    assert.equal(service.processes.get('en_GB-alba-medium').spawnCount, 1);
  } finally {
    service.close();
  }
});

test('synthesize validates input', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium']));
  await assert.rejects(service.synthesize('', 'en_GB-alba-medium'), { status: 400 });
  await assert.rejects(service.synthesize('x'.repeat(1001), 'en_GB-alba-medium'), { status: 413 });
  await assert.rejects(service.synthesize('Hi', '../../secret'), { status: 400 });
  await assert.rejects(service.synthesize('Hi', 'en_US-unknown-low'), { status: 404 });
  service.close();
});

test('recovers after the piper process crashes', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium']));
  try {
    await assert.rejects(service.synthesize('please crash', 'en_GB-alba-medium'), /stopped unexpectedly/);
    const wav = await service.synthesize('Back again.', 'en_GB-alba-medium');
    assert.ok(wavIsComplete(wav));
    assert.equal(service.processes.get('en_GB-alba-medium').spawnCount, 2);
  } finally {
    service.close();
  }
});

test('times out a stuck process and recovers', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium']), { timeoutMs: 300 });
  try {
    await assert.rejects(service.synthesize('this is slow', 'en_GB-alba-medium'), { status: 504 });
    assert.ok(wavIsComplete(await service.synthesize('Quick one.', 'en_GB-alba-medium')));
  } finally {
    service.close();
  }
});

test('keeps at most maxProcesses voices loaded', async () => {
  const service = fakeService(await makeVoicesDir(['en_GB-alba-medium', 'en_GB-alan-medium', 'en_US-amy-medium']), { maxProcesses: 2 });
  try {
    for (const id of ['en_GB-alba-medium', 'en_GB-alan-medium', 'en_US-amy-medium']) await service.synthesize('Hi.', id);
    assert.deepEqual([...service.processes.keys()], ['en_GB-alan-medium', 'en_US-amy-medium']);
  } finally {
    service.close();
  }
});

test('http engine talks to a piper.http_server', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url === '/voices') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ 'en_GB-cori-high': { language: { code: 'en_GB' }, audio: { quality: 'high' } } }));
      }
      if (req.url === '/synthesize' && req.method === 'POST') {
        requests.push(JSON.parse(body));
        res.setHeader('Content-Type', 'audio/wav');
        return res.end(Buffer.from('RIFF....WAVE'));
      }
      res.statusCode = 404; res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const service = new PiperService({ url: `http://127.0.0.1:${server.address().port}/` });
    const status = await service.publicStatus();
    assert.equal(status.engine, 'http');
    assert.deepEqual(status.voices.map(v => [v.id, v.name, v.lang]), [['en_GB-cori-high', 'Cori', 'en-GB']]);
    const audio = await service.synthesize('  Hello\n there. ', 'en_GB-cori-high');
    assert.equal(audio.toString(), 'RIFF....WAVE');
    assert.deepEqual(requests, [{ text: 'Hello there.', voice: 'en_GB-cori-high' }]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('http engine reports an unreachable server', async () => {
  const service = new PiperService({ url: 'http://127.0.0.1:9' });
  const status = await service.status();
  assert.equal(status.available, false);
  assert.match(status.reason, /Cannot reach the Piper server/);
});
