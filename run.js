// run.js - supervisor for stream.js
// Restarts stream.js if it crashes OR freezes (no output for SILENCE_MS).
// Also serves a small HTTP health endpoint on $PORT so it can run as a
// Render Web Service (Render requires an open HTTP port + health check).
const { spawn, execSync } = require('child_process');
const path = require('path');
const { startHealthServer } = require('./health-server');

const SILENCE_MS = 60000;      // stream.js sends a silent heartbeat every 5s once streaming
const RESTART_DELAY_MS = 3000;
const MAX_QUICK_FAILS = 5;     // stop if it keeps dying right at startup (bad config)
const SHUTDOWN_GRACE_MS = 5000;

let child = null;
let timer = null;
let last = Date.now();
let startedAt = 0;
let quickFails = 0;
let stopping = false;

function killTree(c, signal = 'SIGKILL') {
  if (!c || !c.pid) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${c.pid} /T /F`, { stdio: 'ignore' });
    else c.kill(signal);
  } catch (e) { /* already dead */ }
}

function start() {
  last = Date.now();
  startedAt = Date.now();
  child = spawn(process.execPath, [path.join(__dirname, 'stream.js')], {
    stdio: ['inherit', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, STREAM_SUPERVISED: '1' },
  });

  child.on('message', () => { last = Date.now(); });

  child.stdout.on('data', d => { last = Date.now(); process.stdout.write(d); });
  child.stderr.on('data', d => { last = Date.now(); process.stderr.write(d); });

  child.on('exit', code => {
    clearInterval(timer);
    if (stopping) return process.exit(0);
    quickFails = Date.now() - startedAt < 15000 ? quickFails + 1 : 0;
    if (quickFails >= MAX_QUICK_FAILS) {
      console.error('❌ stream.js keeps failing at startup - check your .env / files. Stopping.');
      return process.exit(1);
    }
    console.log(`🔁 stream.js exited (code ${code}). Restarting in ${RESTART_DELAY_MS / 1000}s...`);
    setTimeout(start, RESTART_DELAY_MS);
  });

  timer = setInterval(() => {
    if (Date.now() - last > SILENCE_MS) {
      console.error(`🐢 stream.js frozen (no output for ${SILENCE_MS / 1000}s) - killing and restarting`);
      last = Date.now();
      killTree(child);
    }
  }, 5000);
}

// Render sends SIGTERM on deploy / shutdown; Ctrl+C sends SIGINT.
// Give stream.js a chance to leave the voice channel cleanly first.
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  const c = child;
  if (!c || !c.pid || c.exitCode !== null) return process.exit(0);

  if (process.platform === 'win32') {
    killTree(c);
    setTimeout(() => process.exit(0), 500);
    return;
  }

  c.once('exit', () => process.exit(0));
  try { c.kill('SIGTERM'); } catch (e) { /* ignore */ }
  setTimeout(() => {
    killTree(c);
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Open the HTTP port immediately (before stream.js finishes starting) so Render's
// port scan / health check passes.
startHealthServer();

start();
