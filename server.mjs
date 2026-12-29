// Panecake server: indexes Claude Code's transcripts for the sidebar and runs
// the real `claude` binary in pseudo-terminals. Codex and Freehand chats are listed
// and run the same way when those CLIs are installed. phone.mjs offers the Freehand
// ones to the user's phone when that is turned on. It never writes inside
// ~/.claude, ~/.codex or ~/.freehand; renames and hides live in Panecake's own state file.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFile } from 'node:child_process';
import pty from 'node-pty';
import { WebSocketServer } from 'ws';
import { readNotes } from './scripts/notes.mjs';
import { createPhone, isPhoneKind } from './phone.mjs';

const HOME = os.homedir();
const ROOT = import.meta.dirname;
const PROJECTS = path.join(HOME, '.claude/projects');
const REGISTRY = path.join(HOME, '.claude/sessions');
const DESKTOP_META = path.join(HOME, 'Library/Application Support/Claude/claude-code-sessions');
const APP_DIR = process.env.PANECAKE_DATA_DIR || path.join(HOME, 'Library/Application Support/Panecake');
const STATE_FILE = path.join(APP_DIR, 'state.json');
const CACHE_FILE = path.join(APP_DIR, 'index-cache.json');
const TOKEN = crypto.randomBytes(24).toString('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FREEHAND_ID = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-[0-9a-f]{6}$/; // the local time it began, then a random part
const isChatId = (s) => typeof s === 'string' && (UUID.test(s) || FREEHAND_ID.test(s));
const RING_BYTES = 2 * 1024 * 1024;

// Before the rename, settings lived under "Claude Deck". Carry them over once.
const OLD_APP_DIR = path.join(HOME, 'Library/Application Support/Claude Deck');
if (!process.env.PANECAKE_DATA_DIR && !fs.existsSync(APP_DIR) && fs.existsSync(OLD_APP_DIR)) {
  try { fs.cpSync(OLD_APP_DIR, APP_DIR, { recursive: true }); } catch {}
}
fs.mkdirSync(APP_DIR, { recursive: true });

// ---------- environment ----------
// Launched from Finder, an app gets a bare environment. Borrow the user's real
// shell environment so `claude` and its Bash tool behave as in a terminal.
function loginEnv() {
  const marker = '__PANECAKE_ENV__';
  const r = spawnSync('/bin/zsh', ['-ilc', `printf ${marker}; /usr/bin/env -0`], {
    encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024,
  });
  const env = { ...process.env };
  const at = (r.stdout || '').indexOf(marker);
  if (at >= 0) {
    for (const kv of r.stdout.slice(at + marker.length).split('\0')) {
      const i = kv.indexOf('=');
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
  }
  // Variables a parent Claude Code session would leak into its children.
  for (const k of ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT', 'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'PANECAKE_PARENT']) delete env[k];
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Panecake';
  if (!env.LANG) env.LANG = 'en_US.UTF-8';
  return env;
}
const ENV = loginEnv();

function findBin(name) {
  const local = path.join(HOME, '.local/bin', name);
  if (fs.existsSync(local)) return local;
  for (const dir of (ENV.PATH || '').split(':')) {
    const p = path.join(dir, name);
    if (dir && fs.existsSync(p)) return p;
  }
  return null;
}
const CLAUDE = findBin('claude') || 'claude';

// ---------- harnesses ----------
// The sidebar has one list per harness. Codex and Freehand are offered when their
// CLI is installed; their chats run in a PTY exactly as Claude Code's do.
const CODEX_HOME = ENV.CODEX_HOME || path.join(HOME, '.codex');
const CODEX_SESSIONS = path.join(CODEX_HOME, 'sessions'); // YYYY/MM/DD/rollout-<time>-<id>.jsonl
const CODEX_NAMES = 'session_index.jsonl'; // in CODEX_HOME: the name Codex gave each chat
const FREEHAND_SESSIONS = path.join(ENV.FREEHAND_HOME || path.join(HOME, '.freehand'), 'sessions'); // one folder per chat
const HARNESSES = {
  claude: { name: 'Claude', bin: CLAUDE, resume: (id) => ['--resume', id] },
  codex: { name: 'Codex', bin: findBin('codex'), resume: (id, fork) => [fork ? 'fork' : 'resume', id] },
  freehand: { name: 'Freehand', bin: findBin('freehand'), resume: (id, fork) => ['--resume', id, ...(fork ? ['--fork'] : [])] },
};
const harnessList = () => Object.entries(HARNESSES).filter(([, h]) => h.bin).map(([id, h]) => ({ id, name: h.name }));
const harnessOf = (row) => row?.harness || 'claude';

// ---------- persisted state ----------
const DEFAULT_STATE = { titles: {}, hidden: {}, hiddenProjects: {}, prefs: {}, liveChats: [], pinned: [], pinnedProjects: [] };
const FRESH_INSTALL = !fs.existsSync(STATE_FILE);
let state = DEFAULT_STATE;
try { state = { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
let saveTimer;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(STATE_FILE + '.tmp', JSON.stringify(state, null, 1), (e) => {
      if (!e) fs.rename(STATE_FILE + '.tmp', STATE_FILE, () => {});
    });
  }, 300);
}
// 0.4.0 made date created the default sort. Earlier versions saved the old default
// with every settings change, so a chosen sort cannot be told from an untouched one:
// everyone moves to date created once, and can switch back from the sort button.
if (!state.sortCreatedDefault) {
  state.sortCreatedDefault = 1;
  if (state.prefs?.sortBy) state.prefs.sortBy = 'created';
  if (!FRESH_INSTALL) saveState();
}

// ---------- update check ----------
// Asks GitHub for the newest release so the sidebar can say an update exists.
// The request carries only a generic User-Agent; nothing about the user or their
// chats is sent. The reply is untrusted: only a plain version number is kept, and
// the release link is built here rather than taken from the reply.
const UPDATE_REPO = 'saidbilal/panecake';
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();
const IS_GIT = fs.existsSync(path.join(ROOT, '.git'));
const UPDATE_CMD = 'git pull --ff-only && npm run build && echo && echo "Updated. Quit Panecake (⌘Q) and open it again."';
let update = null; // { version, url } once a newer release is found
const semver = (v) => { const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v || '')); return m ? m.slice(1).map(Number) : null; };
const newer = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };
async function checkForUpdate() {
  if (process.env.PANECAKE_NO_UPDATE_CHECK || state.prefs.updateCheck === false) return;
  try {
    // PANECAKE_UPDATE_FEED lets tests point this at a local stand-in for GitHub.
    const r = await fetch(process.env.PANECAKE_UPDATE_FEED || `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { 'user-agent': 'Panecake-update-check', accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return;
    const latest = semver((await r.json()).tag_name);
    const mine = semver(VERSION);
    if (!latest || !mine || !newer(latest, mine)) return;
    const version = latest.join('.');
    if (update?.version === version) return;
    update = { version, url: `https://github.com/${UPDATE_REPO}/releases/tag/v${version}` };
    broadcast({ t: 'update', update: updateInfo() });
  } catch {}
}
const updateInfo = () => (update ? { ...update, current: VERSION, canRun: IS_GIT } : null);

// ---------- what's new ----------
// After an update, the page shows the CHANGELOG.md sections for the versions the
// user has not seen yet. A new install starts at its own version, so it shows none.
// PANECAKE_WHATS_NEW is the release preview: always show, never record.
const PREVIEW_NOTES = !!process.env.PANECAKE_WHATS_NEW;
if (FRESH_INSTALL) state.seenVersion = VERSION;
function whatsNew(current) {
  const mine = semver(VERSION);
  if (!mine) return null;
  const seen = current || PREVIEW_NOTES ? null : semver(state.seenVersion);
  if (seen && !newer(mine, seen)) return null;
  const notes = readNotes(ROOT).filter((n) => {
    const v = semver(n.version);
    // With no record of what was seen, only this version's notes are shown.
    return v && !newer(v, mine) && (seen ? newer(v, seen) : n.version === VERSION);
  }).slice(0, 5);
  return notes.length ? { version: VERSION, notes } : null;
}

// ---------- transcript index ----------
const HEAD = 128 * 1024;
const TAIL = 128 * 1024;
const FRONT_MAX = 16 * 1024 * 1024;
const INDEX_VERSION = 7; // raise when parsing changes, so old results are redone
const index = new Map(); // sessionId -> parsed row
let indexReady = false;
let cache = {};
try {
  const saved = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  if (saved.version === INDEX_VERSION) cache = saved.rows;
} catch {}

// "/model", or "/clear clear" as older versions recorded it, says nothing about a
// chat. A command with real arguments, like "/shape-task #478", is kept.
const bareCommand = (t) => /^\/(\S+)(\s+\1)?$/u.test(String(t || '').trim());

function cleanPrompt(content) {
  let text = typeof content === 'string' ? content
    : Array.isArray(content) ? (content.find((b) => b && b.type === 'text') || {}).text : '';
  if (!text) return '';
  // Pasted text arrives wrapped in a tag; the words inside are what matter.
  text = text.replace(/<\/?pasted_content[^>]*>/g, ' ').trim();
  if (/^<(command-|local-command|system-reminder|task-notification|teammate-|bash-|user-memory|session-)/.test(text)) return '';
  if (bareCommand(text)) return '';
  if (text.startsWith('Caveat:') || text.startsWith('[Request interrupted')) return '';
  return text.replace(/\s+/g, ' ').slice(0, 240);
}

const firstMatch = (s, re) => { const m = re.exec(s); return m ? m[1] : null; };
function lastMatch(s, re) {
  let m, v = null;
  while ((m = re.exec(s))) v = m[1];
  return v;
}
const unescape = (s) => { try { return JSON.parse(`"${s}"`); } catch { return s; } };

// Claude Code names each project's transcript folder after its path.
const encodeDir = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

function firstPromptIn(text) {
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"user"')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type !== 'user' || o.isMeta || o.isSidechain) continue;
      const p = cleanPrompt(o.message?.content);
      if (p) return p;
    } catch {}
  }
  return '';
}

