// stream.js - joins a Discord voice channel with the CAMERA ON (no image/video sent = "no signal").
// No audio, not muted, not deafened. Works with ONE OR MORE accounts at the same time.
// Run with:  npm start
require('dotenv').config();

// STREAM_DEBUG=1 in .env prints the library's internal debug logs
if (process.env.STREAM_DEBUG === '1') {
  process.env.DEBUG_LEVEL = 'DEBUG';
  process.env.DEBUG = '*';
} else {
  process.env.DEBUG_LEVEL = 'ERROR'; // hide the library's INFO logs
}
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Client } = require('@lng2004/discord.js-selfbot-v13');

// When run directly (not through run.js), open the HTTP port ourselves so
// Render Web Service deploys (node stream.js) still pass the port check.
if (process.env.STREAM_SUPERVISED !== '1') {
  require('./health-server').startHealthServer();
}

const { GUILD_ID, CHANNEL_ID } = process.env;

// ---------- settings (all optional, set in .env) ----------
// Reconnect cleanly every N minutes (0 = off)
const REFRESH_MINUTES = process.env.STREAM_REFRESH_MINUTES === undefined ? 0 : Number(process.env.STREAM_REFRESH_MINUTES);
// Delay between starting each account (avoids rate limits)
const START_DELAY_MS = Number(process.env.STREAM_START_DELAY_MS || 4000);

// ---------- accounts ----------
// Sources (all are combined, duplicates removed):
//   TOKENS=token1,token2,token3      (.env)
//   DISCORD_TOKEN=token              (.env)
//   tokens.txt                       (one per line, lines starting with # are ignored)
// Every entry can optionally use its own server/channel:  token|guildId|channelId
function loadAccounts() {
  const raws = [];
  if (process.env.TOKENS) raws.push(...process.env.TOKENS.split(/[,\n]/));
  if (process.env.DISCORD_TOKEN) raws.push(process.env.DISCORD_TOKEN);
  const file = path.join(__dirname, 'tokens.txt');
  if (fs.existsSync(file)) raws.push(...fs.readFileSync(file, 'utf8').split(/\r?\n/));

  const seen = new Set();
  const accounts = [];
  for (const raw of raws) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [token, g, c] = line.split('|').map(s => s.trim());
    if (!token || seen.has(token)) continue;
    seen.add(token);
    accounts.push({ token, guildId: g || GUILD_ID, channelId: c || CHANNEL_ID });
  }
  return accounts;
}

const accounts = loadAccounts().filter(a => a.guildId && a.channelId);
if (accounts.length === 0) {
  console.error('❌ No usable account. Set TOKENS (or DISCORD_TOKEN / tokens.txt) and GUILD_ID + CHANNEL_ID in .env');
  process.exit(1);
}

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, msg) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms)),
]);

// silent debug log (stream-debug.log)
const DBG_FILE = path.join(__dirname, 'stream-debug.log');
try { if (fs.existsSync(DBG_FILE) && fs.statSync(DBG_FILE).size > 5 * 1024 * 1024) fs.writeFileSync(DBG_FILE, ''); } catch (e) { /* ignore */ }
function dbgFile(line) {
  try { fs.appendFileSync(DBG_FILE, `${new Date().toISOString()} ${line}\n`); } catch (e) { /* ignore */ }
}
dbgFile(`=== process started (${accounts.length} account(s), camera only) ===`);

// errors that mean the voice connection itself is broken (need leave + rejoin)
function rejoinErr(msg) { return Object.assign(new Error(msg), { rejoin: true }); }

const contexts = []; // one per account, used for shutdown

