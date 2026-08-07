// ── PERSISTENT WHISPER WORKER MANAGER ────────────────────────────────────
// Spawns stream_worker.py ONCE at server startup and keeps it alive for the
// life of the process. Talks to it over stdin/stdout using newline-delimited
// JSON, matching requests to responses by a request id (chunks from multiple
// concurrent stream sessions can be in flight at once, so order isn't safe
// to assume).

const { spawn } = require('child_process');
const readline = require('readline');
const crypto = require('crypto');
const path = require('path');

// Windows dev machines use a local venv; Linux hosts (VPS/Render) use
// whatever `python3` resolves to, expected to have faster-whisper installed.
// Override with PYTHON_BIN in .env if your setup differs from both defaults.
const DEFAULT_PYTHON = process.platform === 'win32' ? 'venv\\Scripts\\python.exe' : 'python3';
const PYTHON_BIN = process.env.PYTHON_BIN || DEFAULT_PYTHON;

let worker = null;
let rl = null;
const pending = new Map(); // request id -> { resolve, reject }
let ready = false;
const waitingForReady = [];

function start() {
  worker = spawn(PYTHON_BIN, ['-u', path.join(__dirname, 'stream_worker.py')], {
    cwd: __dirname,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  rl = readline.createInterface({ input: worker.stdout });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg);
  });

  worker.stderr.on('data', (d) => {
    const line = d.toString().trim();
    if (!line) return;
    console.log(`[Whisper] ${line}`);
    if (line.includes('ready for chunks') && !ready) {
      ready = true;
      waitingForReady.splice(0).forEach(fn => fn());
    }
  });

  worker.on('exit', (code) => {
    console.error(`[Whisper] Worker died (code ${code}) — restarting in 3s`);
    ready = false;
    // Fail everything in flight rather than leaving callers hanging forever
    for (const [, p] of pending) p.reject(new Error('Whisper worker restarted'));
    pending.clear();
    setTimeout(start, 3000);
  });
}

function whenReady() {
  return new Promise((resolve) => {
    if (ready) return resolve();
    waitingForReady.push(resolve);
  });
}

// Transcribes one audio chunk file. Resolves { text, language, latency }.
async function transcribeChunk(chunkPath, language = null) {
  await whenReady();
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.stdin.write(JSON.stringify({ id, path: chunkPath, language }) + '\n');
    // Don't let one stuck request hang a caller forever
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error('Transcription timeout')); }
    }, 20000);
  });
}

module.exports = { start, transcribeChunk };