async function parseSession(file, st) {
  const fh = await fsp.open(file, 'r');
  try {
    const readFront = async (want) => {
      const len = Math.min(want, st.size);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      const text = buf.toString('utf8');
      return st.size > len ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
    };
    let head = await readFront(HEAD);
    let tail = head;
    if (st.size > HEAD) {
      const tailLen = Math.min(TAIL, st.size - HEAD);
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, st.size - tailLen);
      tail = tailBuf.toString('utf8');
      tail = tail.slice(tail.indexOf('\n') + 1);
    }
    const row = {
      id: path.basename(file, '.jsonl'), mtime: st.mtimeMs, size: st.size,
      // The file's creation time is when the chat began; for a fork, when it was forked.
      created: st.birthtimeMs || st.mtimeMs,
      cwd: null, entrypoint: null, branch: null, parent: null, customTitle: null, aiTitle: null, firstPrompt: '', lastPrompt: '',
    };
    row.entrypoint = firstMatch(head, /"entrypoint":"([^"]+)"/) || firstMatch(tail, /"entrypoint":"([^"]+)"/);
    const CWD = /"cwd":"((?:[^"\\]|\\.)*)"/;
    row.firstPrompt = firstPromptIn(head);

    // A pasted screenshot can make the first message far bigger than the usual read.
    // People's chats get a longer look; scripted runs are too numerous to afford it.
    if (row.entrypoint === 'cli' || row.entrypoint === 'claude-desktop') {
      for (const want of [2 * 1024 * 1024, FRONT_MAX]) {
        if ((row.firstPrompt && CWD.test(head)) || st.size <= HEAD) break;
        head = await readFront(want);
        row.firstPrompt = firstPromptIn(head);
        if (st.size <= want) break;
      }
    }

    // The chat's own folder is what resuming needs. The newest working directory can
    // differ, because commands inside the chat move it, so check it against the
    // transcript's folder name.
    const dirName = path.basename(path.dirname(file));
    const seen = [...head.matchAll(new RegExp(CWD, 'g')), ...tail.matchAll(new RegExp(CWD, 'g'))].map((m) => unescape(m[1]));
    row.cwd = seen.find((c) => encodeDir(c) === dirName) || seen[0] || null;
    row.dir = dirName;

    const br = lastMatch(tail, /"gitBranch":"((?:[^"\\]|\\.)*)"/g);
    row.branch = br ? unescape(br) : null;
    row.parent = firstMatch(head, /"forkedFrom":\{"sessionId":"([0-9a-f-]+)"/);

    for (const line of (tail + (tail === head ? '' : '\n' + head)).split('\n')) {
      if (line.includes('"type":"custom-title"') && !row.customTitle) {
        try { row.customTitle = JSON.parse(line).customTitle || null; } catch {}
      }
    }
    // custom-title may recur; the newest occurrence in the tail wins.
    for (const line of tail.split('\n')) {
      if (line.includes('"type":"custom-title"')) {
        try { row.customTitle = JSON.parse(line).customTitle || row.customTitle; } catch {}
      }
      if (line.includes('"type":"ai-title"')) {
        try { row.aiTitle = JSON.parse(line).aiTitle || row.aiTitle; } catch {}
      }
      if (line.includes('"type":"last-prompt"')) {
        try { row.lastPrompt = cleanPrompt(JSON.parse(line).lastPrompt) || row.lastPrompt; } catch {}
      }
    }
    // Claude Code keeps rewriting its automatic title; the newest one wins.
    if (!row.aiTitle && tail !== head) {
      for (const line of head.split('\n')) {
        if (line.includes('"type":"ai-title"')) {
          try { row.aiTitle = JSON.parse(line).aiTitle || row.aiTitle; } catch {}
        }
      }
    }
    return row;
  } finally {
    await fh.close();
  }
}

// ---------- Codex transcripts ----------
// The first line of a rollout file describes the chat: its id, folder, and whether a
// person or another agent started it. It also holds the whole system prompt, so it is long.
const CODEX_HEAD = 512 * 1024;
const CODEX_META_MAX = 4 * 1024 * 1024;
const codexId = (file) => path.basename(file, '.jsonl').slice(-36);

// What the person typed. Codex sends context blocks as user messages of their own, and
// puts attached files above a "## My request" heading.
function codexPrompt(content) {
  let text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : '';
  const at = text.lastIndexOf('## My request');
  if (at >= 0) text = text.slice(text.indexOf('\n', at) + 1 || text.length);
  text = text.replace(/<\/?image\b[^>]*>/g, ' ').trim();
  if (text.startsWith('<') || text.startsWith('# AGENTS.md instructions')) return '';
  return cleanPrompt(text);
}

function codexPrompts(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"role":"user"')) continue;
    try {
      const p = JSON.parse(line).payload;
      const said = p?.type === 'message' && p.role === 'user' ? codexPrompt(p.content) : '';
      if (said) out.push(said);
    } catch {} // a line cut by the edge of the read
  }
  return out;
}

async function parseCodex(file, st) {
  const fh = await fsp.open(file, 'r');
  try {
    const read = async (len, at) => {
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, at);
      return buf.toString('utf8');
    };
    let headLen = Math.min(CODEX_HEAD, st.size);
    let head = await read(headLen, 0);
    if (!head.includes('\n') && st.size > headLen) head = await read(headLen = Math.min(CODEX_META_MAX, st.size), 0);
    let meta = {};
    try { meta = JSON.parse(head.slice(0, head.indexOf('\n') + 1 || head.length)).payload || {}; } catch {}
    const tailLen = Math.min(TAIL, st.size - headLen);
    const said = codexPrompts(head);
    const later = tailLen > 0 ? codexPrompts(await read(tailLen, st.size - tailLen)) : said;
    // Reviewers and other helper agents record a transcript of their own.
    const helper = !!meta.source && typeof meta.source === 'object';
    const person = !helper && meta.source !== 'exec' && (!meta.thread_source || meta.thread_source === 'user');
    return {
      id: codexId(file), harness: 'codex', file, mtime: st.mtimeMs, size: st.size,
      created: Date.parse(meta.timestamp) || st.birthtimeMs || st.mtimeMs,
      cwd: typeof meta.cwd === 'string' ? meta.cwd : null, entrypoint: person ? 'cli' : 'auto',
      origin: meta.originator || null, branch: meta.git?.branch || null, parent: meta.forked_from_id || null,
      customTitle: null, aiTitle: null, firstPrompt: said[0] || '', lastPrompt: later.at(-1) || '',
      skip: helper || !meta.id,
    };
  } finally {
    await fh.close();
  }
}

// Codex keeps chat names in a file of their own, one line per rename; the newest wins.
let codexNames = new Map();
let codexNamesAt = 0;
async function loadCodexNames() {
  try {
    const file = path.join(CODEX_HOME, CODEX_NAMES);
    const st = await fsp.stat(file);
    if (st.mtimeMs === codexNamesAt) return false;
    const next = new Map();
    for (const line of (await fsp.readFile(file, 'utf8')).split('\n')) {
      try { const o = JSON.parse(line); if (o.id && o.thread_name) next.set(o.id, String(o.thread_name)); } catch {}
    }
    codexNames = next;
    codexNamesAt = st.mtimeMs;
    return true;
  } catch { return false; }
}

// ---------- Freehand sessions ----------
// A folder per chat: session.json says where it runs and what it is called, messages.json
// lists what the person sent, and transcript.json is the conversation itself.
async function freehandStat(dir) {
  const info = await fsp.stat(path.join(dir, 'session.json'));
  let { mtimeMs, size } = info;
  for (const name of ['messages.json', 'transcript.json']) {
    try {
      const st = await fsp.stat(path.join(dir, name));
      mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      size += st.size;
    } catch {}
  }
  return { mtimeMs, size, birthtimeMs: info.birthtimeMs };
}