// ---------- one account ----------
async function runAccount(acc, index, lib) {
  const { Streamer } = lib;
  const tag = `[#${index + 1}]`;
  const log = (...a) => console.log(tag, ...a);
  const warn = (...a) => console.warn(tag, ...a);
  const error = (...a) => console.error(tag, ...a);
  const dbg = line => dbgFile(`${tag} ${line}`);

  const ctx = { stopped: false, onFail: null, lastSelfVideo: null, lastSelfMute: null, lastSelfDeaf: null, client: null, streamer: null };
  contexts.push(ctx);

  const client = new Client();
  const streamer = new Streamer(client);
  ctx.client = client;
  ctx.streamer = streamer;

  // Camera ON, NOT muted, NOT deafened.
  // The library's own signalVideo() sends self_deaf: true, so override it.
  // It is called by joinVoice() and by us whenever the camera flag needs a refresh.
  streamer.signalVideo = function () {
    if (!this.voiceConnection) return;
    const { guildId, channelId } = this.voiceConnection;
    this.sendOpcode(4 /* VOICE_STATE_UPDATE */, {
      guild_id: guildId,
      channel_id: channelId,
      self_mute: false,
      self_deaf: false,
      self_video: true,
    });
  };

  ctx.stop = () => {
    ctx.stopped = true;
    try { streamer.leaveVoice(); } catch (e) { /* ignore */ }
    try { client.destroy(); } catch (e) { /* ignore */ }
  };

  client.on('raw', packet => {
    if (!packet || typeof packet.t !== 'string') return;
    if (/^(VOICE_|STREAM_)/.test(packet.t)) {
      if (packet.t === 'VOICE_STATE_UPDATE' && packet.d) {
        // only our own voice state is interesting (other users create a lot of noise)
        if (client.user && packet.d.user_id === client.user.id) {
          ctx.lastSelfVideo = packet.d.self_video;
          ctx.lastSelfMute = packet.d.self_mute;
          ctx.lastSelfDeaf = packet.d.self_deaf;
          dbg(`OWN VOICE_STATE_UPDATE channel=${packet.d.channel_id} self_video=${packet.d.self_video} self_mute=${packet.d.self_mute} self_deaf=${packet.d.self_deaf} suppress=${packet.d.suppress}`);
        }
      } else {
        dbg(`gateway ${packet.t}`);
      }
    }
    if (!ctx.onFail) return;
    if (packet.t === 'VOICE_STATE_UPDATE' && packet.d && client.user && packet.d.user_id === client.user.id
      && packet.d.channel_id !== acc.channelId) {
      // we were disconnected / moved out of the voice channel
      error('⚠️ Disconnected or moved from the voice channel');
      ctx.onFail(rejoinErr('Disconnected/moved from voice channel'));
    }
  });

  client.on('error', err => error('❌ Client error:', err.message));
  // main gateway dropped / session invalidated: Discord removes us from voice, so rebuild everything
  for (const ev of ['shardDisconnect', 'shardReconnecting', 'invalidated']) {
    client.on(ev, () => {
      error(`⚠️ Gateway event: ${ev}`);
      if (ctx.onFail) ctx.onFail(rejoinErr(`Gateway ${ev}`));
    });
  }

  const ready = new Promise(resolve => client.once('ready', resolve));
  try {
    await client.login(acc.token);
    await ready;
  } catch (err) {
    error('❌ Login failed (bad token?):', err && err.message);
    return;
  }
  log(`✅ Logged in as ${client.user.tag}`);

  let needRejoin = true; // true = (re)join the voice channel; false = only re-send camera ON, stay in the channel
  while (!ctx.stopped) {
    let diag = null;
    try {
      ctx.lastSelfVideo = null;
      ctx.lastSelfMute = null;
      ctx.lastSelfDeaf = null;

      if (needRejoin || !streamer.voiceConnection) {
        dbg('joining voice channel');
        log('📢 Joining voice channel (camera ON, not muted, not deafened)...');
        await withTimeout(streamer.joinVoice(acc.guildId, acc.channelId), 30000, 'Voice join timed out');
        needRejoin = false;
        log('✅ In voice channel - 📷 camera ON (no signal)');
      } else {
        log('🔄 Re-sending camera ON...');
      }
      streamer.signalVideo(true);

      // Watchdog promise: rejects when the connection breaks / camera gets turned off
      let failRun;
      const watchdog = new Promise((_, rej) => { failRun = rej; });
      watchdog.catch(() => {});
      ctx.onFail = failRun;

      let ticks = 0;
      let seenHealthy = false;
      let badTicks = 0;
      let badStateTicks = 0;
      let lastTick = Date.now();
      diag = setInterval(() => {
        ticks++;
        if (process.send) { try { process.send('hb'); } catch (e) { /* ignore */ } } // heartbeat for run.js (silent)
        // event-loop lag: if the program itself freezes, this shows it
        const nowMs = Date.now();
        const lag = nowMs - lastTick - 5000;
        lastTick = nowMs;
        if (lag > 1500) warn(`🐢 Program was frozen for ~${Math.round(lag / 1000)}s (event loop blocked)`);

        // connection health: voice websocket OPEN (1) and WebRTC connected
        const vc = streamer.voiceConnection;
        const wsState = vc && vc.ws ? vc.ws.readyState : null;
        const rtcReady = Boolean(vc && vc.webRtcConn && vc.webRtcConn.ready);
        const connOk = rtcReady && wsState === 1;
        if (connOk) { seenHealthy = true; badTicks = 0; } else { badTicks++; }
        if (!seenHealthy && badTicks * 5 >= 60) {
          failRun(rejoinErr('Voice connection not ready after 60s - rejoining'));
        }
        if (seenHealthy && !connOk) warn(`⚠️ Connection problem (${badTicks * 5}s): ws=${JSON.stringify(wsState)} rtcReady=${rtcReady}`);
        if (seenHealthy && badTicks * 5 >= 10) {
          failRun(rejoinErr('Connection to Discord lost - rejoining'));
        }

        // camera must stay ON and we must stay unmuted / undeafened
        const stateOk = ctx.lastSelfVideo === true && ctx.lastSelfMute === false && ctx.lastSelfDeaf === false;
        if (stateOk) {
          badStateTicks = 0;
        } else if (ticks > 2) {
          badStateTicks++;
          warn(`⚠️ State not as expected (camera=${ctx.lastSelfVideo} mute=${ctx.lastSelfMute} deaf=${ctx.lastSelfDeaf}) - re-sending camera ON`);
          streamer.signalVideo(true);
          if (badStateTicks >= 4) failRun(rejoinErr('Camera/mute state wrong - rejoining'));
        }

        let pcState = null;
        let iceState = null;
        try {
          const pc = vc && vc.webRtcConn && vc.webRtcConn.webRtcConn;
          if (pc) { pcState = pc.state(); iceState = pc.iceState(); }
        } catch (e) { /* ignore */ }
        dbg(`t=${ticks * 5}s ws=${JSON.stringify(wsState)} rtcReady=${rtcReady} pc=${pcState} ice=${iceState} selfVideo=${ctx.lastSelfVideo} selfMute=${ctx.lastSelfMute} selfDeaf=${ctx.lastSelfDeaf} gw=${client.ws && client.ws.status} ping=${client.ws && client.ws.ping} lag=${lag}`);

        // STREAM_DIAG=1 in .env prints this every 5 seconds
        if (process.env.STREAM_DIAG === '1') {
          console.log(tag, '[diag]', JSON.stringify({
            t: ticks * 5 + 's',
            ws: wsState,
            rtcReady,
            camera: ctx.lastSelfVideo,
            muted: ctx.lastSelfMute,
            deafened: ctx.lastSelfDeaf,
          }));
        }

        // optional scheduled restart
        if (REFRESH_MINUTES > 0 && ticks * 5 >= REFRESH_MINUTES * 60) {
          log('🔄 Scheduled refresh');
          failRun(new Error('Scheduled refresh'));
        }
      }, 5000);

      await watchdog;
    } catch (err) {
      error('❌ Error:', err && (err.message || err));
      if (err && err.rejoin) needRejoin = true;
    }

    ctx.onFail = null;
    if (diag) clearInterval(diag);
    if (needRejoin) {
      // only leave the channel when the voice connection itself is broken
      try { streamer.leaveVoice(); } catch (e) { /* ignore */ }
    }

    if (!ctx.stopped) {
      log('🔁 Restarting in 2 seconds...');
      await sleep(2000);
    }
  }
}

