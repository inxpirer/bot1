# Discord Camera Bot (Render-ready, no signal)

Joins a Discord voice channel with the **camera ON** for one or more accounts at the same time.

- **Camera only, no signal** - nothing is streamed: no image, no video, no ffmpeg, no media frames
- **Video/voice only** - no audio at all (no mp3, no audio frames)
- **Not muted, not deafened** - joins with `self_mute: false, self_deaf: false, self_video: true`
- **Never kicks you out of a VC** - if you (the same account) are already in a voice channel **in the configured guild** (`GUILD_ID`) on your own device, the bot does NOT join, move or disconnect you; it waits quietly and joins only after you leave that channel. Voice channels in other servers and DM calls are ignored
- **Render-ready** - Dockerfile (glibc for native WebRTC), HTTP health server on `0.0.0.0:$PORT`, `render.yaml`, graceful `SIGTERM`

## Folder contents

| File | Purpose |
|---|---|
| `stream.js` | The bot: logs in, joins voice, turns camera ON (no signal), keeps it ON and reconnects if needed |
| `run.js` | Supervisor: restarts `stream.js` if it crashes or freezes; opens the HTTP health port |
| `health-server.js` | Tiny HTTP server on `$PORT` (Render port check + uptime pings) |
| `Dockerfile`, `.dockerignore` | Render Docker image (`node:22-trixie-slim`) |
| `render.yaml` | Render Blueprint |
| `package.json`, `package-lock.json` | Dependencies (pinned) |
| `.env.example` | All supported environment variables |

## Deploy on Render

1. Push this folder to a GitHub/GitLab repo (`.env`, `tokens.txt`, `node_modules` are gitignored).
2. Render: **New +** > **Blueprint** > pick the repo (reads `render.yaml`), or **New +** > **Web Service** > Docker (`./Dockerfile`).
3. Set the environment variables in the Render dashboard:
   - `TOKENS` = `token1,token2,token3` (comma-separated) **or** `DISCORD_TOKEN` = one token
   - `GUILD_ID`, `CHANNEL_ID`
4. Health check path: `/`. Render injects `PORT`; the health server listens on it automatically.

## Run locally

```bash
npm install
# create .env from .env.example and fill in TOKENS, GUILD_ID, CHANNEL_ID
npm start
```

## Optional settings (environment variables)

- `STREAM_REFRESH_MINUTES=0` - leave and rejoin every N minutes (0 = off)
- `STREAM_START_DELAY_MS=4000` - delay between starting each account
- `STREAM_DIAG=1` - print diagnostics every 5 seconds
- `STREAM_DEBUG=1` - verbose library logs
- Per-account channel: `TOKENS=token|guildId|channelId,token2|guildId2|channelId2`

## Notes

- **Free Render instances sleep** after ~15 min without HTTP traffic. Ping `https://<your-service>.onrender.com/` every 5-10 min (UptimeRobot / cron-job.org) to keep it online.
- Never commit `.env` or `tokens.txt` - set secrets in Render's Environment tab.
- The watchdog re-sends camera ON if the flag gets turned off, and silently reconnects if the voice connection drops or the bot's own session gets moved.
- **If you are in a voice channel yourself** (on your phone/PC with the same account): the bot detects your voice session **in the configured guild** (`GUILD_ID`, or per-account `guildId` from `TOKENS=token|guildId|channelId`) and waits (`⏸️ You are in a voice channel...`) without joining or moving you. When you leave, it joins the target channel automatically. Voice channels in other servers / DM calls don't block it. It never sends a "leave voice" packet that could disconnect you - the bot's own broken session is closed silently instead.