async function parseFreehand(dir, st) {
  const json = async (name) => { try { return JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8')); } catch { return null; } };
  const info = (await json('session.json')) || {};
  const sent = await json('messages.json');
  const said = (Array.isArray(sent) ? sent : []).map((m) => cleanPrompt(m?.text)).filter(Boolean);
  const id = path.basename(dir);
  const [, y, mo, d, h, mi, sec] = FREEHAND_ID.exec(id);
  return {
    id, harness: 'freehand', file: dir, mtime: st.mtimeMs, size: st.size,
    // The id carries the start time; a fork gets a new id, so this is when it was forked.
    created: new Date(y, mo - 1, d, h, mi, sec).getTime() || st.birthtimeMs || st.mtimeMs,
    cwd: typeof info.cwd === 'string' ? info.cwd : null, entrypoint: info.interactive === false ? 'auto' : 'cli',
    branch: info.worktree?.branch || null, parent: null,
    customTitle: typeof info.title === 'string' ? info.title : null, aiTitle: null,
    firstPrompt: said[0] || '', lastPrompt: said.at(-1) || '',
  };
}

// How each harness's chats are found on disk: `file` is a transcript, or for Freehand the chat's folder.
const SOURCES = {
  claude: { id: (file) => path.basename(file, '.jsonl'), stat: (file) => fsp.stat(file), parse: parseSession },
  codex: { id: codexId, stat: (file) => fsp.stat(file), parse: parseCodex },
  freehand: { id: (dir) => path.basename(dir), stat: freehandStat, parse: parseFreehand },
};

async function refreshFile(file, harness = 'claude') {
  const src = SOURCES[harness];
  const id = src.id(file);
  try {
    const st = await src.stat(file);
    const prev = index.get(id);
    if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) return false;
    const c = cache[id];
    const next = c && c.mtime === st.mtimeMs && c.size === st.size ? c : await src.parse(file, st);
    // A chat that keeps talking keeps its folder, so moved-folder answers stay valid.
    if (!prev || prev.cwd !== next.cwd) moved = null;
    index.set(id, next);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') { moved = null; return index.delete(id); }
    return false;
  }
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// Every Codex transcript and Freehand chat folder, for the harnesses that are installed.
async function otherChats() {
  const found = [];
  if (HARNESSES.codex.bin) {
    let names = [];
    try { names = await fsp.readdir(CODEX_SESSIONS, { recursive: true }); } catch {}
    for (const n of names) {
      if (/(^|\/)rollout-[^/]*\.jsonl$/.test(n) && UUID.test(codexId(n))) found.push([path.join(CODEX_SESSIONS, n), 'codex']);
    }
  }
  if (HARNESSES.freehand.bin) {
    let names = [];
    try { names = await fsp.readdir(FREEHAND_SESSIONS); } catch {}
    for (const n of names) if (FREEHAND_ID.test(n)) found.push([path.join(FREEHAND_SESSIONS, n), 'freehand']);
  }
  return found;
}

async function fullScan() {
  const files = [];
  let dirs = [];
  try { dirs = await fsp.readdir(PROJECTS); } catch {}
  await pool(dirs, 32, async (d) => {
    try {
      for (const f of await fsp.readdir(path.join(PROJECTS, d))) {
        if (f.endsWith('.jsonl') && UUID.test(f.slice(0, -6))) files.push(path.join(PROJECTS, d, f));
      }
    } catch {}
  });
  const others = await otherChats();
  const seen = new Set([...files.map((f) => path.basename(f, '.jsonl')), ...others.map(([f, h]) => SOURCES[h].id(f))]);
  for (const id of [...index.keys()]) if (!seen.has(id)) index.delete(id);
  moved = null;
  await pool(files, 24, (f) => refreshFile(f));
  await pool(others, 8, ([f, h]) => refreshFile(f, h));
  await loadCodexNames();
  await loadDesktopMeta();
  watchOthers();
  indexReady = true;
  fs.writeFile(CACHE_FILE, JSON.stringify({ version: INDEX_VERSION, rows: Object.fromEntries(index) }), () => {});
  announceChanged();
}

// ---------- moved projects ----------
// Moving a project folder and renaming its transcript folder to match leaves the old
// path inside every transcript, and Claude Code resumes a chat only from the folder
// whose name matches where its transcript lives. So when a chat's recorded folder is
// gone and does not match, look for the folder it moved to: newer chats in the same
// transcript folder, the same move seen in another project, or a folder renamed next
// to the old one. A result counts only if it exists and encodes to the folder name,
// because the encoding is lossy and cannot be decoded.
let moved = null; // `${dir}\0${cwd}` -> new folder, or null when nothing fits
let movedHome = new Map(); // transcript folder -> a recorded folder that matches and exists
let movedSwaps = new Map(); // old folder -> new folder
let dirChecks = new Map(); // path -> is a folder, until the next rebuild
const isDir = (p) => {
  if (!dirChecks.has(p)) {
    let ok = false;
    try { ok = fs.statSync(p).isDirectory(); } catch {}
    dirChecks.set(p, ok);
  }
  return dirChecks.get(p);
};

function buildMoved() {
  moved = new Map();
  dirChecks = new Map();
  movedHome = new Map();
  movedSwaps = new Map();
  for (const r of index.values()) {
    if (r.cwd && r.dir && !movedHome.has(r.dir) && encodeDir(r.cwd) === r.dir && isDir(r.cwd)) movedHome.set(r.dir, r.cwd);
  }
  for (const r of index.values()) {
    const to = r.cwd && movedHome.get(r.dir);
    if (to && to !== r.cwd && !movedSwaps.has(r.cwd) && !isDir(r.cwd)) movedSwaps.set(r.cwd, to);
  }
}

function findMoved(cwd, dir) {
  if (movedHome.has(dir)) return movedHome.get(dir);
  for (const [from, to] of movedSwaps) {
    if (cwd !== from && !cwd.startsWith(from + '/')) continue;
    const cand = to + cwd.slice(from.length);
    if (encodeDir(cand) === dir && isDir(cand)) return cand;
  }
  for (let p = cwd; p !== path.dirname(p); p = path.dirname(p)) {
    const rest = cwd.slice(p.length);
    if (!dir.endsWith(encodeDir(rest))) continue;
    const want = dir.slice(0, dir.length - rest.length);
    const parent = path.dirname(p);
    let names = [];
    try { names = fs.readdirSync(parent); } catch { continue; }
    for (const name of names) {
      const root = path.join(parent, name);
      if (encodeDir(root) === want && isDir(root + rest)) return root + rest;
    }
  }
  return null;
}

// The folder a chat belongs to and resumes from.
function rowCwd(r) {
  if (!r?.cwd || !r.dir || encodeDir(r.cwd) === r.dir) return r?.cwd || null;
  if (!moved) buildMoved();
  const key = `${r.dir}\0${r.cwd}`;
  if (!moved.has(key)) moved.set(key, isDir(r.cwd) ? null : findMoved(r.cwd, r.dir));
  return moved.get(key) || r.cwd;
}

// Claude Desktop keeps its own titles and archive flags. Read-only use.
const desktopMeta = new Map();
const desktopFileCache = new Map();
const localToCli = new Map();
async function loadDesktopMeta() {
  const stack = [DESKTOP_META];
  const files = [];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
      else if (e.name.startsWith('local_') && e.name.endsWith('.json')) files.push(path.join(dir, e.name));
    }
  }
  await pool(files, 24, async (f) => {
    try {
      const st = await fsp.stat(f);
      const c = desktopFileCache.get(f);
      if (c && c.mtime === st.mtimeMs) return;
      const o = JSON.parse(await fsp.readFile(f, 'utf8'));
      desktopFileCache.set(f, { mtime: st.mtimeMs });
      if (!o.cliSessionId) return;
      desktopMeta.set(o.cliSessionId, {
        title: o.title || null, titleSource: o.titleSource || null, archived: !!o.isArchived,
        forkedFromLocal: o.forkedFromSessionId || o.spawnedFrom?.sessionId || null,
      });
      if (o.sessionId) localToCli.set(o.sessionId, o.cliSessionId);
    } catch {}
  });
}

// Worktrees of a repo belong under the repo in the sidebar.
function projectOf(cwd) {
  if (!cwd) return { path: '(unknown)', worktree: null };
  // Every issue-N folder is its own group, listed in the Issues section.
  const issue = /^(.*?\/issue-\d+[^/]*)(?:\/|$)/.exec(cwd);
  if (issue) return { path: issue[1], worktree: null, issue: true };
  const m = /^(.*?)(?:\/\.claude\/worktrees|\/\.worktrees|\/worktrees|-worktrees)\/([^/]+)/.exec(cwd);
  return m ? { path: m[1], worktree: m[2] } : { path: cwd, worktree: null };
}

function titleOf(row) {
  // Names a person chose come first, then Claude Code's automatic title.
  const named = (t) => (t && t !== 'New session' && !bareCommand(t) ? t : null);
  const meta = desktopMeta.get(row.id);
  const chosen = meta?.titleSource && meta.titleSource !== 'auto' ? named(meta.title) : null;
  return state.titles[row.id] || named(row.customTitle) || chosen || named(row.aiTitle || codexNames.get(row.id)) || named(meta?.title)
    || row.firstPrompt || row.lastPrompt || 'New session';
}

