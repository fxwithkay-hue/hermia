# Hermia — Node server + persistent Whisper worker + yt-dlp/ffmpeg pipeline.
# Built as one image so the streaming feature works identically wherever this
# lands (VPS, Render paid plan, Fly.io, etc.) — no per-host setup drift.

FROM node:20-slim

# ffmpeg — segments captured audio into chunks for transcription
# python3/pip — runs stream_worker.py (faster-whisper) and yt-dlp
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Python deps first (heaviest layer — changes least often, caches best)
COPY requirements.txt ./
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt \
    && pip3 install --no-cache-dir --break-system-packages -U yt-dlp

# Node deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App code
COPY . .

ENV PYTHON_BIN=python3
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
