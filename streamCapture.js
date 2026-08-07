// ── LIVESTREAM CAPTURE ────────────────────────────────────────────────────
// Pulls real audio from a live URL (YouTube Live, etc.) and turns it into a
// stream of transcribed + translated captions.
//
// Pipeline: yt-dlp (resolves + downloads the live audio) → piped into ffmpeg
// (segments it into fixed-length WAV chunks as they complete) → each finished
// chunk is sent to the persistent Whisper worker (stream_worker.py) → text
// comes back → caller translates it and broadcasts to subscribers.
//
// One capture session per unique stream URL — if multiple viewers watch the
// same stream, they share a single yt-dlp/ffmpeg pipeline (ref-counted),
// instead of each spawning their own (wasteful, and more likely to trip
// rate limits on the source platform).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CHUNK_SECONDS = 4; // shorter = lower latency, more overhead per chunk
const TMP_ROOT = path.join(os.tmpdir(), 'hermia-streams');

const sessions = new Map(); // url -> session

class StreamSession {
  constructor(url) {
    this.url = url;
    this.dir = path.join(TMP_ROOT, crypto.randomUUID());
    this.subscribers = new Set(); // { onCaption(text), onError(msg), onStatus(msg) }
    this.listOffset = 0;
    this.pollTimer = null;
    this.ytdlp = null;
    this.ffmpeg = null;
    this.stopped = false;
  }

  addSubscriber(sub) { this.subscribers.add(sub); }
  removeSubscriber(sub) { this.subscribers.delete(sub); return this.subscribers.size; }

  broadcast(event, payload) {
    for (const sub of this.subscribers) {
      try { sub[event]?.(payload); } catch (_) {}
    }
  }

  async start(transcribeFn) {
    this.transcribeFn = transcribeFn;
    fs.mkdirSync(this.dir, { recursive: true });
    this.listFile = path.join(this.dir, 'segments.txt');
    fs.writeFileSync(this.listFile, '');

    this.broadcast('onStatus', 'Resolving stream…');

    // yt-dlp writes the live audio (whatever container the source gives us,
    // e.g. webm/opus) straight to stdout — no re-encoding on its side.
    this.ytdlp = spawn('yt-dlp', [
      '-f', 'bestaudio/best',
      '--no-part', '--quiet', '--no-warnings',
      '-o', '-',
      this.url,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    // ffmpeg reads that raw stream and cuts it into fixed-length WAV chunks.
    // -segment_list appends the filename of each chunk to segments.txt the
    // MOMENT that chunk is finalized — that's our signal it's safe to read
    // (vs. guessing from file existence, which can race a half-written file).
    this.ffmpeg = spawn('ffmpeg', [
      '-i', 'pipe:0',
      '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
      '-f', 'segment', '-segment_time', String(CHUNK_SECONDS),
      '-reset_timestamps', '1',
      '-segment_list', this.listFile, '-segment_list_flags', '+live', '-segment_list_type', 'flat',
      '-y', path.join(this.dir, 'chunk_%05d.wav'),
    ], { stdio: ['pipe', 'ignore', 'pipe'] });

    this.ytdlp.stdout.pipe(this.ffmpeg.stdin);

    let ytdlpErr = '';
    this.ytdlp.stderr.on('data', (d) => { ytdlpErr += d.toString(); });
    this.ytdlp.on('exit', (code) => {
      if (code !== 0 && !this.stopped) {
        const reason = /private|unavailable|not.*live|no longer live/i.test(ytdlpErr)
          ? 'Stream is unavailable, private, or has ended'
          : 'Could not resolve that stream URL';
        this.broadcast('onError', reason);
        this.stop();
      }
    });

    this.ffmpeg.stderr.on('data', () => {}); // ffmpeg is chatty on stderr even when healthy — ignore
    this.ffmpeg.on('exit', () => {
      if (!this.stopped) { this.broadcast('onError', 'Stream capture stopped unexpectedly'); this.stop(); }
    });

    this.broadcast('onStatus', 'Listening…');
    this.pollTimer = setInterval(() => this._pollNewChunks(), 500);
  }

  _pollNewChunks() {
    if (this.stopped) return;
    let content;
    try { content = fs.readFileSync(this.listFile, 'utf8'); } catch (_) { return; }
    if (content.length <= this.listOffset) return;

    const newText = content.slice(this.listOffset);
    this.listOffset = content.length;
    const files = newText.split('\n').map(l => l.trim()).filter(Boolean);

    for (const filename of files) this._transcribeChunk(path.join(this.dir, filename));
  }

  async _transcribeChunk(chunkPath) {
    try {
      const result = await this.transcribeFn(chunkPath);
      if (result?.text) this.broadcast('onCaption', result);
    } catch (e) {
      console.error('[StreamCapture] Transcription failed:', e.message);
    } finally {
      fs.unlink(chunkPath, () => {}); // best-effort cleanup, never block the pipeline on it
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.pollTimer);
    this.ytdlp?.kill('SIGKILL');
    this.ffmpeg?.kill('SIGKILL');
    fs.rm(this.dir, { recursive: true, force: true }, () => {});
    sessions.delete(this.url);
  }
}

// ── PUBLIC API ────────────────────────────────────────────────────────────

function joinStream(url, subscriber, transcribeFn) {
  let session = sessions.get(url);
  if (!session) {
    session = new StreamSession(url);
    sessions.set(url, session);
    session.start(transcribeFn).catch(e => {
      subscriber.onError?.(`Failed to start capture: ${e.message}`);
      session.stop();
    });
  }
  session.addSubscriber(subscriber);
  return session;
}

function leaveStream(url, subscriber) {
  const session = sessions.get(url);
  if (!session) return;
  const remaining = session.removeSubscriber(subscriber);
  if (remaining === 0) session.stop(); // last viewer left — tear down the pipeline
}

module.exports = { joinStream, leaveStream };