// One list per installed harness. Pins and hidden projects are shared: a chat id belongs
// to one harness, and a project folder means the same folder in each list.
function sidebarData(includeAutomated, includeHidden, byCreated) {
  const harnesses = harnessList();
  const lists = {};
  for (const h of harnesses) lists[h.id] = harnessChats(h.id, includeAutomated, includeHidden, byCreated);
  return { ready: indexReady, harnesses, lists, pinned: state.pinned || [], pinnedProjects: state.pinnedProjects || [], home: HOME, hiddenProjects: state.hiddenProjects };
}

function harnessChats(harness, includeAutomated, includeHidden, byCreated) {
  // Opening a chat resumes it, and resuming appends to the transcript, so order by
  // last change moves a chat to the top on a click. Order by creation stays put.
  const when = (r) => (byCreated ? r.created : r.mtime);
  const liveIds = new Map();
  for (const t of terms.values()) if (t.sessionId) liveIds.set(t.sessionId, t);
  // A pinned chat is listed whatever else would hide it.
  const pinned = new Set(state.pinned || []);
  const rows = [];
  let hiddenAutomated = 0;
  for (const row of index.values()) {
    if (harnessOf(row) !== harness || row.skip) continue;
    const meta = desktopMeta.get(row.id);
    const live = liveIds.has(row.id) || pinned.has(row.id);
    // Scratch folders under the temp directory are throwaway agent runs.
    const scratch = /^\/(private\/)?tmp\//.test(rowCwd(row) || '');
    const interactive = !scratch && (row.entrypoint === 'cli' || row.entrypoint === 'claude-desktop' || !!meta);
    const hasContent = row.firstPrompt || row.lastPrompt || row.customTitle || row.aiTitle || codexNames.has(row.id) || meta?.title || state.titles[row.id];
    // A chat running anywhere right now always belongs in the list.
    if (!hasContent && !live && !registry.has(row.id)) continue;
    if (!live && !includeHidden && (state.hidden[row.id] || meta?.archived)) continue;
    if (!interactive && !live && !state.opened?.[row.id]) {
      hiddenAutomated++;
      if (!includeAutomated) continue;
    }
    rows.push(row);
  }
  const groups = new Map();
  const groupFor = (p) => {
    if (!groups.has(p.path)) {
      const name = p.path === HOME ? 'Home' : path.basename(p.path) || p.path;
      groups.set(p.path, { path: p.path, name, last: 0, sessions: [], issue: !!p.issue });
    }
    return groups.get(p.path);
  };
  const add = (r) => {
    const p = projectOf(r.cwd);
    if (state.hiddenProjects[p.path] && !includeHidden && !liveIds.has(r.id) && !pinned.has(r.id)) return;
    const g = groupFor(p);
    g.last = Math.max(g.last, when(r));
    g.sessions.push(r);
  };
  for (const r of rows) {
    const cwd = rowCwd(r);
    add({
      id: r.id, harness, title: titleOf(r), preview: r.lastPrompt || r.firstPrompt, cwd, branch: r.branch,
      worktree: projectOf(cwd).worktree, mtime: r.mtime, created: r.created || r.mtime, entrypoint: r.entrypoint,
      parent: r.parent || localToCli.get(desktopMeta.get(r.id)?.forkedFromLocal) || null,
      hidden: !!state.hidden[r.id] || !!desktopMeta.get(r.id)?.archived,
    });
  }
  // A brand-new chat has no transcript until its first message.
  for (const t of terms.values()) {
    if (t.kind === harness && t.sessionId && !index.has(t.sessionId)) {
      add({
        id: t.sessionId, harness, title: state.titles[t.sessionId] || 'New session', preview: '', cwd: t.cwd, branch: null,
        worktree: projectOf(t.cwd).worktree, mtime: t.startedAt, created: t.startedAt, parent: null, entrypoint: 'cli', pending: true,
      });
    }
  }
  // A terminal keeps its folder listed even when that folder has no chats yet.
  for (const t of terms.values()) {
    if (t.kind !== 'shell') continue;
    const g = groupFor(projectOf(t.cwd));
    g.last = Math.max(g.last, t.startedAt);
  }
  const projects = [...groups.values()].sort((a, b) => b.last - a.last);
  for (const g of projects) g.sessions.sort((a, b) => when(b) - when(a));
  return { projects, hiddenAutomated };
}

// ---------- live session registry ----------
// Claude Code records every running process in sessions/<pid>.json, including its
// current session id (which changes on /clear or /resume) and busy/idle status.
let registry = new Map(); // sessionId -> { pid, status, entrypoint }
let registryByPid = new Map();
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
async function readRegistry() {
  const next = new Map();
  const byPid = new Map();
  let names = [];
  try { names = await fsp.readdir(REGISTRY); } catch {}
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const o = JSON.parse(await fsp.readFile(path.join(REGISTRY, n), 'utf8'));
      if (!o.sessionId || !pidAlive(o.pid) || o.kind === 'background-task') continue;
      const e = { pid: o.pid, status: o.status || 'idle', entrypoint: o.entrypoint || 'cli', cwd: o.cwd };
      byPid.set(o.pid, { ...e, sessionId: o.sessionId });
      if (!next.has(o.sessionId) || o.pid > next.get(o.sessionId).pid) next.set(o.sessionId, e);
    } catch {}
  }
  registry = next;
  registryByPid = byPid;
}

let lastLive = '';
async function tickLive() {
  await readRegistry();
  let moved = false;
  const now = Date.now();
  for (const t of terms.values()) {
    if (t.kind === 'shell') {
      // Names the program in the foreground, such as vim or node.
      let fg = null;
      try { fg = t.proc.process; } catch {}
      const shellName = path.basename(t.shell);
      t.label = fg && fg.replace(/^-/, '') !== shellName ? path.basename(fg) : null;
      continue;
    }
    const was = t.status;
    if (t.kind !== 'claude') {
      t.status = await chatWorking(t) ? 'busy' : 'idle';
      // Still marked running means the turn's end was not recorded (see chatWorking).
      if (was === 'busy' && t.status === 'idle' && !t.running) playSound(t.kind, t.stopped ? 'stopped' : 'ended');
      if (!t.tracking && now - (t.trackedAt || 0) >= (isChatId(t.sessionId) ? 3000 : 1000)) {
        t.tracking = true;
        trackChat(t).catch(() => {}).finally(() => { t.tracking = false; t.trackedAt = Date.now(); });
      }
      continue;
    }
    const r = registryByPid.get(t.pid);
    if (r) {
      t.status = r.status;
      if (r.sessionId !== t.sessionId) { t.sessionId = r.sessionId; moved = true; }
      if (was === 'busy' && t.status === 'waiting') playSound('claude', 'question');
      else if ((was === 'busy' || was === 'waiting') && t.status === 'idle') claudeTurnEnded(t.sessionId);
    }
  }
  if (moved) rememberLiveChats();
  pushLive();
  phone.tick();
  if (moved) announceChanged();
}
function pushLive() {
  const payload = JSON.stringify({ terms: termList(), external: externalLive() });
  if (payload === lastLive) return;
  lastLive = payload;
  broadcast({ t: 'live', ...JSON.parse(payload) });
}

// ---------- turn sounds ----------
// A short sound when a chat's turn ends, with a family of sounds per harness. The server
// plays it, not the page: WebKit slows a page whose window is hidden, which is when the
// sound matters most. Only Claude Code reports that it is waiting on the user.
const PLAYER = process.env.PANECAKE_PLAYER || '/usr/bin/afplay';
function playSound(kind, how) {
  if (state.prefs.sounds === false) return;
  execFile(PLAYER, [path.join(ROOT, 'sounds', `${kind}-${how}.wav`)], { timeout: 5000 }, () => {});
}
// The registry says only that a turn is over. How it ended is the last message in the
// transcript, which can be written a moment after the status changes.
function claudeTurnEnded(id) {
  setTimeout(async () => playSound('claude', await claudeStopped(id) ? 'stopped' : 'ended'), 300);
}
async function claudeStopped(id) {
  const dir = index.get(id)?.dir;
  if (!dir) return false;
  const file = path.join(PROJECTS, dir, id + '.jsonl');
  try {
    const { size } = await fsp.stat(file);
    const buf = Buffer.alloc(Math.min(TAIL, size));
    const fh = await fsp.open(file, 'r');
    try { await fh.read(buf, 0, buf.length, size - buf.length); } finally { await fh.close(); }
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta) continue;
      if (o.isApiErrorMessage) return true;
      const c = o.message?.content;
      return o.type === 'user' && /^\[Request interrupted by user/.test((typeof c === 'string' ? c : c?.[0]?.text) || '');
    }
  } catch {}
  return false;
}

function externalLive() {
  const mine = new Set([...terms.values()].map((t) => t.pid));
  const out = {};
  for (const [id, e] of registry) {
    if (!mine.has(e.pid)) out[id] = { pid: e.pid, status: e.status, where: whereLabel(e.entrypoint) };
  }
  return out;
}
const whereLabel = (ep) => (ep === 'claude-desktop' ? 'Claude Desktop' : ep === 'cli' ? 'a terminal' : 'another process');

