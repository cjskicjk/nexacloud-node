// NexaCloud node: sing-box VLESS-WS + cloudflared quick tunnel.
// (Platform edge does not forward WebSocket upgrades to the container,
//  so the node is exposed through a Cloudflare quick tunnel instead.)
// Node HTTP server on PORT serves / and /sub. No secrets in code.
// UUID from env UUID, else generated and persisted in uuid.txt.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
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
const CF_URL = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;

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

async function ensureBinaries() {
  const sb = path.join(BIN, 'sing-box');
  if (!fs.existsSync(sb)) {
    log('downloading sing-box', SB_URL);
    const tgz = path.join(BIN, 'sb.tar.gz');
    await download(SB_URL, tgz);
    execSync(`tar --no-same-owner -xzf ${tgz} -C ${BIN} --strip-components=1`, { stdio: 'inherit' });
    fs.chmodSync(sb, 0o755);
    log('sing-box ready');
  }
  const ca = path.join(BIN, 'cacert.pem');
  if (!fs.existsSync(ca)) {
    log('downloading CA bundle');
    await download('https://curl.se/ca/cacert.pem', ca);
    log('CA bundle ready');
  }
  const cf = path.join(BIN, 'cloudflared');
  if (!fs.existsSync(cf)) {
    log('downloading cloudflared', CF_URL);
    await download(CF_URL, cf);
    fs.chmodSync(cf, 0o755);
    log('cloudflared ready');
  }
  return { sb, cf, ca };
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

let subB64 = '';
function writeSub(domain, uuid) {
  const link = `vless://${uuid}@${domain}:443?encryption=none&security=tls&sni=${domain}&fp=chrome&type=ws&host=${domain}&path=${encodeURIComponent(WS_PATH)}#NexaCloud`;
  subB64 = Buffer.from(link).toString('base64');
  log('sub ready, tunnel domain:', domain);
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

function startTunnel(cf, uuid, ca) {
  const run = () => {
    const p = spawn(cf, ['tunnel', '--url', `http://127.0.0.1:${WS_PORT}`, '--no-autoupdate'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SSL_CERT_FILE: ca } });
    let domain = '';
    const onData = (d) => {
      const s = d.toString();
      process.stdout.write('[cloudflared] ' + s);
      const m = s.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i);
      if (m && m[1] === 'api.trycloudflare.com') return;
      if (m && m[1] !== domain) { domain = m[1]; writeSub(domain, uuid); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', (code) => { log('cloudflared exited', code, 'restart in 5s'); setTimeout(run, 5000); });
  };
  run();
}

(async () => {
  const uuid = getUUID();
  const { sb, cf, ca } = await ensureBinaries();
  startSingBox(sb, uuid);
  startTunnel(cf, uuid, ca);
  http.createServer((req, res) => {
    if (req.url === '/sub') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(subB64 || 'tunnel not ready yet, retry in a minute');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    }
  }).listen(PORT, () => log('http server on port', PORT));
})().catch((e) => { log('fatal', e); process.exit(1); });
