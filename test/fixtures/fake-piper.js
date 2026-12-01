// Test double for the piper executable's --json-input mode (see rhasspy/piper src/cpp/main.cpp).
// Like the real binary, it prints the output path *before* the WAV file is fully written.
// Text containing "slow" delays the reply; "crash" makes the process exit.
const fs = require('fs');
const readline = require('readline');

const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
if (!args.includes('--json-input') || !fs.existsSync(model)) {
  process.stderr.write('bad arguments\n');
  process.exit(2);
}
process.stderr.write(`[piper] [info] Loaded voice ${model} pid=${process.pid}\n`);

function wav(seconds = 0.2, rate = 22050) {
  const samples = Math.floor(seconds * rate);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + samples * 2, 4); buffer.write('WAVE', 8);
  buffer.write('fmt ', 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

const lines = [];
let busy = false;
readline.createInterface({ input: process.stdin }).on('line', line => { lines.push(line); next(); });

function next() {
  if (busy || !lines.length) return;
  busy = true;
  const { text, output_file: out } = JSON.parse(lines.shift());
  if (text.includes('crash')) process.exit(3);
  setTimeout(() => {
    const data = wav();
    const fd = fs.openSync(out, 'w');
    fs.writeSync(fd, data, 0, 100);          // partial write...
    process.stdout.write(out + '\n');         // ...path printed before the file is closed
    setTimeout(() => {
      fs.writeSync(fd, data, 100, data.length - 100);
      fs.closeSync(fd);
      busy = false;
      next();
    }, 40);
  }, text.includes('slow') ? 1500 : 10);
}