// ---------- pseudo-terminals ----------
const terms = new Map();
const termList = () => [...terms.values()].map((t) => ({
  termId: t.termId, sessionId: t.sessionId, pid: t.pid, cwd: t.cwd, status: t.status,
  kind: t.kind, label: t.label || null, project: projectOf(t.cwd).path, startedAt: t.startedAt, theme: t.theme,
  phone: t.phoneSize || null, // the size of the phone it is open on
}));

// Claude Code draws with its own palette, so a chat started while Panecake is
// light or dark gets the matching Claude Code theme for that run only, through
// --settings; the user's settings file is not touched. A theme the user picked
// in the same family, such as light-daltonized, is kept. Dim needs dark-ansi,
// the only dark theme whose text color comes from the terminal's palette.
function claudeTheme() {
  try { return String(JSON.parse(fs.readFileSync(path.join(HOME, '.claude/settings.json'), 'utf8')).theme || ''); } catch { return ''; }
}
function themeArgs(appTheme) {
  const mine = claudeTheme();
  if (appTheme === 'dim') return mine === 'dark-ansi' ? [] : ['--settings', JSON.stringify({ theme: 'dark-ansi' })];
  if (appTheme !== 'light' && appTheme !== 'dark') return [];
  const isLight = mine.startsWith('light');
  if (appTheme === 'light' ? isLight : mine && !isLight) return [];
  return ['--settings', JSON.stringify({ theme: appTheme })];
}

// The Claude Code theme a chat runs with, which the page needs to recolor it when
// the app theme changes later. Claude Code's own default is dark.
function chatTheme(args) {
  const i = args.indexOf('--settings');
  return (i < 0 ? claudeTheme() : JSON.parse(args[i + 1]).theme) || 'dark';
}

function startTerm({ harness, sessionId, cwd, fork, cols, rows, theme }) {
  if (harness !== 'claude') {
    // Both draw with the terminal's own palette, and both pick a new chat's id themselves.
    const h = HARNESSES[harness];
    const p = pty.spawn(h.bin, sessionId ? h.resume(sessionId, fork) : [], {
      name: 'xterm-256color', cols: cols || 110, rows: rows || 34, cwd, env: { ...ENV, PWD: cwd },
    });
    return registerTerm(p, { kind: harness, cwd, status: 'starting', sessionId: fork ? null : sessionId || null });
  }
  const isNew = !sessionId;
  const args = themeArgs(theme);
  const ranTheme = chatTheme(args);
  let id = sessionId;
  if (isNew) { id = crypto.randomUUID(); args.push('--session-id', id); }
  else { args.push('--resume', sessionId); if (fork) args.push('--fork-session'); }
  const p = pty.spawn(CLAUDE, args, {
    name: 'xterm-256color', cols: cols || 110, rows: rows || 34, cwd,
    env: ENV,
  });
  const t = registerTerm(p, { kind: 'claude', cwd, status: 'starting', sessionId: fork ? null : id, theme: ranTheme });
  evict();
  return t;
}

// A plain login shell in the chat's folder, for the New Terminal button.
function startShell({ cwd, cols, rows }) {
  const shell = ENV.SHELL || '/bin/zsh';
  const p = pty.spawn(shell, ['-l'], {
    name: 'xterm-256color', cols: cols || 110, rows: rows || 34, cwd, env: { ...ENV, PWD: cwd },
  });
  return registerTerm(p, { kind: 'shell', cwd, status: 'shell', sessionId: null, shell });
}

function registerTerm(p, fields) {
  const termId = crypto.randomUUID();
  const t = {
    termId, pid: p.pid, proc: p, startedAt: Date.now(), lastViewed: Date.now(),
    chunks: [], ringSize: 0, evicted: false, ...fields,
  };
  // Until a new Codex or Freehand chat's own id is known, it goes by a stand-in (see trackChat).
  if (t.kind !== 'shell' && t.kind !== 'claude' && !t.sessionId) t.sessionId = 'new-' + termId;
  terms.set(termId, t);
  p.onData((d) => {
    t.chunks.push(d);
    t.ringSize += d.length;
    while (t.ringSize > RING_BYTES && t.chunks.length > 1) t.ringSize -= t.chunks.shift().length;
    broadcast({ t: 'out', id: termId, d });
    if (isPhoneKind(t)) phone.output(t, d);
  });
  p.onExit(({ exitCode }) => {
    terms.delete(termId);
    if (isPhoneKind(t)) phone.ended(t);
    rememberLiveChats();
    broadcast({ t: 'exit', id: termId, code: exitCode, evicted: t.evicted, sessionId: t.sessionId, kind: t.kind });
    announceChanged();
  });
  rememberLiveChats();
  announceChanged();
  return t;
}

// The chats running at quit, so the next launch can resume the ones no pane shows.
// Quitting stops every chat, so the list stays frozen once shutdown begins.
let shuttingDown = false;
function rememberLiveChats() {
  if (shuttingDown) return;
  const ids = [...terms.values()]
    .filter((t) => t.kind !== 'shell' && isChatId(t.sessionId))
    .sort((a, b) => b.lastViewed - a.lastViewed)
    .map((t) => t.sessionId);
  if (ids.join() === (state.liveChats || []).join()) return;
  state.liveChats = ids;
  saveState();
}

// Each claude process holds memory, so idle chats beyond the limit are closed.
// Their transcript is on disk; clicking one resumes it.
function evict() {
  const max = Number(state.prefs.maxLive) || 10;
  const chats = [...terms.values()].filter((t) => t.kind !== 'shell');
  // Only Claude chats are closed here. A Codex or Freehand chat's status reaches Panecake
  // a moment late, and one that was just sent a message must not be closed.
  const idle = chats
    .filter((t) => t.kind === 'claude' && t.status === 'idle' && !visibleTerms.has(t.termId))
    .sort((a, b) => a.lastViewed - b.lastViewed);
  let excess = chats.length - max;
  for (const t of idle) {
    if (excess-- <= 0) break;
    t.evicted = true;
    t.proc.kill();
  }
}
let visibleTerms = new Set();

// ---------- which chat a Codex or Freehand process is on ----------
// Neither has a registry like Claude Code's, and each names a new chat itself. Codex keeps
// the transcript it is writing open, and Freehand locks a chat's folder while a turn runs,
// so the files a process has open say which chat it is on, also after /new or /resume
// inside it. A new chat with nothing open yet is matched to the chat that appeared in its
// folder after it started.
const CHAT_FILE = {
  codex: (f) => (f.startsWith(CODEX_SESSIONS + '/') && /\/rollout-[^/]*\.jsonl$/.test(f) ? f : null),
  freehand: (f) => (f.startsWith(FREEHAND_SESSIONS + '/') && f.endsWith('/.state/session.lock') ? path.dirname(path.dirname(f)) : null),
};
const lockFile = (row) => (row.harness === 'freehand' ? path.join(row.file, '.state/session.lock') : row.file);
const realDir = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

function openFiles(pid) {
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-p', String(pid), '-Fn'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      resolve((stdout || '').split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1)));
    });
  });
}

function newChatFor(t) {
  const taken = new Set([...terms.values()].map((o) => o.sessionId));
  let found = null;
  for (const r of index.values()) {
    if (r.harness !== t.kind || r.skip || taken.has(r.id) || r.origin === 'Codex Desktop') continue;
    if (r.created < t.startedAt - 2000 || !r.cwd || (r.cwd !== t.cwd && realDir(r.cwd) !== realDir(t.cwd))) continue;
    if (!found || r.created < found.created) found = r;
  }
  return found?.id || null;
}

async function trackChat(t) {
  const held = (await openFiles(t.pid)).map(CHAT_FILE[t.kind]).filter(Boolean);
  for (const f of held) if (!index.has(SOURCES[t.kind].id(f))) await refreshFile(f, t.kind);
  // A helper agent's transcript is open too; the chat is the one last written to.
  const rows = held.map((f) => index.get(SOURCES[t.kind].id(f))).filter((r) => r && !r.skip).sort((a, b) => b.mtime - a.mtime);
  t.locked = rows.length > 0;
  const id = rows[0]?.id || (isChatId(t.sessionId) ? null : newChatFor(t));
  if (!id || id === t.sessionId || !terms.has(t.termId)) return;
  t.sessionId = id;
  if (!state.opened?.[id]) { (state.opened ||= {})[id] = 1; saveState(); }
  rememberLiveChats();
  announceChanged();
}

