# Render (Docker) image for the Discord stream bot.
# Debian trixie (glibc >= 2.38) is required by the native WebRTC addon
# (@lng2004/node-datachannel); Render's default Node image is too old for it.
FROM node:22-trixie-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY . .

# Render sets PORT automatically; the health server listens on it (0.0.0.0).
EXPOSE 3000

CMD ["node", "run.js"]
