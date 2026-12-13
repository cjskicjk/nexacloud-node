// NexaCloud node: sing-box VLESS-WS behind the platform HTTPS domain.
// Node HTTP server on PORT serves / and /sub, proxies WS upgrades to sing-box.
// No secrets in code. UUID from env UUID, else generated and persisted in uuid.txt.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

const PORT = process.env.PORT || 3000;
const WS_PORT = 8001;
const WS_PATH = '/vless-ws';
const BIN = path.join(__dirname, '.bin');
fs.mkdirSync(BIN, { recursive: true });

const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const SB_VER = '1.12.1';
const SB_URL = `https://github.com/SagerNet/sing-box/releases/download/v${SB_VER}/sing-box-${SB_VER}-linux-${arch}.tar.gz`;

function log(...a) { console.log(new Date().toISOString(), ...a); }

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const get = (u, n) => {
      https.get(u, { headers: { 'User-Agent': 'node' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && n < 8) {
          res.resume();
          return get(res.headers.location, n + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' ' + u)); }
        const f = fs.createWriteStream(dest);
        res.pipe(f);
        f.on('finish', () => f.close(resolve));
        f.on('error', reject);
      }).on('error', reject);
    };
    get(url, 0);
  });
}

async function ensureSingBox() {
  const sb = path.join(BIN, 'sing-box');
  if (!fs.existsSync(sb)) {
    log('downloading sing-box', SB_URL);
    const tgz = path.join(BIN, 'sb.tar.gz');
    await download(SB_URL, tgz);
    execSync(`tar -xzf ${tgz} -C ${BIN} --strip-components=1`, { stdio: 'inherit' });
    fs.chmodSync(sb, 0o755);
    log('sing-box ready');
  }
  return sb;
}

function getUUID() {
  if (process.env.UUID && /^[0-9a-f-]{36}$/i.test(process.env.UUID)) return process.env.UUID;
  const f = path.join(__dirname, 'uuid.txt');
  if (fs.existsSync(f)) {
    const v = fs.readFileSync(f, 'utf8').trim();
    if (/^[0-9a-f-]{36}$/i.test(v)) return v;
  }
  const v = crypto.randomUUID();
  try { fs.writeFileSync(f, v); } catch (e) { log('uuid persist failed', e.message); }
  return v;
}

function startSingBox(sb, uuid) {
  const cfg = {
    log: { level: 'info', timestamp: true },
    inbounds: [{
      type: 'vless', tag: 'vless-ws', listen: '127.0.0.1', listen_port: WS_PORT,
      users: [{ uuid }],
      transport: { type: 'ws', path: WS_PATH },
    }],
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
  const cfgPath = path.join(BIN, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const run = () => {
    const p = spawn(sb, ['run', '-c', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => process.stdout.write('[sing-box] ' + d));
    p.stderr.on('data', (d) => process.stdout.write('[sing-box] ' + d));
    p.on('exit', (code) => { log('sing-box exited', code, 'restart in 3s'); setTimeout(run, 3000); });
  };
  run();
}

(async () => {
  const uuid = getUUID();
  const sb = await ensureSingBox();
  startSingBox(sb, uuid);

  const server = http.createServer((req, res) => {
    if (req.url === '/sub') {
      const domain = process.env.DOMAIN || req.headers.host;
      const link = `vless://${uuid}@${domain}:443?encryption=none&security=tls&sni=${domain}&fp=chrome&type=ws&host=${domain}&path=${encodeURIComponent(WS_PATH)}#NexaCloud`;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(Buffer.from(link).toString('base64'));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(WS_PORT, '127.0.0.1', () => {
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  server.listen(PORT, () => log('http server on port', PORT));
})().catch((e) => { log('fatal', e); process.exit(1); });