// Whether a Codex or Freehand chat is in the middle of a turn. What it draws says nothing:
// Freehand repaints its screen several times a second while idle. Each records its turns
// on disk instead. Codex writes task_started when a turn begins and task_complete or
// turn_aborted when it ends, so the last of those in the transcript decides. Freehand sets
// "status" in the chat's meta.json, which stays "running" if the process died mid-turn, so
// it counts only while the process also holds the chat's lock (t.locked, from trackChat).
const TURN_TAIL = 256 * 1024;
const TURN_MARKS = ['"type":"task_started"', '"type":"task_complete"', '"type":"turn_aborted"'];
async function chatWorking(t) {
  const row = index.get(t.sessionId);
  if (!row?.file) return false; // a new chat nothing was sent in yet
  try {
    if (t.kind === 'freehand') {
      const meta = path.join(row.file, '.state/meta.json');
      const { mtimeMs } = await fsp.stat(meta);
      if (mtimeMs !== t.turnSeen || row.id !== t.turnOf) {
        t.turnSeen = mtimeMs;
        t.turnOf = row.id;
        const { status } = JSON.parse(await fsp.readFile(meta, 'utf8'));
        t.running = status === 'running';
        t.stopped = status !== 'idle'; // "interrupted" or "error"; a finished turn goes back to "idle"
        if (t.running) t.trackedAt = 0; // look at the lock on this tick, not seconds later
      }
      return !!t.running && !!t.locked;
    }
    const { size } = await fsp.stat(row.file);
    if (size !== t.turnSeen || row.id !== t.turnOf) {
      const len = Math.min(TURN_TAIL, size);
      const buf = Buffer.alloc(len);
      const fh = await fsp.open(row.file, 'r');
      try { await fh.read(buf, 0, len, size - len); } finally { await fh.close(); }
      const [started, ...ended] = TURN_MARKS.map((m) => buf.lastIndexOf(m));
      // With none of them in the part read, a turn is running if it began before that part.
      t.running = started > Math.max(...ended) || (started < 0 && Math.max(...ended) < 0 && size > len);
      t.stopped = ended[1] > ended[0];
      t.turnSeen = size;
      t.turnOf = row.id;
    }
    return !!t.running;
  } catch { return false; }
}

// A chat that another program has open, such as the Codex app: its process id and a name for it.
async function heldElsewhere(row) {
  const { stdout } = await run('/usr/sbin/lsof', ['-t', '--', lockFile(row)]);
  const pid = (stdout || '').split('\n').map(Number).find((p) => p && p !== process.pid && ![...terms.values()].some((t) => t.pid === p));
  if (!pid) return null;
  const { stdout: cmd } = await run('/bin/ps', ['-o', 'comm=', '-p', String(pid)]);
  const name = HARNESSES[row.harness].name;
  return { pid, status: 'idle', where: /\.app\//.test(cmd || '') ? `the ${name} app` : `another ${name} process` };
}

function cwdForSession(id) {
  return rowCwd(index.get(id)) || [...terms.values()].find((t) => t.sessionId === id)?.cwd || null;
}

// ---------- Freehand chats on a phone ----------
// Claude Code can be followed from a phone by itself (Remote Control); Freehand cannot, so
// phone.mjs offers the chats running here. Off until turned on in Settings.
let appPalette = 'dark'; // what the page shows, so a phone uses the colors the chat was drawn for
const phone = createPhone({
  dir: APP_DIR, root: ROOT, env: ENV, findBin,
  // Newest chat first, by when it was created: its process starts anew each time it is resumed.
  chats: () => [...terms.values()].filter(isPhoneKind).map((t) => ({ t, row: index.get(t.sessionId) })).sort((a, b) => (b.row?.created || b.t.startedAt) - (a.row?.created || a.t.startedAt)).map(({ t, row }) => {
    const p = projectOf(t.cwd);
    return { id: t.termId, title: row ? titleOf(row) : state.titles[t.sessionId] || 'New session', project: p.path === HOME ? 'Home' : path.basename(p.path) || p.path, status: t.status };
  }),
  term: (id) => { const t = terms.get(id); return t && isPhoneKind(t) ? t : null; },
  theme: () => appPalette,
  onHold: () => pushLive(),
});

// ---------- change notifications ----------
const clients = new Set();
function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const c of clients) if (c.readyState === 1) c.send(s);
}
let changedTimer;
function announceChanged() {
  if (changedTimer) return;
  changedTimer = setTimeout(() => { changedTimer = null; broadcast({ t: 'changed' }); }, 800);
}

const dirty = new Map(); // transcript or chat folder -> its harness
let dirtyTimer;
function touched(file, harness) {
  dirty.set(file, harness);
  clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(async () => {
    const files = [...dirty];
    dirty.clear();
    let any = false;
    await pool(files, 8, async ([f, h]) => { if (await refreshFile(f, h)) any = true; });
    if (any) announceChanged();
  }, 700);
}
function watchProjects() {
  try {
    fs.watch(PROJECTS, { recursive: true }, (_ev, name) => {
      if (!name || !name.endsWith('.jsonl')) return;
      const parts = name.split(path.sep);
      if (parts.length !== 2) return; // subagent transcripts live deeper
      touched(path.join(PROJECTS, name), 'claude');
    });
  } catch (e) {
    console.error('watch failed', e.message);
  }
}

// Codex's and Freehand's folders may not exist yet when Panecake starts, so each full
// scan tries again for the ones not watched so far.
const watching = new Set();
function watchOthers() {
  const watch = (root, opts, on) => {
    if (watching.has(root)) return;
    try { fs.watch(root, opts, (_ev, name) => { if (name) on(name); }); watching.add(root); } catch {}
  };
  if (HARNESSES.codex.bin) {
    watch(CODEX_SESSIONS, { recursive: true }, (name) => {
      if (/(^|\/)rollout-[^/]*\.jsonl$/.test(name) && UUID.test(codexId(name))) touched(path.join(CODEX_SESSIONS, name), 'codex');
    });
    watch(CODEX_HOME, {}, async (name) => { if (name === CODEX_NAMES && await loadCodexNames()) announceChanged(); });
  }
  if (HARNESSES.freehand.bin) {
    // A working chat also writes logs and tool output all the time; only these three files matter here.
    watch(FREEHAND_SESSIONS, { recursive: true }, (name) => {
      const [id, file, more] = name.split(path.sep);
      if (!more && FREEHAND_ID.test(id) && (!file || /^(session|messages|transcript)\.json$/.test(file))) touched(path.join(FREEHAND_SESSIONS, id), 'freehand');
    });
  }
}

// ---------- content search ----------
// One search per harness, since each lays its transcripts out differently.
let searchProcs = [];
async function searchContent(q) {
  for (const rg of searchProcs) rg.kill();
  const places = [[PROJECTS, ['--glob', '*.jsonl', '--max-depth', '2'], SOURCES.claude.id]];
  if (HARNESSES.codex.bin) places.push([CODEX_SESSIONS, ['--glob', 'rollout-*.jsonl'], codexId]);
  if (HARNESSES.freehand.bin) places.push([FREEHAND_SESSIONS, ['--glob', 'transcript.json', '--max-depth', '2'], (f) => path.basename(path.dirname(f))]);
  const procs = [];
  const runs = places.map(([root, where, idOf]) => new Promise((resolve) => {
    // Claude Code bundles ripgrep: the same binary behaves as rg when argv0 is rg.
    const rg = spawn(CLAUDE, ['-il', '-F', ...where, '--', q, root], { argv0: 'rg', env: ENV });
    procs.push(rg);
    let out = '';
    rg.stdout.on('data', (d) => { out += d; });
    rg.stderr.on('data', () => {});
    rg.on('error', () => resolve([]));
    rg.on('close', () => resolve(out.split('\n').filter(Boolean).map(idOf)));
  }));
  searchProcs = procs;
  return [...new Set((await Promise.all(runs)).flat())];
}

// ---------- HTTP ----------
let PORT = 0;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const hostOk = (req) => req.headers.host === `127.0.0.1:${PORT}`;
const tokenEq = (given) => {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 2e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const send = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const run = (cmd, args, opts) => new Promise((resolve) => execFile(cmd, args, { env: ENV, ...opts }, (err, stdout) => resolve({ err, stdout })));

// The files copied in Finder, which the page cannot see the paths of. PANECAKE_PASTEBOARD
// names another pasteboard, so tests leave the real clipboard alone.
const CLIPBOARD_FILES = `ObjC.import('AppKit');
function run(argv) {
  const pb = argv[0] ? $.NSPasteboard.pasteboardWithName(argv[0]) : $.NSPasteboard.generalPasteboard;
  const urls = pb.readObjectsForClassesOptions($([$.NSURL.class]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
  const paths = [];
  for (let i = 0; i < (urls.isNil() ? 0 : urls.count); i++) paths.push(ObjC.unwrap(urls.objectAtIndex(i).path));
  return JSON.stringify(paths);
}`;
async function clipboardFiles() {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CLIPBOARD_FILES, process.env.PANECAKE_PASTEBOARD || ''], { timeout: 2000 });
  try { return JSON.parse(stdout); } catch { return []; }
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const asq = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const MD_EXT = /\.(md|markdown|mdx)$/i;
const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
};

// The shell may have moved with cd, so ask the OS where it is now.
function liveCwd(pid) {
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-Fn'], { timeout: 1500 }, (err, stdout) => {
      const line = (stdout || '').split('\n').find((l) => l.startsWith('n'));
      resolve(err || !line ? null : line.slice(1));
    });
  });
}

