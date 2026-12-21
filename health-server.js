// health-server.js - tiny HTTP server so Render (Web Service) sees an open port
// and uptime pingers (UptimeRobot, cron-job.org, ...) can keep the free instance awake.
const http = require('http');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
let server = null;

function startHealthServer() {
  if (server) return server;

  server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('Discord bot is running');
  });

  server.on('error', err => {
    console.error(`⚠️ Health server error: ${err.message}`);
  });

  server.listen(PORT, HOST, () => {
    console.log(`✅ Health server listening on http://${HOST}:${PORT}`);
  });

  return server;
}

module.exports = { startHealthServer, PORT };
