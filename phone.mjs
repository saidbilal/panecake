// Freehand chats on a phone. A second, much smaller server than the one in server.mjs:
// it serves one page and one socket, and all the socket can do is list the Freehand
// chats open in Panecake, show one of them and type into it.
//
// It listens on 127.0.0.1 like the main server. `tailscale serve` carries it to the
// user's own devices, inside Tailscale's encrypted private network, and nowhere else.
// It runs as a child process for as long as this is turned on, so nothing stays set up
// in Tailscale afterwards. Plain HTTP is on purpose: Tailscale already encrypts the
// traffic, and an HTTPS certificate would put the Mac's name in a public log.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { WebSocketServer } from 'ws';

const PHONE_PORT = 7262; // on the Tailscale side, fixed so the link keeps working after a restart
const MAC_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'; // the App Store version has its CLI only here
const MAX_CLIENTS = 8;
const RING_TAIL = 256 * 1024;
// The only files this server gives out.
const FILES = {
  '/': ['phone.html', 'text/html; charset=utf-8'],
  '/phone.js': ['phone.js', 'text/javascript; charset=utf-8'],
  '/phone.css': ['phone.css', 'text/css; charset=utf-8'],
  '/themes.js': ['themes.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.js': ['vendor/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['vendor/xterm.css', 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': ['vendor/addon-fit.js', 'text/javascript; charset=utf-8'],
  '/vendor/addon-unicode11.js': ['vendor/addon-unicode11.js', 'text/javascript; charset=utf-8'],
};
// Runs a command that must not outlive Panecake: it is stopped when our end of its input
// closes, which also happens when Panecake crashes or is killed. `kill 0` stops the whole
// process group (it needs `detached`): on a Mac, `tailscale` is a launcher script, and
// stopping only that left the real program sharing.
const TIED = 'exec 3<&0; "$@" </dev/null & c=$!; { cat <&3; kill 0; } >/dev/null 2>&1 & wait $c; kill 0';

export const isPhoneKind = (t) => t.kind === 'freehand';

// Notes the terminal modes a chat has set (full screen, mouse, paste marks), so a phone
// that joins later can be put in the same ones without replaying all its output.
export function trackModes(t, d) {
  t.modes ||= new Map();
  const s = (t.modeRest || '') + d;
  for (const m of s.matchAll(/\x1b\[\?([\d;]+)([hl])/g)) for (const n of m[1].split(';')) t.modes.set(n, m[2]);
  t.modeRest = /\x1b(\[(\?[\d;]*)?)?$/.exec(s)?.[0].slice(-64) || ''; // a sequence cut by the chunk's end
}

// `chats` lists what a phone may see, `term` finds one of those by id, `theme` is the app's
// palette, and `onHold` tells the page that a phone took or gave back a chat.
export function createPhone({ dir, root, env, findBin, chats, term, theme, onHold }) {
  const secretFile = path.join(dir, 'phone.json');
  const clients = new Set();
  let on = false;
  let state = 'off'; // off, starting, missing, signed-out, error, on
  let detail = '';
  let host = null; // the Mac's name on the Tailscale network, with the port
  let token = null;
  let child = null;
  let tried = 0;
  let attempt = null;

  // ---------- the link's secret ----------
  // Unlike the main server's token it survives a restart, or the phone would need a new
  // link each time. It opens only this server, and "New link" replaces it.
  function loadToken(renew) {
    if (!renew) {
      try { token = JSON.parse(fs.readFileSync(secretFile, 'utf8')).token; } catch {}
      if (/^[0-9a-f]{48}$/.test(token || '')) return;
    }
    token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(secretFile + '.tmp', JSON.stringify({ token }), { mode: 0o600 });
    fs.renameSync(secretFile + '.tmp', secretFile);
  }
  const tokenOk = (given) => {
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(token || '');
    return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  // ---------- page and socket ----------
  // Host stops other sites from reaching this through a name of their own. Tailscale marks
  // requests that came from the public internet (Funnel); this is never offered there.
  const allowed = (req) => !!host && req.headers.host === host && !req.headers['tailscale-funnel-request'];
  const server = http.createServer(async (req, res) => {
    if (!allowed(req)) { res.writeHead(403); return res.end(); }
    const { pathname } = new URL(req.url, 'http://phone');
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    // Tells the page whether a refused connection means an old link.
    if (pathname === '/link') { res.writeHead(tokenOk(req.headers['x-panecake-token']) ? 204 : 403); return res.end(); }
    if (!Object.hasOwn(FILES, pathname)) { res.writeHead(404); return res.end(); }
    const [file, type] = FILES[pathname];
    try {
      const data = await fsp.readFile(path.join(root, 'public', file));
      res.writeHead(200, {
        'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self' ws://${host}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      res.end(data);
    } catch { res.writeHead(404); res.end(); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://phone');
    if (!allowed(req) || req.headers.origin !== `http://${host}` || url.pathname !== '/ws' || !tokenOk(url.searchParams.get('token')) || clients.size >= MAX_CLIENTS) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.alive = true;
      ws.held = null;
      ws.sent = '';
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => {});
      ws.on('close', () => { clients.delete(ws); letGo(ws); });
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        if (m?.t === 'watch') watch(ws, m);
        else if (m?.t === 'leave') letGo(ws);
        else if (m?.t === 'resize' && ws.held) setSize(ws.held, m);
        else if (m?.t === 'input' && ws.held && typeof m.d === 'string') ws.held.proc.write(m.d);
      });
      sendChats(ws);
    });
  });
  const tell = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

  // A phone whose screen went off stops answering without closing the connection. The chat
  // it held goes back to the Mac's size once that is noticed.
  setInterval(() => {
    for (const ws of clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 10000).unref();

  function sendChats(ws) {
    const s = JSON.stringify({ t: 'chats', theme: theme(), chats: chats() });
    if (s === ws.sent || ws.readyState !== 1) return;
    ws.sent = s;
    ws.send(s);
  }

  // ---------- who a chat is drawn for ----------
  // A terminal program draws for one size at a time, so a chat has one viewer it is sized
  // for: the phone holding it (t.holder), or else the Mac. Everyone else still sees it.
  const size = (m) => {
    const cols = Math.floor(Number(m.cols));
    const rows = Math.floor(Number(m.rows));
    return cols >= 20 && cols <= 400 && rows >= 4 && rows <= 200 ? { cols, rows } : null;
  };
  const resize = (t, cols, rows) => { try { t.proc.resize(cols, rows); } catch {} };

  function watch(ws, m) {
    const t = term(m.id);
    const want = size(m);
    if (!t || !want) return tell(ws, { t: 'gone', id: m.id });
    if (ws.held && ws.held !== t) letGo(ws);
    if (t.holder && t.holder !== ws) { t.holder.held = null; tell(t.holder, { t: 'taken', id: t.termId }); }
    t.holder = ws;
    t.phoneSize = want;
    ws.held = t;
    // On the full screen the resize below makes the chat draw everything again, so the phone
    // only needs its modes. Before that (the question about trusting a folder) it needs the output.
    const full = t.modes?.get('1049') === 'h';
    const modes = [...(t.modes || [])].filter(([n]) => n !== '1049' && n !== '2026').map(([n, v]) => `\x1b[?${n}${v}`).join('');
    tell(ws, { t: 'screen', id: t.termId, d: full ? '\x1b[?1049h' + modes : t.chunks.join('').slice(-RING_TAIL) });
    onHold(); // before the resize, so the page on the Mac is at the new size when the redraw arrives
    resize(t, want.cols, want.rows - 1); // a program is told only about a size that changed
    resize(t, want.cols, want.rows);
  }

  function setSize(t, m) {
    const want = size(m);
    if (!want || (want.cols === t.phoneSize.cols && want.rows === t.phoneSize.rows)) return;
    t.phoneSize = want;
    onHold();
    resize(t, want.cols, want.rows);
  }

  // The page on the Mac fits the chat to its pane again when it hears of this.
  function letGo(ws) {
    const t = ws.held;
    ws.held = null;
    if (t?.holder !== ws) return;
    t.holder = null;
    t.phoneSize = null;
    onHold();
  }

  function takeBack(t) {
    const ws = t.holder;
    if (!ws) return;
    letGo(ws);
    tell(ws, { t: 'taken', id: t.termId });
  }

  function dropAll() {
    for (const ws of clients) { letGo(ws); ws.close(4001); }
  }

  // ---------- Tailscale ----------
  const bin = () => findBin('tailscale') || (fs.existsSync(MAC_APP) ? MAC_APP : null);
  const cliEnv = { ...env, TAILSCALE_BE_CLI: '1' }; // the app's own binary opens a window without it
  const status = (cli) => new Promise((resolve) => {
    execFile(cli, ['status', '--json', '--peers=false'], { env: cliEnv, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (_err, out) => {
      try { resolve(JSON.parse(out)); } catch { resolve(null); }
    });
  });

  // Tries to get from "turned on" to "reachable". Safe to call again at any time.
  function connect() {
    if (!on || child || attempt) return attempt;
    tried = Date.now();
    attempt = (async () => {
      const cli = bin();
      if (!cli) { state = 'missing'; return; }
      const st = await status(cli);
      const name = String(st?.Self?.DNSName || '').replace(/\.$/, '').toLowerCase();
      if (!on) return;
      if (st?.BackendState !== 'Running') { state = 'signed-out'; return; }
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) { state = 'error'; detail = 'Tailscale gave this Mac no name. Turn on MagicDNS in the Tailscale admin console.'; return; }
      if (!server.listening) await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      if (!on) return; // turned off meanwhile
      host = `${name}:${PHONE_PORT}`;
      await serve(cli);
    })().catch((e) => { state = 'error'; detail = e.message; }).finally(() => { attempt = null; });
    return attempt;
  }

  function serve(cli) {
    return new Promise((resolve) => {
      if (state !== 'error') state = 'starting';
      const p = spawn('/bin/sh', ['-c', TIED, 'sh', cli, 'serve', `--http=${PHONE_PORT}`, `http://127.0.0.1:${server.address().port}`], { env: cliEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      child = p;
      let said = '';
      const up = () => { if (child === p) { state = 'on'; detail = ''; } resolve(); };
      // It prints the address once it is reachable, then keeps running.
      p.stdout.on('data', (d) => { said = (said + d).slice(-2000); if (said.includes('://')) up(); });
      p.stderr.on('data', (d) => { said = (said + d).slice(-2000); });
      p.stdin.on('error', () => {});
      setTimeout(resolve, 6000).unref(); // nothing said yet: the setup window shows that it is still connecting
      p.on('error', (e) => { said = e.message; });
      p.on('close', () => { // after its last words were read
        if (child !== p) return resolve();
        child = null;
        dropAll();
        host = null;
        state = 'error';
        detail = said.trim().split('\n').filter(Boolean).slice(0, 3).join(' ').slice(0, 300) || 'Tailscale stopped sharing.';
        resolve();
      });
    });
  }

  setInterval(() => { if (on && !child) connect(); }, 15000).unref();

  return {
    start() { if (!on) { on = true; state = 'starting'; loadToken(); } return connect(); },
    stop() {
      on = false;
      state = 'off';
      detail = '';
      host = null;
      dropAll();
      const p = child;
      child = null;
      p?.stdin.end(); // see TIED
    },
    // The old link stops working and every connected phone is dropped.
    renew() { loadToken(true); dropAll(); },
    // While the setup window is open it asks every two seconds, so signing in to Tailscale shows up at once.
    async info() {
      if (on && !child && Date.now() - tried > 1500) await connect();
      return { on, state, detail, url: state === 'on' ? `http://${host}/#${token}` : null, phones: clients.size };
    },
    tick() { for (const ws of clients) sendChats(ws); },
    output(t, d) { trackModes(t, d); if (t.holder) tell(t.holder, { t: 'out', id: t.termId, d }); },
    ended(t) {
      const ws = t.holder;
      t.holder = null;
      if (ws) { ws.held = null; tell(ws, { t: 'gone', id: t.termId }); }
      this.tick();
    },
    takeBack,
  };
}