// The folders a chat has worked in, most recent first. Claude Code shortens paths to the
// folder it is in, which commands in the chat can change, while the process itself stays
// where it started, so only the transcript knows. Transcripts can pass 100 MB: one is read
// when a path is not found otherwise, and after that only what was added to it.
const CWD_KEY = Buffer.from('"cwd":"');
const MAX_CHAT_FOLDERS = 20;
const chatFolderReads = new Map(); // transcript -> { offset, folders, busy }
async function readChatFolders(file, seen) {
  const { size } = await fsp.stat(file);
  if (size < seen.offset) { seen.offset = 0; seen.folders.clear(); }
  if (size === seen.offset) return;
  let rest = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(file, { start: seen.offset, end: size - 1, highWaterMark: 1024 * 1024 })) {
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let keep = Math.max(0, buf.length - CWD_KEY.length + 1); // a key may be cut by the chunk's end
    for (let at = buf.indexOf(CWD_KEY); at >= 0; at = buf.indexOf(CWD_KEY, at + 1)) {
      const from = at + CWD_KEY.length;
      let end = from;
      while (end < buf.length && buf[end] !== 0x22) end += buf[end] === 0x5c ? 2 : 1;
      if (end >= buf.length) { if (buf.length - at < 8192) keep = Math.min(keep, at); break; }
      const folder = unescape(buf.toString('utf8', from, end));
      if (!path.isAbsolute(folder)) continue;
      seen.folders.delete(folder); // added again at the end, so the order is by last use
      seen.folders.add(folder);
    }
    rest = buf.subarray(keep);
    seen.offset += chunk.length;
  }
  seen.offset -= rest.length;
}
async function chatFolders(t) {
  const row = t.kind === 'claude' && index.get(t.sessionId);
  if (!row?.dir) return [];
  const file = path.join(PROJECTS, row.dir, `${row.id}.jsonl`);
  let seen = chatFolderReads.get(file);
  if (!seen) chatFolderReads.set(file, seen = { offset: 0, folders: new Set(), busy: null });
  seen.busy ||= readChatFolders(file, seen).catch(() => {}).finally(() => { seen.busy = null; });
  await seen.busy;
  // When the project was moved, the transcript still names folders under its old place.
  const here = (f) => (row.cwd && row.cwd !== t.cwd && (f === row.cwd || f.startsWith(row.cwd + '/')) ? t.cwd + f.slice(row.cwd.length) : f);
  return [...seen.folders].reverse().slice(0, MAX_CHAT_FOLDERS).map(here);
}

