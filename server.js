require('dotenv').config();
const express = require('express');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');

const whisperWorker = require('./whisperWorker');
const streamCapture = require('./streamCapture');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ── Translation helper ──
function callTranslation(text, targetLang, callback) {
  const postData = JSON.stringify({ text, targetLang });
  const options = {
    hostname: 'hermia-translation-oldb.onrender.com',
    port: 443,
    path: '/',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(postData)
    }
  };
  const req = https.request(options, (res) => {
    let d = '';
    res.on('data', chunk => d += chunk);
    res.on('end', () => {
      try { callback(null, JSON.parse(d)); }
      catch(e) { callback(e); }
    });
  });
  req.on('error', (e) => callback(e));
  req.write(postData);
  req.end();
}

app.get('/health', (req, res) => {
  res.json({
    status: 'Hermia is running',
    version: '1.0.0',
    models: {
      transcription: 'faster-whisper (persistent worker)',
      translation: 'MyMemory via hermia-translation-oldb.onrender.com'
    }
  });
});

app.post('/translate', (req, res) => {
  const { text, targetLang } = req.body;
  if (!text || !targetLang) return res.status(400).json({ error: 'Missing text or targetLang' });
  callTranslation(text, targetLang, (err, result) => {
    if (err) return res.status(500).json({ error: 'Translation server error' });
    res.json(result);
  });
});

app.post('/transcribe', async (req, res) => {
  const { audio, language } = req.body;
  if (!audio) return res.status(400).json({ error: 'Missing audio' });
  const audioPath = path.join(__dirname, `temp_${Date.now()}.wav`);
  fs.writeFileSync(audioPath, Buffer.from(audio, 'base64'));
  try {
    const result = await whisperWorker.transcribeChunk(audioPath, language || null);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    fs.unlink(audioPath, () => {});
  }
});

wss.on('connection', (ws) => {
  console.log('Client connected');
  ws.send(JSON.stringify({ type: 'connected', message: 'Hermia ready' }));

  // Per-connection stream subscription state (a socket can watch one live
  // stream at a time — start_stream while already subscribed switches streams)
  let activeStreamUrl = null;
  let streamTargetLangs = [];

  const streamSubscriber = {
    onStatus: (message) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: 'stream_status', message })),
    onError: (message) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: 'stream_error', message })),
    onCaption: ({ text, language, latency }) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify({ type: 'stream_caption', text, language, latency }));
      // Fan the transcribed line out to every language this viewer wants,
      // reusing the same translation relay + 'translation' message shape
      // the client already knows how to render.
      streamTargetLangs.forEach(lang => {
        callTranslation(text, lang, (err, result) => {
          if (err || ws.readyState !== ws.OPEN) return;
          ws.send(JSON.stringify({ type: 'translation', language: lang, original: text, translated: result.translated }));
        });
      });
    },
  };

  function leaveActiveStream() {
    if (activeStreamUrl) streamCapture.leaveStream(activeStreamUrl, streamSubscriber);
    activeStreamUrl = null;
  }

  ws.on('message', async (data) => {
    try {
      const msg = JSON.parse(data);

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }

      if (msg.type === 'translate') {
        const { text, targetLangs } = msg;
        targetLangs.forEach(lang => {
          callTranslation(text, lang, (err, result) => {
            if (err) return;
            ws.send(JSON.stringify({
              type: 'translation',
              language: lang,
              original: text,
              translated: result.translated
            }));
          });
        });
      }

      if (msg.type === 'transcribe') {
        const audioPath = path.join(__dirname, `temp_${Date.now()}.wav`);
        fs.writeFileSync(audioPath, Buffer.from(msg.audio, 'base64'));
        try {
          const result = await whisperWorker.transcribeChunk(audioPath, msg.language || null);
          ws.send(JSON.stringify({ type: 'caption', text: result.text, language: result.language, latency: result.latency }));
        } catch (e) {
          ws.send(JSON.stringify({ type: 'error', message: e.message }));
        } finally {
          fs.unlink(audioPath, () => {});
        }
      }

      // ── Real livestream ingestion — pulls real audio from a live URL ──
      if (msg.type === 'start_stream') {
        const { url, targetLangs } = msg;
        if (!url) { ws.send(JSON.stringify({ type: 'stream_error', message: 'No URL provided' })); return; }
        leaveActiveStream(); // switch streams cleanly if one was already active
        activeStreamUrl = url;
        streamTargetLangs = Array.isArray(targetLangs) ? targetLangs : [];
        streamCapture.joinStream(url, streamSubscriber, whisperWorker.transcribeChunk);
      }

      if (msg.type === 'stop_stream') {
        leaveActiveStream();
        ws.send(JSON.stringify({ type: 'stream_status', message: 'Stopped' }));
      }

    } catch(e) {
      ws.send(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  ws.on('close', () => {
    leaveActiveStream();
    console.log('Client disconnected');
  });
});

whisperWorker.start();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`
  ╔════════════════════════════════╗
  ║   Hermia Server Running        ║
  ║   Translation: Render Cloud    ║
  ║   http://localhost:${PORT}         ║
  ╚════════════════════════════════╝
  `);
});