// ---------- main ----------
async function main() {
  try { os.setPriority(process.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch (e) { /* ignore */ }

  const { Streamer } = await import('@dank074/discord-video-stream');
  const lib = { Streamer };

  console.log(`👥 Accounts: ${accounts.length}`);
  console.log('📷 Mode: camera ON, no signal (nothing streamed), no audio, not muted, not deafened');

  // start the accounts one after another (spread out), each one runs on its own
  accounts.forEach((acc, i) => {
    setTimeout(() => {
      runAccount(acc, i, lib).catch(err => {
        console.error(`[#${i + 1}] ❌ Fatal:`, err && (err.stack || err.message || err));
      });
    }, i * START_DELAY_MS);
  });
}

main().catch(err => {
  console.error('❌ Fatal:', err && (err.stack || err.message || err));
  process.exit(1);
});

// Keep the process alive on stray WebSocket errors; each account's own watchdog detects a broken connection
function handleCrash(kind, err) {
  const msg = err && (err.message || err.type || (err.error && err.error.message) || String(err));
  console.error(`⚠️ ${kind}:`, msg);
  dbgFile(`${kind}: ${msg}`);
}
process.on('uncaughtException', err => handleCrash('uncaughtException', err));
process.on('unhandledRejection', err => handleCrash('unhandledRejection', err));

function shutdown(signal) {
  console.log(`\n🛑 Shutting down (${signal})...`);
  for (const ctx of contexts) ctx.stop();
  setTimeout(() => process.exit(0), 800);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