// Finds the first candidate text from the terminal that names a real file or folder.
// A relative path is looked up from where the chat or shell is, then from the project,
// and for a chat also from the other folders it has worked in.
async function resolvePath(t, candidates) {
  if (!t) return null;
  const bases = [];
  if (t.kind === 'shell') { const c = await liveCwd(t.pid); if (c) bases.push(c); }
  bases.push(t.cwd, projectOf(t.cwd).path);
  let others;
  for (let index = 0; index < candidates.length; index++) {
    let raw = String(candidates[index] || '');
    if (!raw || raw.length > 1024) continue;
    if (raw.startsWith('file://')) { try { raw = decodeURIComponent(new URL(raw).pathname); } catch { continue; } }
    // A reference may end in a place in the file: app.js:12, app.js:12:5, app.js:12-40,
    // app.js#L12, guide.md#setup. The name as written is tried first.
    for (const form of new Set([raw, raw.replace(/(:\d+([:,-]\d+)*|#[^/]*)$/, '')])) {
      const expanded = form === '~' ? HOME : form.startsWith('~/') ? path.join(HOME, form.slice(2)) : form;
      const absolute = path.isAbsolute(expanded);
      const find = async (tries) => {
        for (const p of new Set(tries)) {
          try {
            const st = await fsp.stat(p);
            return { index, path: p, kind: st.isDirectory() ? 'dir' : MD_EXT.test(p) ? 'md' : 'file' };
          } catch {}
        }
        return null;
      };
      let found = await find(absolute ? [expanded] : bases.map((b) => path.resolve(b, expanded)));
      if (!found && !absolute) found = await find((others ||= await chatFolders(t)).map((b) => path.resolve(b, expanded)));
      if (found) return found;
    }
  }
  return null;
}

async function api(req, res, url) {
  const route = url.pathname.slice(5);
  const body = req.method === 'POST' ? await readBody(req) : {};
  switch (route) {
    case 'sessions':
      return send(res, 200, sidebarData(url.searchParams.get('automated') === '1', url.searchParams.get('hidden') === '1', url.searchParams.get('sort') === 'created'));
    case 'terms':
      return send(res, 200, { terms: termList(), external: externalLive() });
    case 'state': {
      const fresh = state.seenVersion === VERSION && !PREVIEW_NOTES ? null : whatsNew();
      // Nothing to show for this version, so do not ask again.
      if (!fresh && !PREVIEW_NOTES && state.seenVersion !== VERSION) { state.seenVersion = VERSION; saveState(); }
      return send(res, 200, { prefs: state.prefs, hiddenProjects: state.hiddenProjects, liveChats: state.liveChats || [], version: VERSION, update: updateInfo(), whatsNew: fresh, hasNotes: !!whatsNew(true) });
    }
    case 'whats-new':
      return send(res, 200, whatsNew(true) || {});
    case 'whats-new-seen':
      if (!PREVIEW_NOTES && state.seenVersion !== VERSION) { state.seenVersion = VERSION; saveState(); }
      return send(res, 200, { ok: true });
    case 'prefs': {
      const wasOff = state.prefs.updateCheck === false;
      state.prefs = { ...state.prefs, ...body };
      saveState();
      if (wasOff && state.prefs.updateCheck !== false) checkForUpdate();
      return send(res, 200, { ok: true });
    }
    case 'open': {
      const { sessionId, fork, force, mkdir, cols, rows, theme } = body;
      if (sessionId && !isChatId(sessionId)) return send(res, 400, { error: 'bad session id' });
      // A chat resumes in the harness that wrote it; a new one starts in the list the sidebar shows.
      const row = sessionId ? index.get(sessionId) : null;
      const harness = row ? harnessOf(row) : sessionId ? 'claude' : String(body.harness || 'claude');
      if (!Object.hasOwn(HARNESSES, harness) || !HARNESSES[harness].bin) return send(res, 200, { error: 'That command-line tool is not installed.' });
      if (sessionId && !row && !UUID.test(sessionId)) return send(res, 200, { error: 'This chat no longer exists.' });
      const already = !fork && [...terms.values()].find((t) => t.sessionId === sessionId && sessionId);
      if (already) return send(res, 200, { termId: already.termId, sessionId: already.sessionId, pid: already.pid, kind: already.kind, theme: already.theme, project: projectOf(already.cwd).path, cwd: already.cwd });
      const cwd = sessionId ? (cwdForSession(sessionId) || body.cwd) : body.cwd;
      if (!cwd || !path.isAbsolute(cwd)) return send(res, 400, { error: 'no folder for this chat' });
      if (!fs.existsSync(cwd)) {
        if (!mkdir) return send(res, 200, { missingCwd: cwd });
        fs.mkdirSync(cwd, { recursive: true });
      }
      const check = sessionId && !fork && !force;
      const ext = check && harness === 'claude' ? registry.get(sessionId) : null;
      if (ext) return send(res, 200, { conflict: { where: whereLabel(ext.entrypoint), pid: ext.pid, status: ext.status } });
      const held = check && harness !== 'claude' ? await heldElsewhere(row) : null;
      if (held) return send(res, 200, { conflict: held });
      const t = startTerm({ harness, sessionId, cwd, fork, cols, rows, theme });
      // Anything opened here stays in the sidebar, whatever kind of run started it.
      const mark = [t.sessionId, sessionId].find(isChatId);
      if (mark && !state.opened?.[mark]) { (state.opened ||= {})[mark] = 1; saveState(); }
      return send(res, 200, { termId: t.termId, sessionId: t.sessionId, pid: t.pid, kind: t.kind, theme: t.theme, project: projectOf(t.cwd).path, cwd: t.cwd });
    }
    case 'shell': {
      // `update` opens the shell in Panecake's own folder with the update command
      // typed but not run, so the user sees it and presses Return themselves.
      const { cols, rows } = body;
      const cwd = body.update ? ROOT : body.cwd;
      if (body.update && !IS_GIT) return send(res, 200, { error: 'This copy of Panecake was not installed with git clone, so it cannot update itself. Download the new release from GitHub instead.' });
      if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) return send(res, 200, { error: `Folder not found: ${cwd}` });
      const t = startShell({ cwd, cols, rows });
      if (body.update) t.proc.write(UPDATE_CMD);
      return send(res, 200, { termId: t.termId, pid: t.pid, cwd: t.cwd, kind: t.kind, project: projectOf(cwd).path, startedAt: t.startedAt });
    }
    case 'phone': {
      // GET says how things stand; POST turns it on or off, or replaces the link.
      if (typeof body.on === 'boolean') {
        if (body.on && !HARNESSES.freehand.bin) return send(res, 200, { error: 'Freehand is not installed.' });
        state.phone = body.on;
        saveState();
        if (body.on) await phone.start(); else phone.stop();
      }
      if (body.renew) phone.renew();
      return send(res, 200, await phone.info());
    }
    case 'phone-take': {
      const t = terms.get(body.termId);
      if (t) phone.takeBack(t);
      return send(res, 200, { ok: true });
    }
    case 'close': {
      const t = terms.get(body.termId);
      if (t) t.proc.kill();
      return send(res, 200, { ok: true });
    }
    case 'rename':
      if (!isChatId(body.id)) return send(res, 400, {});
      if (body.title) state.titles[body.id] = String(body.title).slice(0, 200); else delete state.titles[body.id];
      saveState(); announceChanged();
      return send(res, 200, { ok: true });
    case 'hide':
      if (!isChatId(body.id)) return send(res, 400, {});
      if (body.hidden) state.hidden[body.id] = 1; else delete state.hidden[body.id];
      // Pinned chats always show, so hiding one unpins it.
      if (body.hidden) state.pinned = (state.pinned || []).filter((id) => id !== body.id);
      saveState(); announceChanged();
      return send(res, 200, { ok: true });
    case 'pins': {
      // The whole list in the user's order. Ids without a transcript are kept, since
      // the list can arrive while chats are still being indexed.
      if (!Array.isArray(body.ids)) return send(res, 400, {});
      state.pinned = [...new Set(body.ids.filter(isChatId))].slice(0, 500);
      for (const id of state.pinned) delete state.hidden[id];
      saveState(); announceChanged();
      return send(res, 200, { ok: true });
    }
    case 'pin-projects': {
      // Project folders in the user's order, kept even before their chats are indexed.
      if (!Array.isArray(body.paths)) return send(res, 400, {});
      const ok = (p) => typeof p === 'string' && p.length < 4096 && path.isAbsolute(p);
      state.pinnedProjects = [...new Set(body.paths.filter(ok))].slice(0, 200);
      for (const p of state.pinnedProjects) delete state.hiddenProjects[p];
      saveState(); announceChanged();
      return send(res, 200, { ok: true });
    }
    case 'hide-project':
      if (body.hidden) state.hiddenProjects[body.path] = 1; else delete state.hiddenProjects[body.path];
      // A pinned project always shows, so hiding one unpins it.
      if (body.hidden) state.pinnedProjects = (state.pinnedProjects || []).filter((p) => p !== body.path);
      saveState(); announceChanged();
      return send(res, 200, { ok: true });
    case 'search': {
      const q = url.searchParams.get('q') || '';
      return send(res, 200, { ids: q.length >= 2 ? await searchContent(q) : [] });
    }
    case 'pick-folder': {
      const { stdout, err } = await run('/usr/bin/osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose a folder for the new chat")']);
      return send(res, 200, { path: err ? null : stdout.trim().replace(/\/$/, '') });
    }
    case 'reveal': {
      // Paths can come from terminal output, so nothing here may launch. A plain
      // folder opens; a file, or a folder with an extension such as Foo.app, is only
      // selected in Finder.
      let st;
      try { st = await fsp.stat(body.path); } catch { return send(res, 200, { error: 'not found' }); }
      const plainFolder = st.isDirectory() && !path.extname(body.path);
      await run('/usr/bin/open', plainFolder ? [body.path] : ['-R', body.path]);
      return send(res, 200, { ok: true });
    }
    case 'resolve-path': {
      const t = terms.get(body.termId);
      const candidates = Array.isArray(body.candidates) ? body.candidates.slice(0, 16) : [];
      return send(res, 200, { match: await resolvePath(t, candidates) });
    }
    case 'md': {
      if (!MD_EXT.test(body.path || '')) return send(res, 400, { error: 'not a markdown file' });
      let st;
      try { st = await fsp.stat(body.path); } catch { return send(res, 200, { missing: true }); }
      if (st.size > 5 * 1024 * 1024) return send(res, 200, { error: 'File is too large to preview (over 5 MB).' });
      if (body.since === st.mtimeMs) return send(res, 200, { unchanged: true });
      return send(res, 200, { mtime: st.mtimeMs, text: await fsp.readFile(body.path, 'utf8') });
    }
    case 'open-terminal': {
      if (!isChatId(body.sessionId)) return send(res, 400, {});
      const cwd = cwdForSession(body.sessionId);
      if (!cwd || !fs.existsSync(cwd)) return send(res, 200, { error: 'folder not found' });
      const h = HARNESSES[harnessOf(index.get(body.sessionId))];
      const cmd = `cd ${shq(cwd)} && ${[h.bin, ...h.resume(body.sessionId)].map(shq).join(' ')}`;
      const { err } = await run('/usr/bin/osascript', ['-e', `tell application "Terminal" to do script ${asq(cmd)}`, '-e', 'tell application "Terminal" to activate']);
      return send(res, 200, { error: err ? err.message : null });
    }
    case 'clipboard': {
      const pb = spawn('/usr/bin/pbcopy', [], { env: ENV });
      pb.stdin.end(String(body.text ?? ''));
      return send(res, 200, { ok: true });
    }
    case 'clipboard-files':
      return send(res, 200, { paths: await clipboardFiles() });
    case 'open-url': {
      // Links come from terminal output, so only web links open directly.
      // A file link is revealed in Finder rather than launched.
      let u;
      try { u = new URL(body.url); } catch { return send(res, 400, {}); }
      if (u.protocol === 'http:' || u.protocol === 'https:') await run('/usr/bin/open', [u.href]);
      else if (u.protocol === 'file:') await run('/usr/bin/open', ['-R', decodeURIComponent(u.pathname)]);
      return send(res, 200, { ok: true });
    }
    default:
      return send(res, 404, { error: 'not found' });
  }
}

const server = http.createServer(async (req, res) => {
  if (!hostOk(req)) { res.writeHead(403); return res.end(); }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      if (!tokenEq(req.headers['x-panecake-token'])) return send(res, 403, { error: 'forbidden' });
      return await api(req, res, url);
    }
    if (url.pathname === '/local-image') {
      // Images inside a Markdown preview. Image types only, behind the launch token.
      const p = url.searchParams.get('path') || '';
      const mime = IMAGE_MIME[path.extname(p).toLowerCase()];
      if (!tokenEq(url.searchParams.get('token')) || !mime || !path.isAbsolute(p)) { res.writeHead(403); return res.end(); }
      const data = await fsp.readFile(p);
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      return res.end(data);
    }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.resolve(ROOT, 'public', rel);
    if (!file.startsWith(path.join(ROOT, 'public') + path.sep)) { res.writeHead(403); return res.end(); }
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; frame-ancestors 'none'",
    });
    res.end(data);
  } catch (e) {
    if (e.code === 'ENOENT') { res.writeHead(404); return res.end(); }
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

// The socket can type into a shell-capable process, so it requires the launch
// token and an exact Origin match. Other sites cannot connect to it.
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (!hostOk(req) || req.headers.origin !== `http://127.0.0.1:${PORT}` || !tokenEq(url.searchParams.get('token'))) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      const t = terms.get(m.id);
      if (m.t === 'input' && t) t.proc.write(m.d);
      else if (m.t === 'palette') { if (/^(dark|dim|light)$/.test(m.name)) appPalette = m.name; }
      else if (m.t === 'resize' && t && !t.holder && m.cols > 1 && m.rows > 1) { // a phone holding it decides
        try { t.proc.resize(m.cols, m.rows); } catch {}
      } else if (m.t === 'visible') {
        visibleTerms = new Set(m.ids || []);
        for (const id of visibleTerms) { const v = terms.get(id); if (v) v.lastViewed = Date.now(); }
      } else if (m.t === 'replay' && t) {
        ws.send(JSON.stringify({ t: 'replay', id: t.termId, d: t.chunks.join('') }));
      }
    });
  });
});

function shutdown() {
  shuttingDown = true;
  // A save still waiting on its timer would be lost when the process exits.
  if (saveTimer) {
    clearTimeout(saveTimer);
    try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 1)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); } catch {}
  }
  phone.stop();
  for (const t of terms.values()) { try { t.proc.kill(); } catch {} }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
if (process.env.PANECAKE_PARENT) {
  process.stdin.resume();
  process.stdin.on('end', shutdown);
}

server.listen(Number(process.env.PANECAKE_PORT) || 0, '127.0.0.1', async () => {
  PORT = server.address().port;
  console.log(`PANECAKE_READY http://127.0.0.1:${PORT}/#${TOKEN}`);
  watchProjects();
  setInterval(tickLive, 1000);
  setInterval(() => fullScan().catch(() => {}), 5 * 60 * 1000);
  setTimeout(checkForUpdate, 5000);
  if (state.phone && HARNESSES.freehand.bin) phone.start();
  setInterval(checkForUpdate, 12 * 60 * 60 * 1000);
  await readRegistry();
  fullScan().catch((e) => { console.error(e); indexReady = true; announceChanged(); });
});
