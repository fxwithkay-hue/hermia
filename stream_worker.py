# ── PERSISTENT WHISPER WORKER ────────────────────────────────────────────────
# Loads the faster-whisper model ONCE and keeps it warm, transcribing audio
# chunk files streamed to it over stdin. Spawning a fresh Python process per
# chunk (like the old /transcribe REST endpoint does) would re-load the model
# every few seconds — several seconds of dead latency per chunk. This process
# is started once by server.js and stays alive for the life of the server.
#
# Protocol (newline-delimited JSON, both directions):
#   in  -> {"id": "<request id>", "path": "/abs/path/to/chunk.wav"}
#   out -> {"id": "<request id>", "text": "...", "language": "en", "latency": 0.42}
#   out -> {"id": "<request id>", "error": "..."}
#
# The caller (streamCapture.js) owns deleting the chunk file after it gets a
# response — this worker only reads it.

import sys
import json
import time
from faster_whisper import WhisperModel

MODEL_SIZE = "base"  # good latency/accuracy tradeoff for live captioning on CPU

def log(msg):
    # stderr is for humans (server logs); stdout is the JSON protocol — never mix them
    print(msg, file=sys.stderr, flush=True)

log(f"[Worker] Loading faster-whisper ({MODEL_SIZE})...")
model = WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")
log("[Worker] Model loaded — ready for chunks")

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue

    req_id = None
    try:
        req = json.loads(line)
        req_id = req.get("id")
        path = req["path"]

        start = time.time()
        segments, info = model.transcribe(path, language=req.get("language") or None, vad_filter=True)
        text = " ".join(seg.text.strip() for seg in segments).strip()
        latency = round(time.time() - start, 2)

        print(json.dumps({
            "id": req_id,
            "text": text,
            "language": info.language,
            "latency": latency,
        }), flush=True)

    except Exception as e:
        print(json.dumps({"id": req_id, "error": str(e)}), flush=True)
