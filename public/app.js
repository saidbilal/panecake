// Panecake client: sidebar plus one xterm.js terminal per live chat process or shell.
'use strict';
const TOKEN = location.hash.slice(1);
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const api = async (route, body) => {
  const r = await fetch('/api/' + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-panecake-token': TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
};
const native = (msg) => { try { window.webkit?.messageHandlers?.panecake?.postMessage(msg); } catch {} };

const PREF_DEFAULTS = {
  theme: 'dark', uiFontSize: 13.5, fontSize: 13.5, lineHeight: 1.3, fontFamily: 'system', optionMeta: false, showAutomated: false, showHidden: false, sortBy: 'created',
  harness: 'claude', maxLive: 10, sounds: true, updateCheck: true, skipUpdate: null, sidebarWidth: 300, sidebarHidden: false, collapsed: {}, expanded: {}, folds: {}, lastSession: null, layout: null, lastCwd: null,
};
const FONTS = {
  system: 'ui-monospace, "SF Mono", Menlo, monospace',
  menlo: 'Menlo, monospace',
  jetbrains: '"JetBrains Mono", ui-monospace, Menlo, monospace',
  fira: '"Fira Code", ui-monospace, Menlo, monospace',
  plex: '"IBM Plex Mono", ui-monospace, Menlo, monospace',
};
// A chat started in Dim writes its text in white and brightWhite, so on Light those two
// are dark. Only for such chats: in a shell, white text on black has to stay white.
const DIM_CHAT_ON_LIGHT = { ...TERM_THEMES.light, white: '#55544f', brightWhite: '#1f1f1d' };
const FIND_DECORS = {
  dark: {
    matchBackground: '#5c4d24', matchBorder: '#7a6630', matchOverviewRuler: '#e0b050',
    activeMatchBackground: '#d97757', activeMatchBorder: '#f0a080', activeMatchColorOverviewRuler: '#d97757',
  },
  light: {
    matchBackground: '#f3e1a6', matchBorder: '#d9bd62', matchOverviewRuler: '#c48a12',
    activeMatchBackground: '#e8a487', activeMatchBorder: '#c2603f', activeMatchColorOverviewRuler: '#c2603f',
  },
};
const systemDark = matchMedia('(prefers-color-scheme: dark)');
// 'system' follows macOS; anything else is taken as chosen.
// activeTheme is the family (light or dark, so Dim counts as dark); palette is the exact one.
const activeTheme = () => (prefs.theme === 'system' ? (systemDark.matches ? 'dark' : 'light') : prefs.theme === 'light' ? 'light' : 'dark');
const palette = () => (prefs.theme === 'dim' ? 'dim' : activeTheme());
// A running chat keeps the Claude Code theme it was started with (t.theme). The ANSI
// themes take every color from the palette, so those chats are recolored in full: the
// palette above plus the box rules in style.css. The others send fixed colors. When one
// is shown on the opposite background, xterm shifts its text until it is readable, and
// its boxes keep their color until the chat is reopened.
function themeTerm(t) {
  const chat = t.kind === 'claude' ? t.theme || '' : '';
  const ansi = chat.endsWith('-ansi');
  const light = activeTheme() === 'light';
  const offTheme = !!chat && !ansi && chat.startsWith('light') !== light;
  t.term.options.theme = light && chat === 'dark-ansi' ? DIM_CHAT_ON_LIGHT : TERM_THEMES[palette()];
  t.term.options.minimumContrastRatio = offTheme ? 4.5 : 1;
  t.host.classList.toggle('dark-ansi', chat === 'dark-ansi');
  t.host.classList.toggle('light-ansi', chat === 'light-ansi');
  t.host.classList.toggle('off-theme', offTheme);
}
let prefs = { ...PREF_DEFAULTS };
let prefTimer;
function savePrefs(patch) {
  Object.assign(prefs, patch);
  clearTimeout(prefTimer);
  prefTimer = setTimeout(() => api('prefs', prefs), 250);
}

const terms = new Map(); // termId -> client terminal
// What the server lists, plus `projects` and `hiddenAutomated` for the harness the sidebar shows (see pickList).
let data = { projects: [], ready: false, hiddenAutomated: 0 };
let external = {};
let currentTerm = null; // terminal in the active pane
let currentSession = null; // chat in the active pane, whether or not a process is live
let unread = new Set();
let history = [];
let histPos = -1;
let contentHits = null;
let visibleRows = [];
let cursorId = null;

// ---------- socket ----------
let ws;
let connectedResolve;
const connected = new Promise((r) => { connectedResolve = r; });
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws?token=${TOKEN}`);
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'out') terms.get(m.id)?.term.write(m.d);
    else if (m.t === 'replay') replayInto(m.id, m.d);
    else if (m.t === 'exit') onExit(m);
    else if (m.t === 'live') onLive(m);
    else if (m.t === 'changed') scheduleRefresh();
    else if (m.t === 'update') showUpdate(m.update);
  };
  ws.onclose = () => setTimeout(connect, 1000);
  ws.onopen = async () => {
    const live = await api('terms');
    for (const t of live.terms) if (!terms.has(t.termId)) { createTerm(t.termId, t); wsSend({ t: 'replay', id: t.termId }); }
    onLive(live);
    sendVisible();
    wsSend({ t: 'palette', name: palette() });
    connectedResolve?.();
  };
}
const wsSend = (o) => { if (ws?.readyState === 1) ws.send(JSON.stringify(o)); };
const sendInput = (id, d) => wsSend({ t: 'input', id, d });

// ---------- terminals ----------
function createTerm(termId, info) {
  const host = el('div', 'termhost');
  const box = el('div', 'fitbox');
  host.append(box);
  $('terms').append(host);
  let t;
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: false,
    fontFamily: FONTS[prefs.fontFamily] || FONTS.system,
    fontSize: prefs.fontSize,
    lineHeight: prefs.lineHeight,
    scrollback: 20000,
    macOptionIsMeta: !!prefs.optionMeta,
    macOptionClickForcesSelection: true,
    rightClickSelectsWord: false,
    drawBoldTextInBrightColors: false,
    minimumContrastRatio: 1,
    theme: TERM_THEMES[palette()],
    // Links written with terminal hyperlink codes follow the same Cmd+click rule. xterm
    // says which one the pointer is on, and the line under it is drawn here (see style.css).
    linkHandler: {
      activate: (e, uri) => { if (e.metaKey) openUri(uri, t); },
      hover: (e, uri, range) => setOscLink(t, { uri, range }),
      leave: () => setOscLink(t, null),
      allowNonHttpProtocols: true,
    },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon.SearchAddon({ highlightLimit: 2000 });
  term.loadAddon(search);
  search.onDidChangeResults((r) => { if (find?.termId === termId) showFindCount(r.resultIndex, r.resultCount); });
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';
  t = { termId, term, fit, search, host, box, sessionId: info.sessionId || null, cwd: info.cwd, pid: info.pid, status: info.status, kind: info.kind || 'claude', project: info.project, label: info.label || null, startedAt: info.startedAt || Date.now(), theme: info.theme, phone: info.phone || null, muted: false, opened: false };
  themeTerm(t);
  terms.set(termId, t);

  term.onData((d) => {
    if (t.muted) return;
    sendInput(termId, d);
    if (curTab.stepped && activePane.termId === termId) curTab.stepped = false; // typed in, so it stays
  });
  term.onBinary((d) => { if (!t.muted) sendInput(termId, d); });
  term.attachCustomKeyEventHandler((e) => handleTermKey(e, t));

  // The TUI copies its own selections with OSC 52, which needs a clipboard bridge.
  term.parser.registerOscHandler(52, (payload) => {
    const b64 = payload.split(';')[1];
    if (b64 && b64 !== '?') {
      try {
        const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        api('clipboard', { text });
      } catch {}
    }
    return true;
  });
  return t;
}

function ensureOpened(t) {
  if (t.opened) return;
  t.term.open(t.box);
  t.opened = true;
  setPhone(t, t.phone);
  setupLinks(t);
  // Plain text uses the terminal's normal paste. Copied files and copied images both show
  // up here as files, without a path, so the server is asked which it is.
  t.box.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    if (!items.some((i) => i.kind === 'file')) return;
    e.preventDefault();
    e.stopPropagation();
    const text = e.clipboardData.getData('text/plain');
    const image = items.some((i) => i.type.startsWith('image/'));
    pasteFiles(t, () => { if (text) t.term.paste(text); else if (image) sendInput(t.termId, '\x16'); });
  }, true);
}

// Pastes the paths of the files copied in Finder. With none on the clipboard, `otherwise`
// runs: an image goes to the CLI's own paste shortcut (Ctrl+V), which reads the clipboard
// itself. For a copied file that shortcut would only find Finder's icon of it.
async function pasteFiles(t, otherwise) {
  let paths = [];
  try { paths = (await api('clipboard-files')).paths || []; } catch {}
  if (paths.length) pastePaths(t, paths); else otherwise();
}

function pastePaths(t, paths) {
  // A control character in a file name would act as a key press.
  const quoted = paths.filter((p) => !/[\x00-\x1f\x7f]/.test(p))
    .map((p) => (/[^\w@%+=:,./-]/.test(p) ? `'${p.replace(/'/g, `'\\''`)}'` : p)).join(' ');
  if (quoted) t.term.paste(quoted + ' ');
}

function replayInto(id, d) {
  const t = terms.get(id);
  if (!t) return;
  // Replayed output would make the terminal re-answer old queries as if typed.
  t.muted = true;
  if (!t.opened) ensureOpened(t);
  t.term.write(d, () => {
    t.muted = false;
    fitTerm(t, true);
  });
}

// A chat open on a phone is drawn at the phone's size, and this terminal follows it, with a
// button to take it back. Without a size, the chat fits its pane again.
function setPhone(t, size) {
  const had = t.phone;
  t.phone = size || null;
  t.host.classList.toggle('on-phone', !!size);
  if (size) {
    t.term.resize(size.cols, size.rows);
    if (!t.phoneBar) {
      t.phoneBar = el('div', 'phone-bar', 'On your phone');
      const b = el('button', 'btn', 'Use it here');
      b.onclick = () => { api('phone-take', { termId: t.termId }); t.term.focus(); };
      t.phoneBar.append(b);
    }
    t.host.append(t.phoneBar);
  } else {
    t.phoneBar?.remove();
    if (had) fitTerm(t, true);
  }
}

function fitTerm(t, nudge) {
  if (t.phone || !t.opened || !t.host.classList.contains('show')) return;
  try {
    t.fit.fit();
    const { cols, rows } = t.term;
    if (nudge) wsSend({ t: 'resize', id: t.termId, cols, rows: Math.max(2, rows - 1) });
    wsSend({ t: 'resize', id: t.termId, cols, rows });
  } catch {}
}

// ---------- grid ----------
// The right side is a tree of splits whose leaves are panes. A pane shows one
// terminal, or a notice or placeholder. Terminals not in a pane keep running.
// Each tab holds its own tree. `activePane` belongs to the tab on screen; other
// tabs remember theirs in `tab.active`.
let nextPaneId = 1;
// `lazy` marks a chat pane in a background tab whose process starts when the tab is shown.
const newLeaf = () => ({ type: 'leaf', id: nextPaneId++, termId: null, sessionId: null, notice: null, ended: null, mdPath: null, lazy: false });
const isEmptyPane = (p) => !p.termId && !p.notice && !p.ended && !p.mdPath;
const CONTENT_KEYS = ['termId', 'sessionId', 'notice', 'ended', 'mdPath', 'lazy'];
let nextTabId = 1;
const newTab = (root = newLeaf()) => ({ id: nextTabId++, root, active: null });
let tabs = [newTab()];
let curTab = tabs[0];
let activePane = curTab.root;

const leaves = (n = curTab.root) => (n.type === 'leaf' ? [n] : [...leaves(n.a), ...leaves(n.b)]);
const everyLeaf = () => tabs.flatMap((t) => leaves(t.root));
const tabOf = (p) => tabs.find((t) => leaves(t.root).includes(p));
function parentOf(target, n = curTab.root) {
  if (n.type === 'leaf') return null;
  if (n.a === target || n.b === target) return n;
  return parentOf(target, n.a) || parentOf(target, n.b);
}
function replaceNode(target, node, parent) {
  if (!parent) { const tab = tabs.find((t) => t.root === target); if (tab) tab.root = node; }
  else if (parent.a === target) parent.a = node;
  else parent.b = node;
}
// These look across every tab. The `visible` ones only see the tab on screen.
const paneShowingTerm = (termId) => everyLeaf().find((p) => p.termId === termId);
const paneShowingChat = (id) => everyLeaf().find((p) => p.sessionId === id);
const visiblePaneForTerm = (termId) => leaves().find((p) => p.termId === termId);
const isAttached = (p) => everyLeaf().includes(p);

function splitLeaf(target, zone) {
  const fresh = newLeaf();
  const parent = parentOf(target, tabOf(target)?.root);
  const mk = (dir, a, b) => ({ type: 'split', dir, ratio: 0.5, a, b });
  const nodes = {
    left: () => mk('h', fresh, target),
    right: () => mk('h', target, fresh),
    top: () => mk('v', fresh, target),
    bottom: () => mk('v', target, fresh),
    // A corner gives the new item a quarter and leaves an empty slot beside it.
    tl: () => mk('h', mk('v', fresh, newLeaf()), target),
    bl: () => mk('h', mk('v', newLeaf(), fresh), target),
    tr: () => mk('h', target, mk('v', fresh, newLeaf())),
    br: () => mk('h', target, mk('v', newLeaf(), fresh)),
  };
  replaceNode(target, nodes[zone](), parent);
  return fresh;
}

function clearPane(p) { for (const k of CONTENT_KEYS) p[k] = null; }

// Takes a pane out of its tab's grid. A tab's last pane stays and simply empties.
function removeLeaf(p) {
  const tab = tabOf(p);
  if (!tab) return null;
  const parent = parentOf(p, tab.root);
  if (!parent) { clearPane(p); return tab; }
  const sibling = parent.a === p ? parent.b : parent.a;
  replaceNode(parent, sibling, parentOf(parent, tab.root));
  if (activePane === p) activePane = leaves(sibling)[0];
  if (tab.active === p) tab.active = leaves(sibling)[0];
  return tab;
}

// ---------- tabs ----------
const isEmptyTab = (tab) => tab.root.type === 'leaf' && isEmptyPane(tab.root);

// Makes a tab current without drawing it; callers render afterwards.
function switchTab(tab) {
  if (!tab || tab === curTab) return;
  curTab.active = activePane;
  curTab = tab;
  activePane = tab.active && leaves().includes(tab.active) ? tab.active : leaves()[0];
}

function showTab(tab, focus = true) {
  switchTab(tab);
  // Whatever the tab shows is now seen.
  for (const p of leaves()) { if (p.sessionId) unread.delete(p.sessionId); if (p.termId) unread.delete('term:' + p.termId); }
  renderGrid();
  setActive(activePane, focus);
}

// A tab whose content was moved out is no longer needed, unless it is the one on screen.
function dropEmptied(touched) {
  const before = tabs.length;
  tabs = tabs.filter((t) => t === curTab || !touched.has(t) || !isEmptyTab(t));
  if (tabs.length !== before) renderTabs();
}

function addTab(tab = newTab()) {
  tabs.push(tab);
  return tab;
}

function closeTab(tab) {
  if (tabs.length < 2) return;
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  tabs.splice(i, 1);
  if (tab === curTab) {
    curTab = tabs[Math.min(i, tabs.length - 1)];
    activePane = curTab.active && leaves().includes(curTab.active) ? curTab.active : leaves()[0];
    showTab(curTab);
  } else renderGrid();
}

// Closes every tab except `keep`. With no `keep`, one empty tab is left.
function closeTabs(keep = newTab()) {
  tabs = [keep];
  if (keep === curTab) renderGrid();
  else showTab(keep);
}

// Where a chat or terminal that is not open in any tab goes: its own new tab,
// or the tab on screen when that one is still empty.
function freshPane() {
  if (isEmptyTab(curTab)) return curTab.root;
  return addTab().root;
}

function stepTab(dir) {
  if (tabs.length < 2) return;
  showTab(tabs[(tabs.indexOf(curTab) + dir + tabs.length) % tabs.length]);
}

// Where something dropped on a tab goes: an empty pane if there is one, otherwise
// half of the largest pane, split along its longer side. Four drops make a 2x2 grid.
function slotIn(tab) {
  const all = leaves(tab.root);
  const empty = all.find(isEmptyPane);
  if (empty) return empty;
  let best = null;
  const walk = (n, w, h) => {
    if (n.type === 'leaf') { if (!best || w * h > best.w * best.h + 1) best = { n, w, h }; return; }
    if (n.dir === 'h') { walk(n.a, w * n.ratio, h); walk(n.b, w * (1 - n.ratio), h); }
    else { walk(n.a, w, h * n.ratio); walk(n.b, w, h * (1 - n.ratio)); }
  };
  walk(tab.root, $('stage').clientWidth || 1200, $('stage').clientHeight || 800);
  return splitLeaf(best.n, best.w >= best.h * 1.1 ? 'right' : 'bottom');
}

function tabLead(tab) {
  const all = leaves(tab.root);
  return all.find((p) => !isEmptyPane(p)) || all[0];
}

function tabStatus(tab) {
  const ps = leaves(tab.root);
  const ts = ps.map((p) => terms.get(p.termId)).filter((t) => t && t.kind !== 'shell');
  if (ts.some((t) => t.status === 'busy' || t.status === 'starting')) return el('span', 'spin');
  if (ts.some((t) => t.status === 'waiting')) return el('span', 'dot waiting');
  if (tab !== curTab && ps.some((p) => (p.sessionId && unread.has(p.sessionId)) || (p.termId && unread.has('term:' + p.termId)))) return el('span', 'dot unread');
  return null;
}

function tabEl(tab) {
  if (tab.el) return tab.el;
  const n = el('div', 'tab');
  n.tab = tab;
  n.onclick = () => showTab(tab);
  n.addEventListener('mousedown', (e) => { if (tabs.length > 1) beginDrag(e, { type: 'tab', tab, title: n.querySelector('.tab-label')?.textContent || 'Tab' }); });
  n.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(tab); });
  n.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: 'New tab', fn: () => showTab(addTab()) },
      ...(tabs.length > 1 ? [
        '-',
        { label: 'Close tab', fn: () => closeTab(tab) },
        { label: 'Close other tabs', fn: () => closeTabs(tab) },
        { label: 'Close all tabs', fn: () => closeTabs() },
      ] : []),
    ]);
  };
  tab.el = n;
  return n;
}

function renderTabs() {
  const bar = $('tabbar');
  // With one tab the strip stays out of the way, and floats in only while dragging.
  const dragging = !!drag && drag.payload.type !== 'tab';
  bar.hidden = tabs.length < 2 && !dragging;
  bar.classList.toggle('overlay', tabs.length < 2);
  if (bar.hidden) return;
  const items = [];
  for (const tab of tabs) {
    const n = tabEl(tab);
    const filled = leaves(tab.root).filter((p) => !isEmptyPane(p));
    const lead = tabLead(tab);
    const label = isEmptyPane(lead) ? 'New tab' : paneTitle(lead);
    const status = tabStatus(tab);
    const closable = tabs.length > 1;
    n.classList.toggle('active', tab === curTab);
    n.title = filled.map(paneTitle).join('\n');
    // Rebuilt only when something shows a change, so a click in progress is not lost.
    const sig = [label, filled.length, status?.className, closable].join('|');
    if (n.sig !== sig) {
      n.sig = sig;
      const parts = [];
      if (status) { const s = el('span', 'status'); s.append(status); parts.push(s); }
      parts.push(el('span', 'tab-label', label));
      if (filled.length > 1) parts.push(el('span', 'tab-count', String(filled.length)));
      if (closable) {
        const x = el('button', 'tab-close');
        x.title = 'Close tab. Its chats keep running and stay in the sidebar.';
        x.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
        x.onclick = (e) => { e.stopPropagation(); closeTab(tab); };
        x.onmousedown = (e) => e.stopPropagation();
        parts.push(x);
      }
      n.replaceChildren(...parts);
    }
    items.push(n);
  }
  if (dragging) items.push($('tab-slot') || Object.assign(el('div', 'tab-slot', 'New tab'), { id: 'tab-slot' }));
  else {
    let plus = $('tab-new');
    if (!plus) {
      plus = el('button', 'icon tab-new');
      plus.id = 'tab-new';
      plus.title = 'New tab (⌘T)';
      plus.innerHTML = '<svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></svg>';
      plus.onclick = () => showTab(addTab());
    }
    items.push(plus);
  }
  // Only reorder the strip when the set or order of tabs changed.
  if (items.length !== bar.children.length || items.some((n, i) => bar.children[i] !== n)) bar.replaceChildren(...items);
}

// A short glow around a pane, so the eye finds it after a jump.
function flashPane(p) {
  if (!p?.el || !p.el.isConnected) return;
  if (!p.ring) p.ring = el('div', 'pane-ring');
  if (p.ring.parentNode !== p.el) p.el.append(p.ring);
  for (const a of p.ring.getAnimations?.() || []) a.cancel();
  p.ring.animate?.([
    { opacity: 0, easing: 'cubic-bezier(.2,.7,.3,1)' },
    { opacity: 1, offset: 0.28, easing: 'cubic-bezier(.45,0,.55,1)' },
    { opacity: 0 },
  ], { duration: 600 });
}

function ensurePaneEls(p) {
  if (p.el) return;
  p.el = el('div', 'pane');
  p.head = el('div', 'pane-head');
  p.titleEl = el('span', 'pane-title');
  const x = el('button', 'icon');
  x.title = 'Remove from grid (⌘W). It keeps running and stays in the sidebar.';
  x.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  x.onclick = (e) => { e.stopPropagation(); closePane(p); };
  x.onmousedown = (e) => e.stopPropagation();
  p.head.append(p.titleEl, x);
  p.head.addEventListener('mousedown', (e) => {
    if (leaves().length > 1) beginDrag(e, { type: 'pane', pane: p, title: paneTitle(p) });
  });
  p.stage = el('div', 'pane-stage');
  p.stage.pane = p;
  p.el.append(p.head, p.stage);
  p.el.addEventListener('mousedown', () => { if (activePane !== p) setActive(p, false); }, true);
  p.el.addEventListener('focusin', () => { if (activePane !== p) setActive(p, false); });
  stageObserver.observe(p.stage);
}

const stageObserver = new ResizeObserver((entries) => {
  for (const en of entries) {
    const p = en.target.pane;
    clearTimeout(p.fitTimer);
    p.fitTimer = setTimeout(() => { const t = terms.get(p.termId); if (t) fitTerm(t); }, 40);
  }
});

function paneTitle(p) {
  if (p.mdPath) return baseName(p.mdPath);
  const t = terms.get(p.termId);
  if (t?.kind === 'shell') return shellTitle(t);
  const row = p.sessionId ? findRow(p.sessionId) : null;
  if (row) return row.title;
  return t ? 'New session' : 'Empty';
}

function panelFor(p) {
  if (p.notice) {
    const n = el('div', 'panel');
    n.append(el('h2', '', p.notice.title), el('p', '', p.notice.body));
    const btns = el('div', 'btns');
    for (const [label, fn, primary] of p.notice.buttons) {
      const b = el('button', 'btn' + (primary ? ' primary-btn' : ''), label);
      b.onclick = fn;
      btns.append(b);
    }
    n.append(btns);
    return n;
  }
  if (p.mdPath) return mdViewFor(p);
  if (p.termId && terms.has(p.termId)) return null;
  if (p.lazy) return el('div', 'panel'); // its chat is starting
  if (p.ended) {
    const n = el('div', 'panel');
    const row = findRow(p.ended);
    n.append(el('h2', '', row?.title || 'Chat'), el('p', '', 'This chat’s process ended. Resume to continue where it left off.'));
    const b = el('button', 'btn primary-btn', 'Resume');
    b.onclick = () => openSession(p.ended, { pane: p });
    n.append(b);
    return n;
  }
  const n = el('div', 'panel');
  if (leaves().length > 1) {
    n.append(el('p', 'drop-hint', 'Drag a chat here'));
    return n;
  }
  const clis = (data.harnesses || []).map((h) => h.id);
  n.append(el('h1', '', 'Panecake'), el('p', '', `Pick a chat on the left, or start a new one. Every chat runs the real ${clis.length > 1 ? `${clis.slice(0, -1).join(', ')} or ${clis.at(-1)}` : 'claude'} CLI.`));
  const keys = el('dl', 'keys');
  for (const [k, v] of [
    ['⌘N', 'New chat'], ['⌘J', 'New terminal in the active folder'], ['⌘K', 'Search chats'], ['⌘F', 'Find in this pane'],
    ['Drag a chat', 'Onto this area to build a grid, or to the top edge for a new tab'], ['⌘T', 'New tab'], ['⌘1–9 ⌘⇧[ ⌘⇧]', 'Switch tabs'],
    ['⌘⌥↑ ⌘⌥↓', 'Previous or next chat in the sidebar'],
    ['⌘+click', 'A path or link in a terminal: Finder, browser, or .md preview'], ['⌘⌥← ⌘⌥→', 'Move between panes'], ['⌘[ ⌘]', 'Back or forward through what you opened'], ['⌘B', 'Toggle sidebar'],
  ]) keys.append(el('dt', '', k), el('dd', '', v));
  n.append(keys);
  return n;
}

function renderPane(p) {
  ensurePaneEls(p);
  p.titleEl.textContent = paneTitle(p);
  p.el.classList.toggle('active', p === activePane);
  const t = terms.get(p.termId);
  const panel = panelFor(p);
  // Leaving a kept element in place preserves its scroll position.
  for (const c of [...p.stage.children]) if (c !== t?.host && c !== panel && c !== find?.bar) c.remove();
  if (t) {
    if (t.host.parentNode !== p.stage) p.stage.append(t.host);
    t.host.classList.add('show');
    ensureOpened(t);
  }
  if (panel && panel.parentNode !== p.stage) p.stage.append(panel);
}

function renderGrid() {
  const build = (n) => {
    if (n.type === 'leaf') { ensurePaneEls(n); n.el.style.flex = ''; return n.el; }
    const box = el('div', `split ${n.dir}`);
    const a = build(n.a);
    const b = build(n.b);
    a.style.flex = `${n.ratio} 1 0`;
    b.style.flex = `${1 - n.ratio} 1 0`;
    const div = el('div', 'divider');
    div.addEventListener('mousedown', (e) => beginResize(e, n, box, a, b, div));
    box.append(a, div, b);
    return box;
  };
  const all = leaves();
  document.body.classList.toggle('multi', all.length > 1);
  const shown = new Set(all.map((p) => p.termId).filter(Boolean));
  // Terminals leaving the grid park off-screen so they keep their state.
  for (const t of terms.values()) {
    if (!shown.has(t.termId)) {
      t.host.classList.remove('show');
      if (t.host.parentNode !== $('terms')) $('terms').append(t.host);
    }
  }
  $('grid').replaceChildren(build(curTab.root));
  all.forEach(renderPane);
  if (!all.includes(activePane)) activePane = all[0];
  syncActive();
  sendVisible();
  saveLayout();
  // A find bar only makes sense while its pane still shows the same thing.
  if (find && (!all.includes(find.pane) || find.pane.termId !== find.termId || find.pane.mdPath !== find.mdPath)) closeFind(false);
  requestAnimationFrame(() => { for (const p of leaves()) { const t = terms.get(p.termId); if (t) fitTerm(t); } });
  updateHeader();
  renderTabs();
  renderList();
  wakeLazy();
}

// Chats in a tab start their process the first time the tab is shown.
let waking = Promise.resolve();
function wakeLazy() {
  const jobs = [];
  for (const p of leaves()) {
    if (!p.lazy) continue;
    p.lazy = false;
    if (p.sessionId) jobs.push(openSession(p.sessionId, { pane: p, quiet: true }));
  }
  if (jobs.length) waking = Promise.all(jobs);
}

function sendVisible() { wsSend({ t: 'visible', ids: leaves().map((p) => p.termId).filter(Boolean) }); }

function syncActive() {
  currentTerm = activePane.termId;
  currentSession = activePane.sessionId;
  for (const p of leaves()) p.el?.classList.toggle('active', p === activePane);
}

function activeKey() {
  if (activePane.mdPath) return null;
  if (activePane.sessionId) return activePane.sessionId;
  return activePane.termId ? 'term:' + activePane.termId : null;
}

function setActive(p, focus = true, fromHistory = false) {
  activePane = p;
  syncActive();
  if (p.sessionId) { unread.delete(p.sessionId); savePrefs({ lastSession: p.sessionId }); }
  if (p.termId) unread.delete('term:' + p.termId);
  const key = activeKey();
  if (key && !fromHistory && history[histPos] !== key) {
    history = history.slice(0, histPos + 1);
    history.push(key);
    histPos = history.length - 1;
  }
  const cwd = activeCwd();
  if (cwd && cwd !== prefs.lastCwd) savePrefs({ lastCwd: cwd });
  updateHeader();
  renderList();
  renderSummary();
  if (focus) refocus();
}

// Puts a terminal in a pane. If another pane already shows it, that pane goes away.
// The pane's tab comes to the front unless `quiet` is set, as when a background tab fills in.
function displayIn(p, t, opts = {}) {
  // A pane may also show this chat as ended, with no process behind it. Any tab counts.
  const touched = new Set();
  for (const other of everyLeaf()) {
    if (other === p) continue;
    if (other.termId === t.termId || (t.sessionId && other.sessionId === t.sessionId)) touched.add(removeLeaf(other));
  }
  if (!isAttached(p)) p = activePane;
  p.termId = t.termId;
  p.sessionId = t.sessionId;
  p.notice = null;
  p.ended = null;
  p.mdPath = null;
  p.lazy = false;
  if (opts.quiet) {
    dropEmptied(touched);
    renderGrid();
    if (p === activePane) refocus();
    return;
  }
  switchTab(tabOf(p));
  dropEmptied(touched);
  activePane = p;
  renderGrid();
  setActive(p, true, opts.fromHistory);
  if (opts.flash) flashPane(p);
}

// Brings a pane's tab forward and makes it the active pane.
function focusPane(p, opts = {}) {
  if (tabOf(p) !== curTab) { switchTab(tabOf(p)); activePane = p; renderGrid(); }
  setActive(p, true, opts.fromHistory);
  if (opts.flash) flashPane(p);
}

// Closing a tab's only pane closes the tab, when there is another to fall back on.
function closePane(p) {
  if (leaves().length < 2) { closeTab(curTab); return; }
  removeLeaf(p);
  renderGrid();
  refocus();
}

function serializeLayout(n = curTab.root) {
  if (n.type === 'split') return { d: n.dir, r: n.ratio, a: serializeLayout(n.a), b: serializeLayout(n.b) };
  if (n.mdPath) return { md: n.mdPath };
  const t = terms.get(n.termId);
  return t?.kind === 'shell' ? { t: t.termId } : { s: n.sessionId || null };
}
let layoutTimer;
let layoutRestored = false; // until then the saved layout is still to be read, not replaced
function saveLayout() {
  if (!layoutRestored) return;
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(() => savePrefs({ tabs: { list: tabs.map((t) => serializeLayout(t.root)), active: tabs.indexOf(curTab) } }), 200);
}

// Rebuilds the saved tabs. Slots whose chat is gone or open elsewhere collapse,
// and a tab left with nothing goes away. Only the front tab's chats start now.
// Anything opened while the chats were still being indexed stays, in front.
async function restoreLayout() {
  layoutRestored = true;
  const mine = tabs.filter((t) => !isEmptyTab(t));
  const seen = new Set(everyLeaf().flatMap((p) => (p.sessionId ? ['s:' + p.sessionId] : p.termId ? ['t:' + p.termId] : [])));
  const usable = (n) => {
    if (n.d || n.md) return true;
    const key = n.t ? 't:' + n.t : n.s ? 's:' + n.s : null;
    if (!key || seen.has(key)) return false; // one place per chat or terminal
    const ok = n.t ? terms.has(n.t) : !!(findRow(n.s) || liveTermFor(n.s)) && !external[n.s];
    if (ok) seen.add(key);
    return ok;
  };
  const build = (n) => {
    if (n.d) {
      const a = build(n.a);
      const b = build(n.b);
      if (!a || !b) return a || b;
      return { type: 'split', dir: n.d, ratio: n.r, a, b };
    }
    if (!usable(n)) return null;
    const leaf = newLeaf();
    leaf.want = n;
    return leaf;
  };
  // Layouts saved before tabs existed hold a single tree.
  const old = prefs.layout || (prefs.lastSession ? { s: prefs.lastSession } : null);
  const saved = prefs.tabs?.list?.length ? prefs.tabs : old ? { list: [old], active: 0 } : null;
  const front = saved ? Math.max(0, Math.min(saved.active | 0, saved.list.length - 1)) : 0;
  const built = saved ? saved.list.map((tree, i) => ({ i, root: build(tree) })).filter((b) => b.root) : [];
  if (!built.length) { renderGrid(); return; }
  const restored = built.map((b) => newTab(b.root));
  tabs = [...restored, ...mine];
  if (!mine.length) {
    const pick = built.findIndex((b) => b.i >= front);
    curTab = tabs[pick < 0 ? tabs.length - 1 : pick];
    activePane = leaves()[0];
  }
  for (const tab of restored) {
    for (const leaf of leaves(tab.root)) {
      const w = leaf.want;
      delete leaf.want;
      if (w.md) leaf.mdPath = w.md;
      else if (w.t) { leaf.termId = w.t; leaf.sessionId = terms.get(w.t)?.sessionId || null; }
      else { leaf.sessionId = w.s; leaf.ended = w.s; leaf.lazy = true; }
    }
  }
  renderGrid(); // starts the front tab's chats
  await waking;
  setActive(activePane);
}

// Chats that were running at quit but sat in no pane come back running in the
// background, as they were. Ones open in another app, or never sent a message, stay closed.
async function resumeBackgroundChats(ids) {
  const max = Number(prefs.maxLive) || 10;
  let running = [...terms.values()].filter((t) => t.kind !== 'shell').length;
  for (const id of ids) {
    if (running >= max) break;
    const row = findRow(id);
    if (!row || row.pending || liveTermFor(id) || external[id]) continue;
    const r = await api('open', { sessionId: id, theme: palette(), ...termSize() });
    if (!r.termId) continue;
    if (!terms.has(r.termId)) createTerm(r.termId, { ...r, status: 'starting' });
    running++;
  }
  scheduleRefresh();
}

// ---------- Cmd+click links in terminals ----------
// The fullscreen TUI takes mouse clicks for itself, so Panecake finds the text under
// the pointer and intercepts Cmd+click before the terminal sees it. Only text that
// names something real on disk, or a web address, gets underlined.
let metaHeld = false;
let pointer = null;
const PATH_CHAR = /^[\p{L}\p{N}\p{M}_\-./~@+%=#:&?*$!\\]$/u;
// Brackets count as part of a path too: src/routes/(app)/[id]/+page.svelte.
const BRACKET = /^[()[\]]$/;
const CLOSES = { ')': '(', ']': '[' };

function cellUnder(t, x, y) {
  const screen = t.term.element?.querySelector('.xterm-screen');
  if (!screen) return null;
  const r = screen.getBoundingClientRect();
  const col = Math.floor(((x - r.left) / r.width) * t.term.cols);
  const row = Math.floor(((y - r.top) / r.height) * t.term.rows);
  if (col < 0 || row < 0 || col >= t.term.cols || row >= t.term.rows) return null;
  return { col, row };
}

function readCells(t, y) {
  const line = t.term.buffer.active.getLine(y);
  const out = [];
  if (!line) return out;
  for (let x = 0; x < t.term.cols; x++) {
    const c = line.getCell(x);
    if (c && c.getWidth() !== 0) out.push({ ch: c.getChars() || ' ', x, y });
  }
  return out;
}

// A soft-wrapped line reads as one line.
function logicalLine(t, absY) {
  const b = t.term.buffer.active;
  let y = absY;
  while (y > 0 && b.getLine(y)?.isWrapped) y--;
  let cells = readCells(t, y);
  for (let n = y + 1; b.getLine(n)?.isWrapped; n++) cells = cells.concat(readCells(t, n));
  return cells;
}

function runAround(cells, i) {
  if (!cells[i] || !isPathCell(cells, i)) return null;
  let a = i;
  let b = i;
  while (a > 0 && isPathCell(cells, a - 1)) a--;
  while (b < cells.length - 1 && isPathCell(cells, b + 1)) b++;
  return [a, b];
}
function isPathCell(cells, i) {
  const ch = cells[i].ch;
  if (PATH_CHAR.test(ch) || BRACKET.test(ch)) return true;
  // An escaped space, as in my\ folder.
  return ch === ' ' && cells[i - 1]?.ch === '\\';
}

// Turns a stretch of cells into a candidate, dropping punctuation around it.
function candidate(cells, a, b) {
  while (a <= b && /[:*!?=]/.test(cells[a].ch)) a++;
  while (b >= a && /[.,:;!?*=]/.test(cells[b].ch)) b--;
  if (a > b) return null;
  const text = cells.slice(a, b + 1).map((c) => c.ch).join('').replace(/\\ /g, ' ');
  if (text.length < 2 && text !== '~' && text !== '.') return null;
  return { text, cells: cells.slice(a, b + 1) };
}

// A bracket may belong to the path or only sit around it, as in "(see docs/a.md)" or
// a Markdown link. So the stretch is tried whole first, then cut at brackets that have
// no partner, then as the inside of each pair around the pointer, and last as the
// bracket-free run under the pointer.
function bracketForms(c, at) {
  const cells = c.cells;
  const k = cells.indexOf(at);
  if (k < 0 || !cells.some((x) => BRACKET.test(x.ch))) return [c];
  const partner = new Map();
  const open = [];
  const stray = [];
  cells.forEach((x, n) => {
    if (x.ch === '(' || x.ch === '[') open.push(n);
    else if (CLOSES[x.ch]) {
      const o = open.length - 1;
      if (o >= 0 && cells[open[o]].ch === CLOSES[x.ch]) partner.set(open.pop(), n);
      else stray.push(n);
    }
  });
  stray.push(...open);
  let lo = 0;
  let hi = cells.length - 1;
  for (const n of stray) {
    if (n < k) lo = Math.max(lo, n + 1);
    else if (n > k) hi = Math.min(hi, n - 1);
  }
  const forms = [c];
  const add = (a, b) => {
    const f = a <= k && k <= b && candidate(cells, a, b);
    if (f && !forms.some((x) => x.text === f.text)) forms.push(f);
  };
  add(lo, hi);
  for (const [o, e] of [...partner].sort((p, q) => p[0] - q[0])) {
    if (o >= lo && e <= hi && o < k && k < e) add(o + 1, e - 1);
  }
  if (!BRACKET.test(at.ch)) {
    let a = k;
    let b = k;
    while (a > 0 && !BRACKET.test(cells[a - 1].ch)) a--;
    while (b < cells.length - 1 && !BRACKET.test(cells[b + 1].ch)) b++;
    add(a, b);
  }
  return forms;
}

function bracketsPair(text) {
  const open = [];
  for (const ch of text) {
    if (ch === '(' || ch === '[') open.push(ch);
    else if (CLOSES[ch] && open.pop() !== CLOSES[ch]) return false;
  }
  return !open.length;
}

function tokenAt(t, x, y) {
  const cell = cellUnder(t, x, y);
  if (!cell) return null;
  const absY = t.term.buffer.active.viewportY + cell.row;
  const cells = logicalLine(t, absY);
  const i = cells.findIndex((c) => c.x === cell.col && c.y === absY);
  if (i < 0) return null;
  const list = [];
  // Quotes and backticks let a path contain spaces.
  for (const q of ['`', '"', "'"]) {
    let l = i;
    while (l >= 0 && cells[l].ch !== q) l--;
    let r = i;
    while (r < cells.length && cells[r].ch !== q) r++;
    if (l >= 0 && r < cells.length && l < i && i < r) {
      const c = candidate(cells, l + 1, r - 1);
      if (c) list.push(c);
    }
  }
  const run = runAround(cells, i);
  if (!run) return list.length ? { list, key: list[0].text } : null;
  const whole = candidate(cells, run[0], run[1]);
  const done = () => {
    // Everything as written comes first, so a path that carries on across a line break
    // wins over a shorter one cut at a bracket. The server looks at no more than 16.
    const forms = [...list];
    for (const c of list) {
      for (const f of bracketForms(c, cells[i])) if (!forms.some((x) => x.text === f.text)) forms.push(f);
    }
    forms.length = Math.min(forms.length, 16);
    return forms.length ? { list: forms, key: forms.map((c) => c.text).join('\n') } : null;
  };
  if (whole) {
    // "(https://example.com)" is a link in brackets, and the brackets are not part of it.
    const urls = bracketForms(whole, cells[i]).filter((f) => /^https?:\/\/\S+/.test(f.text));
    const web = urls.find((f) => bracketsPair(f.text)) || urls[0];
    if (web) return { web: web.text, list: [web], key: web.text };
    list.push(whole);
    if (/^[([]*file:\/\//.test(whole.text)) return done();
    // The TUI breaks long lines itself, so a path may carry on across a real line break.
    const cols = t.term.cols;
    const last = whole.cells[whole.cells.length - 1];
    if (last.x >= cols - 5) {
      const next = readCells(t, last.y + 1);
      const first = next.findIndex((c) => c.ch !== ' ');
      const r2 = first >= 0 && runAround(next, first);
      const tail = r2 && candidate(next, r2[0], r2[1]);
      if (tail) list.push({ text: whole.text + tail.text, cells: whole.cells.concat(tail.cells) });
    }
    const head = whole.cells[0];
    if (head.y > 0 && head.x < 8 && cells[0].y === head.y) {
      const prev = readCells(t, head.y - 1);
      let endAt = prev.length - 1;
      while (endAt >= 0 && prev[endAt].ch === ' ') endAt--;
      if (endAt >= 0 && prev[endAt].x >= cols - 5) {
        const r3 = runAround(prev, endAt);
        const before = r3 && candidate(prev, r3[0], r3[1]);
        if (before) list.push({ text: before.text + whole.text, cells: before.cells.concat(whole.cells) });
      }
    }
    // --out=docs/report.md
    const eq = whole.text.lastIndexOf('=');
    if (eq > 0) list.push({ text: whole.text.slice(eq + 1), cells: whole.cells.slice(eq + 1) });
  }
  return done();
}

// The terminal hyperlink under the pointer, with its cells. xterm counts its range from 1.
function setOscLink(t, link) {
  t.oscLink = link;
  if (!metaHeld || pointer?.t !== t) return;
  t.hoverKey = undefined;
  updateLinkHover(t);
}
function oscUnder(t, x, y) {
  const cell = t.oscLink && cellUnder(t, x, y);
  if (!cell) return null;
  const { start, end } = t.oscLink.range;
  const row = t.term.buffer.active.viewportY + cell.row + 1;
  const col = cell.col + 1;
  if (row < start.y || row > end.y || (row === start.y && col < start.x) || (row === end.y && col > end.x)) return null;
  const cells = [];
  for (let r = start.y; r <= end.y; r++) {
    const last = r === end.y ? end.x : t.term.cols;
    for (let c = r === start.y ? start.x : 1; c <= last; c++) cells.push({ x: c - 1, y: r - 1 });
  }
  return { uri: t.oscLink.uri, cells };
}

async function resolveToken(t, tok) {
  if (tok.web) return { web: tok.web, cells: tok.list[0].cells };
  t.linkCache ||= new Map();
  const hit = t.linkCache.get(tok.key);
  let match;
  if (hit && Date.now() - hit.at < 3000) match = await hit.res;
  else {
    const res = api('resolve-path', { termId: t.termId, candidates: tok.list.map((c) => c.text) }).then((r) => r.match);
    t.linkCache.set(tok.key, { at: Date.now(), res });
    match = await res;
  }
  return match ? { ...match, cells: tok.list[match.index].cells } : null;
}

function clearLinkHover(t) {
  t.hoverKey = null;
  t.hoverSeq = (t.hoverSeq || 0) + 1;
  t.linkOverlay?.replaceChildren();
  t.host.classList.remove('link-hover');
}

// The text under the pointer when it names something, or else the terminal hyperlink
// there. The text goes first, so a web address that can be read is the one that opens.
async function linkUnder(t, tok, osc) {
  const res = tok && await resolveToken(t, tok);
  if (res) return res;
  const target = osc && await resolveUri(t, osc.uri);
  return target ? { ...target, cells: osc.cells } : null;
}

async function updateLinkHover(t) {
  if (!pointer || pointer.t !== t) return;
  const tok = tokenAt(t, pointer.x, pointer.y);
  const osc = oscUnder(t, pointer.x, pointer.y);
  const key = tok || osc ? `${tok ? tok.key : ''}\n\n${osc ? `${osc.uri} ${osc.cells[0].x},${osc.cells[0].y}` : ''}` : null;
  if (key === t.hoverKey) return;
  clearLinkHover(t);
  t.hoverKey = key;
  if (key === null) return;
  const seq = t.hoverSeq;
  const res = await linkUnder(t, tok, osc);
  if (seq !== t.hoverSeq || !metaHeld || !res) return;
  drawLinkUnderline(t, res.cells);
}

function drawLinkUnderline(t, cells) {
  const screen = t.term.element.querySelector('.xterm-screen').getBoundingClientRect();
  const host = t.host.getBoundingClientRect();
  const cw = screen.width / t.term.cols;
  const ch = screen.height / t.term.rows;
  const top = t.term.buffer.active.viewportY;
  const rows = new Map();
  for (const c of cells) {
    const r = rows.get(c.y) || { min: c.x, max: c.x };
    r.min = Math.min(r.min, c.x);
    r.max = Math.max(r.max, c.x);
    rows.set(c.y, r);
  }
  const bars = [];
  for (const [y, r] of rows) {
    const bar = el('div');
    bar.style.left = screen.left - host.left + r.min * cw + 'px';
    bar.style.top = screen.top - host.top + (y - top + 1) * ch - 2 + 'px';
    bar.style.width = (r.max - r.min + 1) * cw + 'px';
    bars.push(bar);
  }
  t.linkOverlay.replaceChildren(...bars);
  t.host.classList.add('link-hover');
}

function setupLinks(t) {
  t.linkOverlay = el('div', 'link-overlay');
  t.host.append(t.linkOverlay);
  t.box.addEventListener('mousemove', (e) => {
    pointer = { t, x: e.clientX, y: e.clientY };
    metaHeld = e.metaKey;
    if (e.metaKey) updateLinkHover(t);
    else if (t.hoverKey !== undefined && t.hoverKey !== null) clearLinkHover(t);
  }, true);
  t.box.addEventListener('mouseleave', () => {
    if (pointer?.t === t) pointer = null;
    clearLinkHover(t);
  });
  t.box.addEventListener('mousedown', (e) => {
    if (!e.metaKey || e.button !== 0) return;
    const tok = tokenAt(t, e.clientX, e.clientY);
    const osc = oscUnder(t, e.clientX, e.clientY);
    if (!tok && !osc) return; // everything else carries on as normal
    // A plain word only counts once hover has confirmed it names something real.
    const bare = tok && !tok.web && tok.list.every((c) => !/[./~]/.test(c.text));
    if (!osc && bare && !t.linkOverlay.children.length) return;
    e.preventDefault();
    e.stopPropagation();
    t.swallowUp = true;
    activateToken(t, tok, osc);
  }, true);
  t.box.addEventListener('mouseup', (e) => {
    if (t.swallowUp) { t.swallowUp = false; e.stopPropagation(); }
  }, true);
  const again = () => {
    if (!metaHeld || pointer?.t !== t) return;
    t.hoverKey = undefined; // the text under the pointer may have changed
    updateLinkHover(t);
  };
  t.term.onScroll(again);
  let writeTimer;
  t.term.onWriteParsed(() => {
    if (!metaHeld || pointer?.t !== t) return;
    clearTimeout(writeTimer);
    writeTimer = setTimeout(again, 120);
  });
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'Meta') { metaHeld = true; if (pointer) { pointer.t.hoverKey = undefined; updateLinkHover(pointer.t); } }
}, true);
window.addEventListener('keyup', (e) => {
  if (e.key === 'Meta') { metaHeld = false; if (pointer) clearLinkHover(pointer.t); }
}, true);
window.addEventListener('blur', () => {
  metaHeld = false;
  if (pointer) clearLinkHover(pointer.t);
});

async function activateToken(t, tok, osc) {
  const res = await linkUnder(t, tok, osc);
  if (res) openTarget(res, paneShowingTerm(t.termId));
}
function openTarget(res, fromPane) {
  if (res.web) api('open-url', { url: res.web });
  else if (res.kind === 'md') openMd(res.path, fromPane);
  else api('reveal', { path: res.path });
}
async function resolveUri(t, uri) {
  if (/^https?:/i.test(uri)) return { web: uri };
  if (!/^file:/i.test(uri)) return null;
  return (await api('resolve-path', { termId: t.termId, candidates: [uri] })).match;
}
async function openUri(uri, t) {
  const res = await resolveUri(t, uri);
  if (res) openTarget(res, paneShowingTerm(t.termId));
}

// ---------- Markdown preview ----------
// Opens beside the pane it was clicked in and reuses an existing preview. Focus
// stays in the terminal so typing can carry on.
function openMd(path, fromPane) {
  const existing = leaves().find((p) => p.mdPath);
  if (existing) existing.mdPath = path;
  else {
    const from = fromPane && leaves().includes(fromPane) ? fromPane : activePane;
    const dest = splitLeaf(from, 'right');
    dest.mdPath = path;
  }
  renderGrid();
  refocus();
}

function mdViewFor(p) {
  if (!p.mdView) {
    p.mdView = el('div', 'md-view');
    p.mdBody = el('article', 'md-body');
    p.mdView.append(p.mdBody);
    p.mdBody.addEventListener('click', (e) => {
      const a = e.target.closest('a');
      if (!a) return;
      e.preventDefault();
      followMdLink(a.getAttribute('href') || '', p);
    });
  }
  if (p.mdShown !== p.mdPath) {
    p.mdShown = p.mdPath;
    p.mdMtime = null;
    p.mdBody.replaceChildren();
    p.mdView.scrollTop = 0;
    loadMd(p);
  }
  return p.mdView;
}

async function loadMd(p) {
  const path = p.mdPath;
  if (!path) return;
  const r = await api('md', { path, since: p.mdMtime });
  if (p.mdPath !== path || r.unchanged) return;
  if (r.missing || r.error) {
    p.mdMtime = null;
    p.mdBody.replaceChildren(el('div', 'md-missing', r.error || 'This file no longer exists.'));
    return;
  }
  p.mdMtime = r.mtime;
  const scroll = p.mdView.scrollTop;
  const text = r.text.replace(/^---\n[\s\S]*?\n---\n/, '');
  const html = DOMPurify.sanitize(marked.parse(text, { gfm: true }), { FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed'] });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = dirName(path);
  for (const img of doc.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (/^(https?:|data:)/i.test(src)) {
      // Local previews make no network requests, so remote images stay as links.
      if (/^https?:/i.test(src)) {
        const a = doc.createElement('a');
        a.setAttribute('href', src);
        a.textContent = img.getAttribute('alt') || src;
        img.replaceWith(a);
      }
      continue;
    }
    img.setAttribute('src', `/local-image?token=${TOKEN}&path=${encodeURIComponent(resolveFrom(base, src))}`);
  }
  p.mdBody.replaceChildren(...doc.body.childNodes);
  p.mdView.scrollTop = scroll;
  if (find?.pane === p) runFind('refresh');
}

function resolveFrom(base, rel) {
  let clean = rel.split(/[?#]/)[0];
  try { clean = decodeURIComponent(clean); } catch {}
  if (clean.startsWith('/')) return clean;
  const parts = base.split('/');
  for (const seg of clean.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/') || '/';
}

function followMdLink(href, p) {
  if (href.startsWith('#')) {
    const id = decodeURIComponent(href.slice(1));
    const target = [...p.mdBody.querySelectorAll('h1,h2,h3,h4,h5,h6')].find((h) => slug(h.textContent) === id);
    target?.scrollIntoView({ block: 'start' });
    return;
  }
  if (/^https?:/i.test(href)) { api('open-url', { url: href }); return; }
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return; // mailto: and the like stay inert
  const target = resolveFrom(dirName(p.mdPath), href);
  if (/\.(md|markdown|mdx)$/i.test(target)) { p.mdPath = target; renderGrid(); }
  else api('reveal', { path: target });
}
const slug = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

// Shows edits to the file as they happen, such as Claude writing to it.
setInterval(() => { for (const p of leaves()) if (p.mdPath && p.mdShown === p.mdPath) loadMd(p); }, 2000);

// ---------- find in a pane (Cmd+F) ----------
// Terminals use xterm's search add-on, which also covers scrollback. A chat's
// fullscreen TUI keeps its own history, so there only the visible screen is
// searchable. Markdown previews are searched here and highlighted without
// touching the page, so matches can span formatting like **bold** text.
let find = null;
let lastFindQuery = '';
let findCase = false;

function findKind(p) {
  if (p.mdPath && p.mdView) return 'md';
  if (p.termId && terms.get(p.termId)?.opened) return 'term';
  return null;
}

function openFind() {
  const p = activePane;
  const kind = findKind(p);
  if (!kind) return;
  if (find && find.pane === p) { find.input.focus(); find.input.select(); return; }
  closeFind(false);
  const bar = el('div', 'findbar');
  const input = el('input');
  input.placeholder = 'Find';
  input.spellcheck = false;
  input.autocomplete = 'off';
  const count = el('span', 'find-count');
  const btn = (label, title, fn) => {
    const b = el('button', 'icon', label);
    b.title = title;
    b.onmousedown = (e) => e.preventDefault(); // keep typing focus in the box
    b.onclick = fn;
    return b;
  };
  // In a terminal the newest output is at the bottom, so Enter searches upward,
  // as in VS Code's terminal. In a document it reads downward.
  const upFirst = kind === 'term';
  const caseBtn = btn('Aa', 'Match case', () => {
    findCase = !findCase;
    caseBtn.classList.toggle('on', findCase);
    runFind('recase');
  });
  caseBtn.classList.add('case');
  caseBtn.classList.toggle('on', findCase);
  const up = btn('', upFirst ? 'Previous match, older (Enter)' : 'Previous match (Shift+Enter)', () => runFind(upFirst ? 'forward' : 'back'));
  up.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 10l4-4 4 4"/></svg>';
  const down = btn('', upFirst ? 'Next match, newer (Shift+Enter)' : 'Next match (Enter)', () => runFind(upFirst ? 'back' : 'forward'));
  down.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4"/></svg>';
  const close = btn('', 'Close (Esc)', () => closeFind());
  close.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  bar.append(input, count, caseBtn, up, down, close);
  find = { pane: p, kind, termId: p.termId, mdPath: p.mdPath, bar, input, count, index: -1, ranges: [], upFirst };
  input.addEventListener('input', () => runFind('type'));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
    else if (e.key === 'Enter') { e.preventDefault(); runFind(e.shiftKey ? 'back' : 'forward'); }
  });
  p.stage.append(bar);
  input.value = lastFindQuery;
  input.focus();
  input.select();
  if (input.value) runFind('type');
}

function closeFind(refocusAfter = true) {
  if (!find) return;
  const f = find;
  find = null;
  if (f.kind === 'term') {
    const t = terms.get(f.termId);
    if (t) { try { t.search.clearDecorations(); } catch {} t.term.clearSelection(); }
  } else if (window.CSS?.highlights) {
    CSS.highlights.delete('panecake-find');
    CSS.highlights.delete('panecake-find-active');
  }
  f.bar.remove();
  if (refocusAfter) refocus();
}

function showFindCount(index, total) {
  if (!find) return;
  const q = find.input.value;
  find.count.classList.toggle('none', !!q && total === 0);
  if (!q) find.count.textContent = '';
  else if (total === 0) find.count.textContent = 'No results';
  else if (index < 0) find.count.textContent = `${total}+`;
  else find.count.textContent = `${index + 1} of ${total}`;
}

// mode: 'type' (query changed), 'recase', 'forward' (Enter), 'back' (Shift+Enter), 'refresh'.
function runFind(mode) {
  if (!find) return;
  const q = find.input.value;
  lastFindQuery = q;
  if (find.kind === 'term') {
    const t = terms.get(find.termId);
    if (!t) return;
    if (!q) { t.search.clearDecorations(); t.term.clearSelection(); showFindCount(-1, 0); return; }
    const opts = { caseSensitive: findCase, decorations: FIND_DECORS[activeTheme()] };
    // The add-on keeps its last results and does not notice an options change.
    if (mode === 'recase') { t.search.clearDecorations(); mode = 'type'; }
    // Upward is findPrevious; typing starts from the newest output.
    const upward = mode === 'back' ? !find.upFirst : find.upFirst;
    if (mode === 'type') t.search.findPrevious(q, { ...opts, incremental: true });
    else if (upward) t.search.findPrevious(q, opts);
    else t.search.findNext(q, opts);
    return;
  }
  if (mode === 'recase') mode = 'type';
  const p = find.pane;
  find.ranges = q ? mdRanges(p.mdBody, q, findCase) : [];
  const n = find.ranges.length;
  if (!n) find.index = -1;
  else if (mode === 'type' || find.index < 0) find.index = firstVisibleRange(p, find.ranges);
  else if (mode === 'forward') find.index = (find.index + 1) % n;
  else if (mode === 'back') find.index = (find.index - 1 + n) % n;
  else find.index = Math.min(find.index, n - 1);
  if (window.CSS?.highlights && window.Highlight) {
    CSS.highlights.set('panecake-find', new Highlight(...find.ranges));
    if (n) CSS.highlights.set('panecake-find-active', new Highlight(find.ranges[find.index]));
    else CSS.highlights.delete('panecake-find-active');
  }
  if (n && mode !== 'refresh') revealRange(p, find.ranges[find.index]);
  showFindCount(find.index, n);
}

// Lowercases one character at a time so positions stay put. Turkish İ would
// otherwise become two characters.
function foldCase(s) {
  let out = '';
  for (const ch of s) {
    if (ch === 'İ') { out += 'i'; continue; }
    const l = ch.toLowerCase();
    out += l.length === ch.length ? l : ch;
  }
  return out;
}

function mdRanges(body, q, caseSensitive) {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let text = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push({ n, start: text.length });
    text += n.nodeValue;
  }
  const hay = caseSensitive ? text : foldCase(text);
  const needle = caseSensitive ? q : foldCase(q);
  const out = [];
  let k = 0;
  // Matches come in order, so one pointer walks the text nodes.
  const at = (pos, isEnd) => {
    while (k < nodes.length - 1 && (isEnd ? nodes[k + 1].start < pos : nodes[k + 1].start <= pos)) k++;
    return nodes[k];
  };
  for (let i = hay.indexOf(needle); i >= 0 && needle && out.length < 5000; i = hay.indexOf(needle, i + needle.length)) {
    const a = at(i, false);
    const r = document.createRange();
    r.setStart(a.n, i - a.start);
    const b = at(i + needle.length, true);
    r.setEnd(b.n, i + needle.length - b.start);
    out.push(r);
  }
  return out;
}

function firstVisibleRange(p, ranges) {
  const top = p.mdView.getBoundingClientRect().top;
  const i = ranges.findIndex((r) => r.getBoundingClientRect().top >= top);
  return i < 0 ? 0 : i;
}

function revealRange(p, r) {
  const rect = r.getBoundingClientRect();
  const view = p.mdView.getBoundingClientRect();
  if (rect.top < view.top + 48 || rect.bottom > view.bottom - 24) {
    p.mdView.scrollTop += rect.top - view.top - view.height / 3;
  }
}

// ---------- dragging chats into the grid ----------
let drag = null;
function beginDrag(e, payload) {
  if (e.button !== 0) return;
  const sx = e.clientX;
  const sy = e.clientY;
  const move = (ev) => {
    if (!drag && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 5) startDrag(payload);
    if (drag) updateDrag(ev);
  };
  const up = (ev) => {
    window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', up, true);
    if (drag) finishDrag(ev);
  };
  window.addEventListener('mousemove', move, true);
  window.addEventListener('mouseup', up, true);
}
function startDrag(payload) {
  drag = { payload, target: null, zone: null, tabHit: null, spring: null };
  closeMenus();
  $('drop-layer').hidden = false;
  $('drag-ghost').textContent = payload.title;
  $('drag-ghost').hidden = false;
  renderTabs();
}

const inRect = (r, x, y) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

function showPreview(r, label) {
  const prev = $('drop-preview');
  prev.style.left = r.left + 'px';
  prev.style.top = r.top + 'px';
  prev.style.width = r.width + 'px';
  prev.style.height = r.height + 'px';
  prev.firstElementChild.textContent = label;
  prev.firstElementChild.hidden = !label;
  prev.hidden = false;
}

// Holding a drag over a tab opens it, so the item can be placed exactly.
function springOpen(tab) {
  if (tab === curTab || drag.spring?.tab === tab) return;
  clearTimeout(drag.spring?.timer);
  drag.spring = { tab, timer: setTimeout(() => { if (drag) showTab(tab, false); }, 600) };
}

// Over the tab strip: a tab takes the item into its grid, and the rest of the
// strip makes a new tab. A dragged tab dropped on the middle of another tab joins
// its grid; dropped near a tab's edge, it moves along the strip.
function updateTabDrag(ev) {
  const bar = $('tabbar');
  if (bar.hidden || !inRect(bar.getBoundingClientRect(), ev.clientX, ev.clientY)) return false;
  const src = drag.payload;
  const els = [...bar.querySelectorAll('.tab')];
  if (src.type === 'tab') {
    const over = els.find((n) => n.tab !== src.tab && inRect(n.getBoundingClientRect(), ev.clientX, ev.clientY));
    if (over) {
      const r = over.getBoundingClientRect();
      const f = (ev.clientX - r.left) / r.width;
      if (f > 0.25 && f < 0.75) {
        drag.tabHit = { kind: 'merge', tab: over.tab };
        showPreview(r, 'Add to tab');
        springOpen(over.tab);
        return true;
      }
    }
    const others = els.filter((n) => n.tab !== src.tab);
    let index = others.findIndex((n) => { const r = n.getBoundingClientRect(); return ev.clientX < r.left + r.width / 2; });
    if (index < 0) index = others.length;
    const ref = others[index]?.getBoundingClientRect();
    const last = others[others.length - 1]?.getBoundingClientRect();
    const x = ref ? ref.left - 3 : last ? last.right + 1 : 0;
    const br = els[0].getBoundingClientRect();
    drag.tabHit = { kind: 'reorder', index };
    showPreview({ left: x, top: br.top, width: 2, height: br.height }, '');
    return true;
  }
  const hitEl = els.find((n) => inRect(n.getBoundingClientRect(), ev.clientX, ev.clientY));
  const tab = hitEl?.tab;
  // A pane already lives in its own tab, so dropping it there changes nothing.
  if (tab && src.type === 'pane' && tabOf(src.pane) === tab) {
    drag.tabHit = null;
    $('drop-preview').hidden = true;
    return true;
  }
  if (tab) {
    drag.tabHit = { kind: 'tab', tab };
    showPreview(hitEl.getBoundingClientRect(), tab === curTab ? 'Add to this tab' : 'Add to tab');
    springOpen(tab);
    return true;
  }
  const slot = bar.querySelector('.tab-slot');
  drag.tabHit = { kind: 'new' };
  showPreview(slot ? slot.getBoundingClientRect() : bar.getBoundingClientRect(), 'New tab');
  return true;
}
function zoneAt(rect, x, y, leaf) {
  if (isEmptyPane(leaf)) return 'center';
  const rx = (x - rect.left) / rect.width;
  const ry = (y - rect.top) / rect.height;
  const left = rx < 0.3;
  const right = rx > 0.7;
  const top = ry < 0.3;
  const bottom = ry > 0.7;
  if (top && left) return 'tl';
  if (top && right) return 'tr';
  if (bottom && left) return 'bl';
  if (bottom && right) return 'br';
  if (left) return 'left';
  if (right) return 'right';
  if (top) return 'top';
  if (bottom) return 'bottom';
  return 'center';
}
const ZONES = {
  center: [0, 0, 1, 1], left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5],
  tl: [0, 0, 0.5, 0.5], tr: [0.5, 0, 0.5, 0.5], bl: [0, 0.5, 0.5, 0.5], br: [0.5, 0.5, 0.5, 0.5],
};
function updateDrag(ev) {
  const g = $('drag-ghost');
  g.style.left = ev.clientX + 12 + 'px';
  g.style.top = ev.clientY + 10 + 'px';
  drag.tabHit = null;
  drag.target = null;
  drag.pinAt = pinDropAt(ev);
  $('pin-line').hidden = !drag.pinAt;
  if (drag.pinAt) {
    const line = $('pin-line');
    line.style.left = drag.pinAt.left + 'px';
    line.style.top = drag.pinAt.y - 1 + 'px';
    line.style.width = drag.pinAt.width + 'px';
    clearTimeout(drag.spring?.timer);
    drag.spring = null;
    $('drop-preview').hidden = true;
    return;
  }
  const overTabs = updateTabDrag(ev);
  if (!drag.tabHit || drag.tabHit.tab !== drag.spring?.tab) { clearTimeout(drag.spring?.timer); drag.spring = null; }
  // A dragged tab can go into the grid only once another tab has opened under it.
  if (overTabs || (drag.payload.type === 'tab' && drag.payload.tab === curTab)) {
    if (!overTabs) $('drop-preview').hidden = true;
    return;
  }
  let hit = null;
  for (const p of leaves()) {
    const r = p.el.getBoundingClientRect();
    if (ev.clientX >= r.left && ev.clientX < r.right && ev.clientY >= r.top && ev.clientY < r.bottom) { hit = { p, r }; break; }
  }
  const prev = $('drop-preview');
  const src = drag.payload.pane;
  // A lone pane has nowhere to go, and a pane onto itself means nothing.
  // A whole tab can split a pane or fill an empty one, but not swap with it.
  const tabOntoFull = drag.payload.type === 'tab' && hit && !isEmptyPane(hit.p) && zoneAt(hit.r, ev.clientX, ev.clientY, hit.p) === 'center';
  if (!hit || hit.p === src || tabOntoFull) {
    drag.target = null;
    prev.hidden = true;
    return;
  }
  const zone = zoneAt(hit.r, ev.clientX, ev.clientY, hit.p);
  drag.target = hit.p;
  drag.zone = zone;
  const [fx, fy, fw, fh] = ZONES[zone];
  prev.style.left = hit.r.left + fx * hit.r.width + 3 + 'px';
  prev.style.top = hit.r.top + fy * hit.r.height + 3 + 'px';
  prev.style.width = fw * hit.r.width - 6 + 'px';
  prev.style.height = fh * hit.r.height - 6 + 'px';
  const empty = isEmptyPane(hit.p);
  prev.firstElementChild.textContent = zone === 'center' ? (empty ? 'Open here' : src ? 'Swap' : 'Replace') : 'Split here';
  prev.firstElementChild.hidden = false;
  prev.hidden = false;
}
// A chat dragged over the Pinned section's chats lands between two of them: this
// reorders a pinned chat and pins any other. Pinned projects below are not targets.
function pinDropAt(ev) {
  const src = drag.payload;
  const box = document.querySelector('#list .pinned');
  if (src.type !== 'row' || src.row.shell || !box) return null;
  const chats = box.querySelector('.pinned-chats');
  const area = $('list').getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const top = Math.max(b.top, area.top);
  const bottom = Math.min(chats.getBoundingClientRect().bottom + 8, area.bottom);
  if (ev.clientX < area.left || ev.clientX >= area.right || ev.clientY < top || ev.clientY >= bottom) return null;
  const rows = [...chats.querySelectorAll('.row')];
  const next = rows.find((n) => { const r = n.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
  const edge = next ? next.getBoundingClientRect().top : rows.length ? rows[rows.length - 1].getBoundingClientRect().bottom : chats.getBoundingClientRect().top;
  return { before: next ? next.dataset.id : null, y: edge, left: b.left + 6, width: b.width - 12 };
}
function endDragUi() {
  clearTimeout(drag?.spring?.timer);
  drag = null;
  $('pin-line').hidden = true;
  $('drop-layer').hidden = true;
  $('drop-preview').hidden = true;
  $('drag-ghost').hidden = true;
  renderTabs();
}

// Moves a dragged pane's content into `dest`, which may be in another tab.
function movePaneTo(src, place) {
  const content = Object.fromEntries(CONTENT_KEYS.map((k) => [k, src[k]]));
  const from = removeLeaf(src);
  const dest = place();
  Object.assign(dest, content);
  switchTab(tabOf(dest));
  dropEmptied(new Set([from]));
  activePane = dest;
  renderGrid();
  setActive(dest);
  flashPane(dest);
}

// Moves every pane of tab `src` into tab `dest` and closes `src`. `place` puts
// src's tree at a chosen spot; without it, one pane takes the next free slot and
// several keep their arrangement beside dest's grid, split along the longer side.
function mergeTab(src, dest, place) {
  const moved = leaves(src.root).filter((p) => !isEmptyPane(p));
  if (place) place(src.root);
  else if (moved.length === 1) {
    const slot = slotIn(dest);
    replaceNode(slot, moved[0], parentOf(slot, dest.root));
  } else if (moved.length > 1) {
    if (isEmptyTab(dest)) dest.root = src.root;
    else {
      const w = $('stage').clientWidth || 1200;
      const h = $('stage').clientHeight || 800;
      const have = leaves(dest.root).filter((p) => !isEmptyPane(p)).length;
      const ratio = Math.max(0.3, Math.min(0.7, have / (have + moved.length)));
      dest.root = { type: 'split', dir: w >= h * 1.1 ? 'h' : 'v', ratio, a: dest.root, b: src.root };
    }
  }
  switchTab(dest);
  tabs = tabs.filter((t) => t !== src);
  if (moved.length) activePane = moved[0];
  renderGrid();
  setActive(activePane);
  for (const p of moved) flashPane(p);
}

function finishTabDrop(payload, hit) {
  if (hit.kind === 'merge') { mergeTab(payload.tab, hit.tab); return; }
  if (hit.kind === 'reorder') {
    const rest = tabs.filter((t) => t !== payload.tab);
    rest.splice(hit.index, 0, payload.tab);
    tabs = rest;
    renderTabs();
    saveLayout();
    refocus();
    return;
  }
  const tab = hit.kind === 'new' ? addTab() : hit.tab;
  if (payload.type === 'pane') { movePaneTo(payload.pane, () => slotIn(tab)); return; }
  // A chat already in that tab just comes to the front.
  const already = leaves(tab.root).find((p) => (payload.row.shell ? p.termId === payload.row.termId : p.sessionId === payload.row.id));
  if (already) { focusPane(already, { flash: true }); return; }
  const dest = slotIn(tab);
  switchTab(tab);
  activePane = dest;
  renderGrid();
  openRow(payload.row, { pane: dest, flash: true });
}

function finishDrag() {
  const { payload, target, zone, tabHit, pinAt } = drag;
  endDragUi();
  if (pinAt) { movePin(payload.row.id, pinAt.before); refocus(); return; }
  if (tabHit) { finishTabDrop(payload, tabHit); return; }
  if (!target) { refocus(); return; }
  if (payload.type === 'tab') {
    const dest = tabOf(target);
    mergeTab(payload.tab, dest, (tree) => {
      const spot = zone === 'center' ? target : splitLeaf(target, zone);
      replaceNode(spot, tree, parentOf(spot, dest.root));
    });
    return;
  }
  if (payload.type === 'pane') {
    const src = payload.pane;
    if (zone === 'center') {
      // Dropping on a pane's middle swaps the two, even across tabs.
      for (const k of CONTENT_KEYS) [src[k], target[k]] = [target[k], src[k]];
      activePane = target;
      renderGrid();
      setActive(target);
      return;
    }
    movePaneTo(src, () => splitLeaf(target, zone));
    return;
  }
  const dest = zone === 'center' ? target : splitLeaf(target, zone);
  activePane = dest;
  renderGrid();
  openRow(payload.row, { pane: dest });
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drag) { e.preventDefault(); e.stopPropagation(); endDragUi(); refocus(); }
}, true);

function beginResize(e, node, box, aEl, bEl, div) {
  e.preventDefault();
  e.stopPropagation();
  div.classList.add('dragging');
  $('drop-layer').hidden = false;
  $('drop-layer').style.cursor = node.dir === 'h' ? 'col-resize' : 'row-resize';
  const move = (ev) => {
    const r = box.getBoundingClientRect();
    const f = node.dir === 'h' ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
    node.ratio = Math.max(0.15, Math.min(0.85, f));
    aEl.style.flex = `${node.ratio} 1 0`;
    bEl.style.flex = `${1 - node.ratio} 1 0`;
  };
  const up = () => {
    window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', up, true);
    div.classList.remove('dragging');
    $('drop-layer').hidden = true;
    $('drop-layer').style.cursor = '';
    saveLayout();
    refocus();
  };
  window.addEventListener('mousemove', move, true);
  window.addEventListener('mouseup', up, true);
}

function onExit(m) {
  const t = terms.get(m.id);
  if (!t) return;
  terms.delete(m.id);
  const p = paneShowingTerm(m.id);
  try { t.term.dispose(); } catch {}
  t.host.remove();
  if (p) {
    p.termId = null;
    if (m.evicted && m.kind !== 'shell') {
      // Panecake closed it to save memory, which only happens in background tabs.
      // It starts again when the tab is shown.
      p.sessionId = m.sessionId;
      p.ended = m.sessionId;
      p.lazy = true;
    } else {
      // Closed by the user or ended on its own. The chat stays in the sidebar.
      p.sessionId = null;
      const tab = removeLeaf(p);
      scheduleRefresh();
      if (tab && isEmptyTab(tab) && tabs.length > 1) { closeTab(tab); return; }
    }
    renderGrid();
    refocus();
  } else {
    renderList();
    renderSummary();
  }
}

function onLive(m) {
  external = m.external || {};
  let retitled = false;
  for (const info of m.terms || []) {
    const t = terms.get(info.termId);
    if (!t) continue;
    const was = t.status;
    t.status = info.status;
    t.pid = info.pid;
    if (JSON.stringify(t.phone) !== JSON.stringify(info.phone || null)) setPhone(t, info.phone);
    if (t.label !== info.label) {
      // A program finishing in a terminal nobody is looking at is worth flagging.
      if (t.kind === 'shell' && t.label && !info.label && !visiblePaneForTerm(t.termId)) unread.add('term:' + t.termId);
      t.label = info.label;
      retitled = true;
    }
    if (info.sessionId && info.sessionId !== t.sessionId) {
      // /clear, /resume and forks move a process onto a new session id.
      t.sessionId = info.sessionId;
      const p = paneShowingTerm(t.termId);
      if (p) { p.sessionId = info.sessionId; retitled = true; if (p === activePane) setActive(p, false); }
      saveLayout();
    }
    if (t.kind !== 'shell' && !visiblePaneForTerm(t.termId) && t.sessionId && ((was === 'busy' && info.status === 'idle') || info.status === 'waiting')) {
      unread.add(t.sessionId);
    }
  }
  if (retitled) {
    for (const p of leaves()) if (p.titleEl) p.titleEl.textContent = paneTitle(p);
    updateHeader();
  }
  renderTabs();
  renderList();
  renderSummary();
}

// ---------- keys ----------
function handleTermKey(e, t) {
  if (e.type !== 'keydown') return true;
  if (e.metaKey && !e.ctrlKey) {
    const k = e.key;
    if (k === 'c' && t.term.hasSelection()) {
      api('clipboard', { text: t.term.getSelection() });
      t.term.clearSelection();
      return false;
    }
    if (k === 'Backspace') { sendInput(t.termId, '\x15'); return false; }
    if (k === 'ArrowLeft' && !e.altKey) { sendInput(t.termId, '\x01'); return false; }
    if (k === 'ArrowRight' && !e.altKey) { sendInput(t.termId, '\x05'); return false; }
    return false; // other Cmd shortcuts belong to the app and the menu bar
  }
  if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey) {
    sendInput(t.termId, '\x1b\r'); // newline in the prompt
    e.preventDefault();
    return false;
  }
  // Ctrl+V is the CLIs' own paste shortcut; in a shell it means something else. The key
  // code is what xterm goes by, so this matches on every keyboard layout.
  if (e.ctrlKey && e.keyCode === 86 && !e.shiftKey && !e.altKey && t.kind !== 'shell') {
    e.preventDefault();
    pasteFiles(t, () => sendInput(t.termId, '\x16'));
    return false;
  }
  if (e.altKey && !e.ctrlKey && !prefs.optionMeta) {
    if (e.key === 'ArrowLeft') { sendInput(t.termId, '\x1bb'); return false; }
    if (e.key === 'ArrowRight') { sendInput(t.termId, '\x1bf'); return false; }
    if (e.key === 'Backspace') { sendInput(t.termId, '\x17'); return false; }
  }
  return true;
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('menu').hidden || !$('popover').hidden) { closeMenus(); e.preventDefault(); refocus(); return; }
  }
  if (!e.metaKey || e.ctrlKey) return;
  const k = e.key.toLowerCase();
  if (k === 'n') { e.preventDefault(); newChatMenu($('btn-new')); }
  else if (k === 'k') { e.preventDefault(); if (prefs.sidebarHidden) toggleSidebar(); $('search').focus(); $('search').select(); }
  else if (k === 'j') { e.preventDefault(); newTerminal(); }
  else if (k === 'f') { e.preventDefault(); openFind(); }
  else if (k === 'g' && find) { e.preventDefault(); runFind(e.shiftKey ? 'back' : 'forward'); }
  else if (k === 'b') { e.preventDefault(); toggleSidebar(); }
  else if (k === 'w') { e.preventDefault(); closePane(activePane); }
  else if (k === 't' && !e.shiftKey && !e.altKey) { e.preventDefault(); showTab(addTab()); }
  // Key codes, so the shortcuts work the same on Turkish, German and other layouts.
  else if (/^Digit[1-9]$/.test(e.code) && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    const n = Number(e.code.slice(5));
    showTab(n === 9 ? tabs[tabs.length - 1] : tabs[n - 1] || curTab);
  }
  else if (e.shiftKey && e.code === 'BracketLeft') { e.preventDefault(); stepTab(-1); }
  else if (e.shiftKey && e.code === 'BracketRight') { e.preventDefault(); stepTab(1); }
  else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); stepPane(-1); }
  else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); stepPane(1); }
  else if (e.key === '[') { e.preventDefault(); goHistory(-1); }
  else if (e.key === ']') { e.preventDefault(); goHistory(1); }
  else if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); stepChat(-1); }
  else if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); stepChat(1); }
}, true);

function refocus() {
  const t = terms.get(activePane.termId);
  if (t?.opened) t.term.focus();
}
function stepPane(dir) {
  const all = leaves();
  if (all.length < 2) return;
  setActive(all[(all.indexOf(activePane) + dir + all.length) % all.length]);
}

// ---------- sidebar ----------
let refreshTimer;
let refreshing = false;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    if (refreshing) return scheduleRefresh();
    refreshing = true;
    try { await refreshSessions(); } finally { refreshing = false; }
  }, 300);
}
async function refreshSessions() {
  const q = new URLSearchParams();
  if (prefs.showAutomated) q.set('automated', '1');
  if (prefs.showHidden) q.set('hidden', '1');
  if (prefs.sortBy !== 'active') q.set('sort', 'created');
  data = await api('sessions?' + q);
  pickList();
  renderList();
  renderTabs();
  updateHeader();
  renderSummary();
}

// The sidebar lists one harness at a time, chosen with the pills at its top. Panes and
// tabs are not tied to that choice: chats from different harnesses sit side by side.
function harness() {
  const ids = (data.harnesses || []).map((h) => h.id);
  return ids.includes(prefs.harness) ? prefs.harness : ids[0] || 'claude';
}
const harnessName = (id) => (data.harnesses || []).find((h) => h.id === id)?.name || 'Claude';
function pickList() {
  const list = data.lists?.[harness()];
  data.projects = list?.projects || [];
  data.hiddenAutomated = list?.hiddenAutomated || 0;
}
function setHarness(id) {
  if (id === harness()) return;
  savePrefs({ harness: id });
  cursorId = null;
  pickList();
  renderList();
  $('list').scrollTop = 0;
}
// The buttons are built once and then only updated, so a click is never lost to a redraw.
function renderHarnessTabs() {
  const box = $('harness-tabs');
  const all = data.harnesses || [];
  box.hidden = all.length < 2;
  const key = all.map((h) => h.id).join();
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren(...all.map((h) => {
      const b = el('button');
      b.dataset.id = h.id;
      b.title = `${h.name} chats`;
      b.append(el('span', '', h.name), el('span'));
      b.onclick = () => { setHarness(h.id); refocus(); };
      return b;
    }));
  }
  const cur = harness();
  for (const b of box.children) {
    const live = [...terms.values()].filter((t) => t.kind === b.dataset.id);
    const mark = live.some((t) => t.status === 'busy' || t.status === 'starting') ? 'spin'
      : live.some((t) => t.status === 'waiting') ? 'dot waiting'
        : [...unread].some((id) => findRow(id)?.harness === b.dataset.id) ? 'dot unread' : '';
    b.classList.toggle('on', b.dataset.id === cur);
    b.lastChild.className = mark;
    b.lastChild.hidden = !mark;
  }
}

function findRow(id) {
  for (const list of Object.values(data.lists || {})) {
    for (const g of list.projects) for (const s of g.sessions) if (s.id === id) return s;
  }
  return null;
}
function liveTermFor(id) {
  for (const t of terms.values()) if (t.sessionId === id) return t;
  return null;
}

function relTime(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 86400 * 30) return Math.floor(s / 86400) + 'd';
  return Math.floor(s / (86400 * 30)) + 'mo';
}

function matches(row, g, q) {
  if (!q) return true;
  if (contentHits && contentHits.has(row.id)) return true;
  const hay = `${row.title} ${row.preview || ''} ${g.name} ${row.worktree || ''} ${row.branch || ''}`.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

function renderList() {
  renderHarnessTabs();
  const list = $('list');
  const scroll = list.scrollTop;
  list.replaceChildren();
  visibleRows = [];
  const q = $('search').value.trim().toLowerCase();
  if (!data.ready && !data.projects.length) {
    list.append(el('div', 'empty', 'Indexing your chats…'));
    return;
  }
  const pinnedIds = new Set(data.pinned || []);
  const pinnedPaths = new Set(data.pinnedProjects || []);
  const rest = [];
  // `keep` shows a pinned project's heading even when all its chats are pinned on their own.
  const buildGroup = (g, keep) => {
    const rows = g.sessions.filter((s) => !pinnedIds.has(s.id) && matches(s, g, q));
    const shells = [...terms.values()]
      .filter((t) => t.kind === 'shell' && t.project === g.path && (!q || 'terminal'.includes(q) || shellTitle(t).toLowerCase().includes(q)))
      .sort((a, b) => a.startedAt - b.startedAt);
    if (!rows.length && !shells.length && !(keep && !q)) return null;
    const box = el('div', 'group');
    const collapsed = !q && prefs.collapsed[g.path];
    if (collapsed) box.classList.add('collapsed');

    const head = el('div', 'group-head');
    head.title = g.path;
    head.append(el('span', 'name', g.name), el('span', 'caret'));
    const add = el('button', 'icon add');
    add.title = `New chat in ${g.name}`;
    add.innerHTML = '<svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></svg>';
    add.onclick = (e) => { e.stopPropagation(); newChat(g.path); };
    head.append(add);
    head.onclick = () => {
      const next = { ...prefs.collapsed };
      if (next[g.path]) delete next[g.path]; else next[g.path] = true;
      // Collapsing also drops "Show more", so the group reopens at its short length.
      const expanded = { ...prefs.expanded };
      if (next[g.path]) delete expanded[g.path];
      savePrefs({ collapsed: next, expanded });
      renderList();
    };
    head.oncontextmenu = (e) => { e.preventDefault(); projectMenu(e, g); };
    box.append(head);

    if (!collapsed) {
      for (const t of shells) box.append(renderShellRow(t));
      renderGroupRows(box, g, rows, !!q);
    }
    return box;
    };
  const pinnedBox = renderPinned(q, buildGroup);
  if (pinnedBox) list.append(pinnedBox);
  for (const g of data.projects) {
    if (g.issue || g.path === data.home || pinnedPaths.has(g.path)) continue;
    const box = buildGroup(g);
    if (box) rest.push(box);
  }
  // Home and the issue folders sit together below the real projects.
  const bottom = el('div', 'bottom-groups');
  const home = data.projects.find((g) => g.path === data.home && !g.issue && !pinnedPaths.has(g.path));
  const homeBox = home && buildGroup(home);
  if (homeBox) bottom.append(homeBox);
  renderIssues(bottom, q, buildGroup);
  if (bottom.children.length) rest.push(bottom);
  if (rest.length) list.append(renderListHead(), ...rest);
  if (!list.children.length) list.append(el('div', 'empty', q ? 'No matching chats.' : 'No chats yet.'));
  list.scrollTop = scroll;
}

// Pinned chats sit above the projects in the user's own order, whatever the sort,
// and pinned projects follow them. A chat pinned on its own stays up here even when
// its project is pinned too, and is left out of that project's group.
function renderPinned(q, buildGroup) {
  const rows = [];
  for (const id of data.pinned || []) {
    for (const g of data.projects) {
      const r = g.sessions.find((s) => s.id === id);
      if (r) { if (matches(r, g, q)) rows.push([r, g]); break; }
    }
  }
  const groups = [];
  for (const path of data.pinnedProjects || []) {
    const g = data.projects.find((x) => x.path === path);
    const box = g && buildGroup(g, true);
    if (box) groups.push(box);
  }
  if (!rows.length && !groups.length) return null;
  const box = el('div', 'pinned');
  const chats = el('div', 'pinned-chats');
  for (const [r, g] of rows) {
    const row = renderRow(r, 0, false, null);
    row.title = [g.name, row.title].filter(Boolean).join('\n');
    chats.append(row);
  }
  box.append(el('div', 'list-head', 'Pinned'), chats, ...groups);
  return box;
}

// The heading over the projects carries the sort order, which pins ignore.
const SORTS = [['created', 'Date created'], ['active', 'Last activity']];
function renderListHead() {
  const head = el('div', 'list-head');
  const cur = prefs.sortBy === 'active' ? 'active' : 'created';
  const b = el('button', 'sort', SORTS.find((x) => x[0] === cur)[1]);
  b.id = 'btn-sort';
  b.title = 'Sort chats and projects. Opening a chat counts as activity and moves it to the top; Date created keeps the order fixed.';
  b.append(el('span', 'caret'));
  b.onmousedown = (e) => e.stopPropagation();
  b.onclick = (e) => {
    e.stopPropagation();
    if (!$('menu').hidden) return closeMenus();
    const r = b.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, [
      { head: 'Sort by' },
      ...SORTS.map(([k, label]) => ({ label, note: k === cur ? '\u2713' : '', fn: () => { savePrefs({ sortBy: k }); refreshSessions(); refocus(); } })),
    ]);
  };
  head.append(el('span', 'name', 'Chats'), b);
  return head;
}

function togglePinProject(path) {
  const cur = data.pinnedProjects || [];
  const paths = cur.includes(path) ? cur.filter((x) => x !== path) : [...cur, path];
  data.pinnedProjects = paths;
  if (data.hiddenProjects?.[path] && paths.includes(path)) delete data.hiddenProjects[path];
  renderList();
  api('pin-projects', { paths });
}
function setPins(ids) {
  data.pinned = ids;
  renderList();
  api('pins', { ids });
}
function togglePin(id) {
  const cur = data.pinned || [];
  setPins(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
}
// Puts `id` just before `before` in the pinned order, or last when there is none.
function movePin(id, before) {
  if (before === id) return;
  const next = (data.pinned || []).filter((x) => x !== id);
  const at = before ? next.indexOf(before) : -1;
  next.splice(at < 0 ? next.length : at, 0, id);
  if (next.join() !== (data.pinned || []).join()) setPins(next);
}

// issue-N folders sit in their own section at the bottom, closed until wanted.
function renderIssues(list, q, buildGroup) {
  const groups = data.projects.filter((g) => g.issue && !(data.pinnedProjects || []).includes(g.path));
  if (!groups.length) return;
  const ids = new Set(groups.flatMap((g) => g.sessions.map((s) => s.id)));
  const inside = (t) => t.project && groups.some((g) => g.path === t.project);
  const live = [...terms.values()].filter((t) => (t.sessionId && ids.has(t.sessionId)) || inside(t));
  const showing = everyLeaf().some((p) => (p.sessionId && ids.has(p.sessionId)) || live.some((t) => t.termId === p.termId));
  const open = !!q || prefs.issuesOpen || (prefs.issuesOpen === undefined && showing);
  const section = el('div', 'issues' + (open ? '' : ' collapsed'));
  const head = el('div', 'issues-head');
  head.append(el('span', 'name', 'Issues'), el('span', 'count', String(groups.length)), el('span', 'caret'));
  // A closed section still shows that something inside is working or waiting.
  const status = el('span', 'status');
  if (live.some((t) => t.status === 'busy' || t.status === 'starting')) status.append(el('span', 'spin'));
  else if (live.some((t) => t.status === 'waiting')) status.append(el('span', 'dot waiting'));
  else if ([...ids].some((id) => unread.has(id))) status.append(el('span', 'dot unread'));
  else if (live.some((t) => t.kind === 'shell' && t.label)) status.append(el('span', 'dot running'));
  else if (live.length) status.append(el('span', 'dot live'));
  head.append(status);
  head.onclick = () => { savePrefs({ issuesOpen: !open }); renderList(); };
  section.append(head);
  let shown = 0;
  if (open) {
    for (const g of groups) {
      const box = buildGroup(g);
      if (box) { section.append(box); shown++; }
    }
    if (q && !shown) return;
  }
  list.append(section);
}

function renderGroupRows(box, g, rows, searching) {
  // Forks nest under the chat they came from, as in the desktop app.
  const ids = new Set(rows.map((r) => r.id));
  const kids = new Map();
  const roots = [];
  for (const r of rows) {
    if (r.parent && ids.has(r.parent) && r.parent !== r.id) {
      if (!kids.has(r.parent)) kids.set(r.parent, []);
      kids.get(r.parent).push(r);
    } else roots.push(r);
  }
  const limit = searching || prefs.expanded[g.path] ? Infinity : 8;
  const active = (r) => paneShowingChat(r.id) || liveTermFor(r.id) || unread.has(r.id);
  let shown = 0;
  let hiddenCount = 0;
  for (const r of roots) {
    if (shown >= limit && !active(r)) { hiddenCount++; continue; }
    shown++;
    renderBranch(box, r, kids, 0, false, searching);
  }
  if (hiddenCount) {
    const m = el('button', 'more', `Show ${hiddenCount} more`);
    m.onclick = () => { savePrefs({ expanded: { ...prefs.expanded, [g.path]: true } }); renderList(); };
    box.append(m);
  } else if (prefs.expanded[g.path] && roots.length > 8 && !searching) {
    const m = el('button', 'more', 'Show less');
    m.onclick = () => { const x = { ...prefs.expanded }; delete x[g.path]; savePrefs({ expanded: x }); renderList(); };
    box.append(m);
  }
}

function renderBranch(box, r, kids, depth, hasNext, searching) {
  const children = kids.get(r.id) || [];
  const open = searching || prefs.folds[r.id] !== false;
  box.append(renderRow(r, depth, hasNext, children.length ? open : null));
  if (children.length && open) {
    children.forEach((c, i) => renderBranch(box, c, kids, depth + 1, i < children.length - 1, searching));
  }
}

function renderRow(r, depth, hasNext, fold) {
  const row = el('div', 'row');
  if (depth) { row.classList.add('child'); row.style.marginLeft = 13 * Math.min(depth, 3) + 'px'; }
  if (hasNext) row.classList.add('has-next');
  if (r.id === activePane.sessionId) row.classList.add('active');
  if (r.id === cursorId) row.classList.add('cursor');
  row.dataset.id = r.id;
  visibleRows.push(r);
  const tipParts = [r.preview, r.worktree ? `worktree: ${r.worktree}` : (r.branch ? `branch: ${r.branch}` : '')].filter(Boolean);
  row.title = tipParts.join('\n');

  row.append(el('span', 'label', r.title), el('span', 'when', relTime(prefs.sortBy === 'active' ? r.mtime : r.created)));
  if (fold !== null) {
    const f = el('span', 'fold' + (fold ? '' : ' closed'));
    f.append(el('span', 'caret'));
    f.onclick = (e) => {
      e.stopPropagation();
      savePrefs({ folds: { ...prefs.folds, [r.id]: !fold } });
      renderList();
    };
    row.append(f);
  }
  // The status column is always there, so every row's status lines up.
  const status = el('span', 'status');
  const t = liveTermFor(r.id);
  const ext = external[r.id];
  if (t && (t.status === 'busy' || t.status === 'starting')) status.append(el('span', 'spin'));
  else if (t && t.status === 'waiting') status.append(el('span', 'dot waiting'));
  else if (unread.has(r.id)) status.append(el('span', 'dot unread'));
  else if (t) status.append(el('span', 'dot live'));
  else if (ext) {
    status.append(el('span', ext.status === 'busy' ? 'spin' : 'dot elsewhere'));
    row.title = `Running in ${ext.where}\n` + row.title;
  }
  row.append(status);
  row.onclick = () => openSession(r.id, { flash: true });
  row.addEventListener('mousedown', (e) => beginDrag(e, { type: 'row', row: { id: r.id }, title: r.title }));
  row.oncontextmenu = (e) => { e.preventDefault(); rowMenu(e, r); };
  return row;
}

function shellTitle(t) {
  const same = [...terms.values()].filter((o) => o.kind === 'shell' && o.project === t.project).sort((a, b) => a.startedAt - b.startedAt);
  const n = same.indexOf(t);
  const base = n > 0 ? `Terminal ${n + 1}` : 'Terminal';
  return t.label ? `${base} · ${t.label}` : base;
}

function renderShellRow(t) {
  const row = el('div', 'row shell');
  const id = 'term:' + t.termId;
  row.dataset.id = id;
  if (t.termId === activePane.termId) row.classList.add('active');
  if (id === cursorId) row.classList.add('cursor');
  row.title = t.cwd;
  const title = shellTitle(t);
  visibleRows.push({ id, title, shell: true, termId: t.termId });
  const icon = el('span');
  icon.style.display = 'inline-flex';
  icon.innerHTML = '<svg class="row-icon" viewBox="0 0 16 16"><path d="M2.5 4l4 4-4 4M8 12.5h5.5"/></svg>';
  const x = el('button', 'row-close');
  x.title = 'Close terminal';
  x.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  x.onclick = (e) => { e.stopPropagation(); api('close', { termId: t.termId }); };
  x.onmousedown = (e) => e.stopPropagation();
  const status = el('span', 'status');
  // Static, because a dev server can run for days. Spinners mean a chat is working.
  if (t.label) status.append(el('span', 'dot running'));
  else if (unread.has(id)) status.append(el('span', 'dot unread'));
  else status.append(el('span', 'dot live'));
  if (t.label) row.title = `Running ${t.label}\n${t.cwd}`;
  row.append(icon, el('span', 'label', title), x, status);
  row.onclick = () => openRow({ id, shell: true, termId: t.termId }, { flash: true });
  row.addEventListener('mousedown', (e) => beginDrag(e, { type: 'row', row: { id, shell: true, termId: t.termId }, title }));
  row.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: 'Open folder in Finder', fn: () => api('reveal', { path: t.cwd }) },
      { label: 'Close terminal', fn: () => api('close', { termId: t.termId }) },
    ]);
  };
  return row;
}

function renderSummary() {
  const all = [...terms.values()];
  const live = all.filter((t) => t.kind !== 'shell');
  const shells = all.length - live.length;
  const busy = live.filter((t) => t.status === 'busy').length;
  const waiting = live.filter((t) => t.status === 'waiting').length;
  const parts = [];
  if (live.length) parts.push(`${live.length} open`);
  if (shells) parts.push(`${shells} terminal${shells > 1 ? 's' : ''}`);
  if (busy) parts.push(`${busy} working`);
  if (waiting) parts.push(`${waiting} waiting on you`);
  $('live-summary').textContent = parts.join(' · ');
}

const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p) => p.slice(0, p.lastIndexOf('/')) || '/';

function activeCwd() {
  if (activePane.mdPath) return dirName(activePane.mdPath);
  const t = terms.get(activePane.termId);
  const row = activePane.sessionId ? findRow(activePane.sessionId) : null;
  return row?.cwd || t?.cwd || null;
}

function updateHeader() {
  const t = terms.get(activePane.termId);
  const isShell = t?.kind === 'shell';
  const row = activePane.sessionId ? findRow(activePane.sessionId) : null;
  const md = activePane.mdPath;
  const title = md ? baseName(md) : isShell ? shellTitle(t) : row?.title || (t ? 'New session' : '');
  $('title').textContent = title;
  const cwd = activeCwd() || '';
  const home = data.home || '';
  const short = cwd.startsWith(home) && home ? '~' + cwd.slice(home.length) : cwd;
  $('subtitle').textContent = [short, row?.branch].filter(Boolean).join('  ·  ');
  $('actions').hidden = !cwd;
  // A chat with no messages has no transcript to fork from yet.
  $('btn-fork').hidden = !activePane.sessionId || !row || !!row.pending;
  $('btn-close-term').hidden = !t && !md;
  $('btn-back').disabled = histPos <= 0;
  $('btn-forward').disabled = histPos >= history.length - 1;
  document.title = title ? `${title} · Panecake` : 'Panecake';
}

// ---------- opening chats ----------
function termSize(p = activePane) {
  // A sensible first size; the terminal corrects it as soon as it is shown.
  const w = (p.stage?.clientWidth || $('stage').clientWidth) - 24;
  const h = (p.stage?.clientHeight || $('stage').clientHeight) - 16;
  const cw = prefs.fontSize * 0.602;
  const ch = prefs.fontSize * 1.2 * prefs.lineHeight;
  return { cols: Math.max(20, Math.floor(w / cw)), rows: Math.max(6, Math.floor(h / ch)) };
}

function openRow(r, opts = {}) {
  if (r.shell) {
    const t = terms.get(r.termId);
    if (!t) return;
    const pane = opts.pane || paneShowingTerm(r.termId) || freshPane();
    displayIn(pane, t, opts);
    return;
  }
  return openSession(r.id, opts);
}

function setNotice(p, title, body, buttons) {
  p.notice = { title, body, buttons };
  switchTab(tabOf(p));
  activePane = p;
  renderGrid();
}
function dismissNotice(p) {
  p.notice = null;
  renderGrid();
  refocus();
}

async function openSession(id, opts = {}) {
  closeMenus();
  const pane = opts.pane || paneShowingChat(id) || freshPane();
  const live = liveTermFor(id);
  if (live && !opts.fork) {
    displayIn(pane, live, opts);
    return;
  }
  // Clicking the chat a pane already shows only needs to focus it.
  if (!opts.fork && paneShowingChat(id) === pane && pane.ended !== id && !opts.force && !opts.mkdir && !opts.pane) {
    focusPane(pane, opts);
    return;
  }
  const r = await api('open', { sessionId: id, theme: palette(), ...termSize(pane), fork: opts.fork, force: opts.force, mkdir: opts.mkdir });
  const target = isAttached(pane) ? pane : activePane;
  if (r.error) return setNotice(target, 'Could not open this chat', r.error, [['OK', () => dismissNotice(target)]]);
  if (r.missingCwd) {
    return setNotice(
      target,
      'This chat’s folder no longer exists',
      `${r.missingCwd} was removed, perhaps with its worktree, or moved somewhere Panecake could not find. A chat resumes from its original folder, so opening it means recreating that folder empty. The files the chat worked on will not come back.`,
      [['Recreate folder and open', () => openSession(id, { ...opts, pane: target, mkdir: true }), true], ['Cancel', () => dismissNotice(target)]],
    );
  }
  if (r.conflict) {
    return setNotice(
      target,
      `This chat is open in ${r.conflict.where}`,
      'Opening it here too would put two processes on the same chat, and their messages can diverge. Close it there first, or work in a separate copy here.',
      [['Open a copy here', () => openSession(id, { pane: target, fork: true }), true], ['Open here anyway', () => openSession(id, { pane: target, force: true })], ['Cancel', () => dismissNotice(target)]],
    );
  }
  const created = terms.get(r.termId) || createTerm(r.termId, { ...r, status: 'starting' });
  displayIn(target, created, opts);
  scheduleRefresh();
}

async function newChat(cwd) {
  closeMenus();
  const pane = freshPane();
  const r = await api('open', { cwd, harness: harness(), theme: palette(), ...termSize(pane) });
  const target = isAttached(pane) ? pane : activePane;
  if (r.error) return setNotice(target, 'Could not start a chat', r.error, [['OK', () => dismissNotice(target)]]);
  const created = terms.get(r.termId) || createTerm(r.termId, { ...r, cwd, status: 'starting' });
  displayIn(target, created);
  scheduleRefresh();
}

async function newTerminal({ update = false } = {}) {
  closeMenus();
  const cwd = activeCwd() || prefs.lastCwd || data.home;
  if (!cwd && !update) return;
  const pane = freshPane();
  const r = await api('shell', { cwd, update, ...termSize(pane) });
  const target = isAttached(pane) ? pane : activePane;
  if (r.error) return setNotice(target, 'Could not open a terminal', r.error, [['OK', () => dismissNotice(target)]]);
  const t = terms.get(r.termId) || createTerm(r.termId, { ...r, status: 'shell' });
  if (prefs.collapsed[t.project]) {
    const next = { ...prefs.collapsed };
    delete next[t.project];
    savePrefs({ collapsed: next });
  }
  await refreshSessions();
  displayIn(target, t);
}

function goHistory(dir) {
  let next = histPos + dir;
  while (next >= 0 && next < history.length) {
    const key = history[next];
    if (key.startsWith('term:')) {
      const termId = key.slice(5);
      if (terms.has(termId)) {
        histPos = next;
        openRow({ shell: true, termId }, { fromHistory: true });
        return;
      }
    } else {
      histPos = next;
      openSession(key, { fromHistory: true });
      return;
    }
    next += dir;
  }
}

function stepChat(dir) {
  if (!visibleRows.length) return;
  const key = activeKey();
  const i = visibleRows.findIndex((r) => r.id === key);
  const next = visibleRows[Math.max(0, Math.min(visibleRows.length - 1, (i < 0 ? -1 : i) + dir))];
  if (next && next.id !== key) {
    const open = next.shell ? paneShowingTerm(next.termId) : paneShowingChat(next.id);
    let pane = open;
    if (!open) {
      // The tab the previous step opened is reused while it still holds just that one item.
      pane = curTab.stepped && leaves().length === 1 ? curTab.root : freshPane();
      tabOf(pane).stepped = true;
    }
    openRow(next, { flash: true, pane });
    requestAnimationFrame(() => document.querySelector(`.row[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' }));
  }
}

function toggleSidebar() {
  savePrefs({ sidebarHidden: !prefs.sidebarHidden });
  applyChrome();
}
function applyTheme() {
  const theme = palette();
  document.documentElement.dataset.theme = theme;
  for (const t of terms.values()) themeTerm(t);
  native('theme:' + activeTheme()); // window background and title bar controls
  wsSend({ t: 'palette', name: palette() }); // for a phone showing one of the chats
}
systemDark.addEventListener('change', () => { if (prefs.theme === 'system') applyTheme(); });
function applyChrome() {
  applyTheme();
  document.body.classList.toggle('no-sidebar', !!prefs.sidebarHidden);
  $('btn-sidebar-2').hidden = !prefs.sidebarHidden;
  document.documentElement.style.setProperty('--side-w', prefs.sidebarWidth + 'px');
  // Interface text scales from its 13.5px base; terminals have their own size.
  document.documentElement.style.setProperty('--ui-scale', String((Number(prefs.uiFontSize) || 13.5) / 13.5));
}

// ---------- menus ----------
function closeMenus() { $('menu').hidden = true; $('popover').hidden = true; menuKeys = null; }
let menuKeys = null;

function showMenu(x, y, items) {
  const m = $('menu');
  m.replaceChildren();
  const buttons = [];
  for (const it of items) {
    if (it === '-') { m.append(el('div', 'msep')); continue; }
    if (it.head) { m.append(el('div', 'mhead', it.head)); continue; }
    const b = el('button', 'mi', it.label);
    if (it.note) b.append(el('small', '', it.note));
    b.onclick = () => { closeMenus(); it.fn(); };
    m.append(b);
    buttons.push(b);
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  let pos = -1;
  menuKeys = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      pos = (pos + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons.forEach((b, i) => b.classList.toggle('cursor', i === pos));
      buttons[pos].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && pos >= 0) {
      e.preventDefault();
      buttons[pos].click();
    }
  };
  document.activeElement?.blur?.();
}
window.addEventListener('keydown', (e) => { if (menuKeys && !$('menu').hidden) menuKeys(e); }, true);
window.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#menu') && !e.target.closest('#popover')) closeMenus();
});

function rowMenu(e, r) {
  const t = liveTermFor(r.id);
  const isPinned = (data.pinned || []).includes(r.id);
  // A new Codex or Freehand chat has no id of its own until its first message.
  if (r.id.startsWith('new-')) {
    return showMenu(e.clientX, e.clientY, [
      { label: 'Open folder in Finder', fn: () => api('reveal', { path: r.cwd }) },
      ...(t ? [{ label: 'Close process', fn: () => api('close', { termId: t.termId }) }] : []),
    ]);
  }
  showMenu(e.clientX, e.clientY, [
    { label: isPinned ? 'Unpin' : 'Pin to top', fn: () => togglePin(r.id) },
    { label: 'Rename…', fn: () => renamePrompt(r) },
    { label: 'Fork into a new copy', fn: () => openSession(r.id, { fork: true }) },
    { label: 'Open in Terminal.app', fn: () => openInTerminal(r.id) },
    { label: 'Open folder in Finder', fn: () => api('reveal', { path: r.cwd }) },
    { label: 'Copy session ID', fn: () => api('clipboard', { text: r.id }) },
    ...(t ? [{ label: 'Close process', fn: () => api('close', { termId: t.termId }) }] : []),
    '-',
    r.hidden
      ? { label: 'Show in sidebar again', fn: () => api('hide', { id: r.id, hidden: false }) }
      : { label: 'Hide from sidebar', fn: () => api('hide', { id: r.id, hidden: true }) },
  ]);
}
function projectMenu(e, g) {
  const hidden = data.hiddenProjects?.[g.path];
  const isPinned = (data.pinnedProjects || []).includes(g.path);
  showMenu(e.clientX, e.clientY, [
    { label: isPinned ? 'Unpin project' : 'Pin project', fn: () => togglePinProject(g.path) },
    { label: `New chat in ${g.name}`, fn: () => newChat(g.path) },
    { label: 'Open folder in Finder', fn: () => api('reveal', { path: g.path }) },
    '-',
    { label: hidden ? 'Show project again' : 'Hide project from sidebar', fn: () => api('hide-project', { path: g.path, hidden: !hidden }) },
  ]);
}
function renamePrompt(r) {
  const pop = $('popover');
  const input = el('input');
  input.id = 'rename-input';
  input.value = r.title;
  pop.replaceChildren(input);
  pop.hidden = false;
  const rowEl = document.querySelector(`.row[data-id="${r.id}"]`)?.getBoundingClientRect();
  pop.style.left = (rowEl ? rowEl.left : 20) + 'px';
  pop.style.top = (rowEl ? rowEl.bottom + 4 : 80) + 'px';
  input.focus();
  input.select();
  input.onkeydown = (e) => {
    if (e.key === 'Enter') { api('rename', { id: r.id, title: input.value.trim() }); closeMenus(); refocus(); }
    e.stopPropagation();
  };
}
async function openInTerminal(id) {
  const t = liveTermFor(id);
  const pane = activePane;
  if (t) {
    setNotice(pane, 'Close it here first?', 'This chat is running in Panecake. Opening it in Terminal too would put two processes on the same chat.', [
      ['Close here and open in Terminal', async () => { await api('close', { termId: t.termId }); pane.notice = null; renderGrid(); setTimeout(() => api('open-terminal', { sessionId: id }), 500); }, true],
      ['Cancel', () => dismissNotice(pane)],
    ]);
    return;
  }
  const r = await api('open-terminal', { sessionId: id });
  if (r.error) setNotice(pane, 'Could not open Terminal', r.error, [['OK', () => dismissNotice(pane)]]);
}

function newChatMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  // This harness's projects first, then folders only the other harnesses have chats in.
  const known = [data.projects, ...Object.values(data.lists || {}).map((l) => l.projects)].flat();
  const projects = known.filter((g, i) => g.path !== '(unknown)' && !g.issue && known.findIndex((o) => o.path === g.path) === i).slice(0, 12);
  showMenu(r.left, r.bottom + 4, [
    { head: (data.harnesses || []).length > 1 ? `Start a new ${harnessName(harness())} chat in` : 'Start a new chat in' },
    ...projects.map((g) => ({ label: g.name, fn: () => newChat(g.path) })),
    '-',
    { label: 'Choose a folder…', fn: async () => { const p = await api('pick-folder', {}); if (p.path) newChat(p.path); else refocus(); } },
  ]);
}

function settingsPopover() {
  const pop = $('popover');
  pop.replaceChildren();
  const num = (label, key, min, max, step, after) => {
    const f = el('label', 'field', label);
    const i = el('input');
    i.type = 'number'; i.min = min; i.max = max; i.step = step; i.value = prefs[key];
    i.onchange = () => { const v = Number(i.value); if (v >= min && v <= max) { savePrefs({ [key]: v }); after?.(); } };
    f.append(i);
    pop.append(f);
  };
  const check = (label, key, hint, after) => {
    const f = el('label', 'field', label);
    const i = el('input');
    i.type = 'checkbox'; i.checked = !!prefs[key];
    i.onchange = () => { savePrefs({ [key]: i.checked }); after?.(); };
    f.append(i);
    pop.append(f);
    if (hint) pop.append(el('div', 'hint', hint));
  };
  const themeField = el('label', 'field', 'Appearance');
  const themeSel = el('select');
  for (const [k, label] of [['system', 'Match macOS'], ['dark', 'Dark'], ['dim', 'Dim (lower contrast)'], ['light', 'Light']]) {
    const o = el('option', '', label); o.value = k; themeSel.append(o);
  }
  themeSel.value = prefs.theme;
  themeSel.onchange = () => { savePrefs({ theme: themeSel.value }); applyTheme(); };
  themeField.append(themeSel);
  pop.append(themeField);
  pop.append(el('div', 'hint', `${(data.harnesses || []).length > 1 ? 'Claude chats' : 'Chats'} use the matching Claude Code theme (Dim uses its ANSI colors theme). A running chat keeps its Claude Code theme, so some of its colors change only when it is reopened.`));
  num('Interface text size', 'uiFontSize', 11, 17, 0.5, applyChrome);
  pop.append(el('div', 'hint', 'Sidebar, tabs, menus and Markdown previews.'));
  const f = el('label', 'field', 'Terminal font');
  const sel = el('select');
  for (const [k, label] of [['system', 'SF Mono'], ['menlo', 'Menlo'], ['jetbrains', 'JetBrains Mono'], ['fira', 'Fira Code'], ['plex', 'IBM Plex Mono']]) {
    const o = el('option', '', label); o.value = k; sel.append(o);
  }
  sel.value = prefs.fontFamily;
  sel.onchange = () => { savePrefs({ fontFamily: sel.value }); applyTermPrefs(); };
  f.append(sel);
  pop.append(f);
  pop.append(el('div', 'hint', 'Terminals need a fixed-width font. Fonts you have not installed fall back to SF Mono.'));
  num('Terminal font size', 'fontSize', 10, 22, 0.5, applyTermPrefs);
  num('Line spacing', 'lineHeight', 1, 1.8, 0.05, applyTermPrefs);
  check('Option key sends Alt', 'optionMeta', 'Off keeps Option typing characters such as @ and # on Turkish, German and other non-US keyboards. On enables shortcuts like Option+P.', applyTermPrefs);
  check('Show automated runs', 'showAutomated', data.hiddenAutomated ? `${data.hiddenAutomated} scripted or SDK runs are hidden.` : null, refreshSessions);
  check('Show hidden and archived', 'showHidden', null, refreshSessions);
  num('Max open processes', 'maxLive', 2, 40, 1);
  pop.append(el('div', 'hint', 'Idle chats past this limit close their process and resume when clicked.'));
  check('Sound when a turn ends', 'sounds', (data.harnesses || []).length > 1 ? 'Claude, Codex and Freehand each sound different. A turn that failed or was interrupted has its own sound, and so does Claude waiting on you.' : 'A turn that failed or was interrupted has its own sound, and so does a chat waiting on you.');
  check('Check for updates', 'updateCheck', `Asks GitHub for the newest release at launch and twice a day. Nothing about you or your chats is sent. You have version ${appVersion}.`, () => { if (!prefs.updateCheck) showUpdate(null); });
  if ((data.harnesses || []).some((h) => h.id === 'freehand')) {
    const b = el('button', 'btn notes-btn', 'Freehand on your phone\u2026');
    b.onclick = (e) => { e.stopPropagation(); closeMenus(); showPhone(); };
    pop.append(b);
  }
  if (hasNotes) {
    const b = el('button', 'btn notes-btn', `What\u2019s new in ${appVersion}`);
    b.onclick = async (e) => { e.stopPropagation(); closeMenus(); showWhatsNew(await api('whats-new')); };
    pop.append(b);
  }
  pop.hidden = false;
  const r = $('btn-settings').getBoundingClientRect();
  pop.style.left = '10px';
  pop.style.top = 'auto';
  pop.style.bottom = (innerHeight - r.top + 6) + 'px';
}

// ---------- Freehand on your phone ----------
// Turns phone access on or off and shows the code to scan. The server does the work
// (phone.mjs); this asks it how things stand every two seconds while it is open.
function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `-3 -3 ${n + 6} ${n + 6}`); // cameras need the empty border
  svg.setAttribute('class', 'qr');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}
function showPhone() {
  $('phone-setup')?.remove();
  const veil = el('div', 'veil');
  veil.id = 'phone-setup';
  const card = el('div', 'wn-card');
  const body = el('div', 'wn-body');
  const actions = el('div', 'wn-actions');
  card.append(el('div', 'wn-title', 'Freehand on your phone'), body, actions);
  veil.append(card);
  let shown = '';
  let timer;
  let closed = false;
  const button = (label, fn, primary) => {
    const b = el('button', 'btn' + (primary ? ' primary-btn' : ''), label);
    b.onclick = fn;
    actions.append(b);
    return b;
  };
  const steps = (...items) => { const ol = el('ol'); ol.append(...items.map((i) => el('li', '', i))); return ol; };
  const draw = (s) => {
    const key = JSON.stringify([s.on, s.state, s.url, s.detail, s.error]);
    if (key === shown || closed) return;
    shown = key;
    body.replaceChildren();
    actions.replaceChildren();
    const off = () => button('Turn off', () => change({ on: false }));
    if (s.error) body.append(el('p', '', s.error));
    else if (!s.on) {
      body.append(
        el('p', '', 'See the Freehand chats open in Panecake on your phone and keep working in them: read along, send messages, answer questions and stop a turn.'),
        el('p', '', 'Your phone reaches this Mac through Tailscale, a private network between your own devices. Nothing is put on the public internet.'),
        el('p', '', 'Freehand runs commands without asking, so anyone who has both the link and access to your Tailscale network can run commands on this Mac.'),
      );
      button('Turn on', () => change({ on: true }), true);
    } else if (s.state === 'on') {
      const link = el('p', 'phone-link', s.url.split('#')[0]);
      body.append(qrSvg(s.url), el('p', '', 'Scan this with your phone\u2019s camera. The phone needs the Tailscale app, signed in to the same account and connected.'), link,
        el('p', 'phone-note', 'Keep this Mac awake and Panecake open. The link stays the same until you choose New link, which also disconnects every phone.'));
      off();
      button('New link', () => change({ renew: true }));
      const copy = button('Copy link', async () => { await api('clipboard', { text: s.url }); copy.textContent = 'Copied'; });
    } else if (s.state === 'missing') {
      body.append(el('p', '', 'Tailscale is not installed on this Mac.'),
        steps('Install Tailscale here and sign in.', 'Install it on your phone and sign in to the same account.', 'The code to scan appears in this window.'));
      off();
      button('Get Tailscale', () => api('open-url', { url: 'https://tailscale.com/download' }), true);
    } else if (s.state === 'signed-out') {
      body.append(el('p', '', 'Tailscale is not connected on this Mac. Open it, sign in and connect. The code to scan then appears here.'));
      off();
    } else if (s.state === 'error') {
      body.append(el('p', '', 'Tailscale could not share the chats with your phone. Panecake keeps trying.'), el('p', 'phone-note', s.detail));
      off();
    } else {
      body.append(el('p', '', 'Connecting to Tailscale\u2026'));
      off();
    }
    button('Close', close, s.state === 'on');
  };
  const ask = async (change) => {
    clearTimeout(timer);
    try { draw(await api('phone', change)); } catch {}
    clearTimeout(timer);
    if (!closed) timer = setTimeout(ask, 2000);
  };
  const change = (what) => { for (const b of actions.children) b.disabled = true; shown = ''; ask(what); };
  // Keys stay with the window, so nothing is typed into the chat behind it.
  const keys = (e) => {
    if (e.metaKey || e.key === 'Tab' || ((e.key === 'Enter' || e.key === ' ') && veil.contains(document.activeElement))) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') close();
  };
  function close() {
    closed = true;
    clearTimeout(timer);
    veil.remove();
    window.removeEventListener('keydown', keys, true);
    refocus();
  }
  veil.addEventListener('mousedown', (e) => { if (e.target === veil) close(); });
  window.addEventListener('keydown', keys, true);
  document.activeElement?.blur?.();
  document.body.append(veil);
  ask();
}

// ---------- updates ----------
// The server checks GitHub; this shows a footer button while a newer release exists.
let appVersion = '';
let updateAvail = null;
function showUpdate(u) {
  updateAvail = u;
  const b = $('btn-update');
  b.hidden = !u || !prefs.updateCheck || prefs.skipUpdate === u.version;
  if (u) b.textContent = `Update to ${u.version}`;
}
function updatePopover() {
  const u = updateAvail;
  const pop = $('popover');
  pop.replaceChildren();
  pop.append(el('div', 'update-title', `Panecake ${u.version} is available`), el('div', 'hint update-sub', `You have ${u.current}.`));
  if (u.canRun) pop.append(el('div', 'hint update-sub', 'Update opens a terminal in Panecake\u2019s folder with the update command typed in. Press Return to run it, then quit and reopen Panecake.'));
  else pop.append(el('div', 'hint update-sub', 'This copy was not installed with git clone, so download the new release from GitHub.'));
  const row = el('div', 'update-actions');
  const btn = (label, cls, fn) => { const b = el('button', cls, label); b.onclick = (e) => { e.stopPropagation(); closeMenus(); fn(); }; row.append(b); };
  if (u.canRun) btn('Update', 'btn primary-btn', () => newTerminal({ update: true }));
  btn('What\u2019s new', 'btn', () => api('open-url', { url: u.url }));
  btn('Skip this version', 'btn', () => { savePrefs({ skipUpdate: u.version }); showUpdate(u); refocus(); });
  pop.append(row);
  pop.hidden = false;
  const r = $('btn-update').getBoundingClientRect();
  pop.style.left = '10px';
  pop.style.top = 'auto';
  pop.style.bottom = (innerHeight - r.top + 6) + 'px';
}

// ---------- what's new ----------
// After an update the server sends the release notes the user has not seen. They
// are Markdown from CHANGELOG.md and go through the same sanitizer as previews.
let hasNotes = false;
function showWhatsNew(w) {
  if (!w?.notes?.length) return;
  $('whatsnew')?.remove();
  const veil = el('div');
  veil.id = 'whatsnew';
  const card = el('div', 'wn-card');
  const several = w.notes.length > 1;
  card.append(el('div', 'wn-title', several ? 'What\u2019s new in Panecake' : `What\u2019s new in Panecake ${w.notes[0].version}`));
  const body = el('div', 'wn-body');
  for (const n of w.notes) {
    if (several) body.append(el('div', 'wn-version', n.version));
    const html = DOMPurify.sanitize(marked.parse(n.text, { gfm: true }), { FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed', 'img', 'video', 'audio'] });
    body.append(...new DOMParser().parseFromString(html, 'text/html').body.childNodes);
  }
  // Nothing in the notes navigates the window; web links open in the browser.
  const link = (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (e.type === 'click' && /^https?:\/\//i.test(href)) api('open-url', { url: href });
  };
  body.addEventListener('click', link);
  body.addEventListener('auxclick', link);
  const ok = el('button', 'btn primary-btn', 'Got it');
  const actions = el('div', 'wn-actions');
  actions.append(ok);
  card.append(body, actions);
  veil.append(card);
  // Keys stay with the popup, so nothing is typed into the chat behind it.
  const keys = (e) => {
    if (e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Enter') close();
  };
  const close = () => {
    veil.remove();
    window.removeEventListener('keydown', keys, true);
    api('whats-new-seen', {});
    refocus();
  };
  ok.onclick = close;
  veil.addEventListener('mousedown', (e) => { if (e.target === veil) close(); });
  window.addEventListener('keydown', keys, true);
  closeMenus();
  document.body.append(veil);
}

function applyTermPrefs() {
  for (const t of terms.values()) {
    t.term.options.fontFamily = FONTS[prefs.fontFamily] || FONTS.system;
    t.term.options.fontSize = prefs.fontSize;
    t.term.options.lineHeight = prefs.lineHeight;
    t.term.options.macOptionIsMeta = !!prefs.optionMeta;
  }
  for (const p of leaves()) { const t = terms.get(p.termId); if (t) fitTerm(t); }
}

// ---------- search ----------
let searchTimer;
$('search').addEventListener('input', () => {
  contentHits = null;
  cursorId = null;
  renderList();
  clearTimeout(searchTimer);
  const q = $('search').value.trim();
  $('search-status').hidden = q.length < 3;
  if (q.length < 3) return;
  $('search-status').textContent = 'Searching inside chats…';
  searchTimer = setTimeout(async () => {
    const r = await api('search?q=' + encodeURIComponent(q));
    if ($('search').value.trim() !== q) return;
    contentHits = new Set(r.ids);
    $('search-status').textContent = `${visibleMatchCount()} chats match`;
    renderList();
    $('search-status').textContent = `${visibleRows.length} chats match`;
  }, 350);
});
function visibleMatchCount() { renderList(); return visibleRows.length; }
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!visibleRows.length) return;
    const i = visibleRows.findIndex((r) => r.id === cursorId);
    const n = (i + (e.key === 'ArrowDown' ? 1 : -1) + visibleRows.length) % visibleRows.length;
    cursorId = visibleRows[n].id;
    renderList();
    document.querySelector(`.row[data-id="${cursorId}"]`)?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const r = visibleRows.find((v) => v.id === cursorId) || visibleRows[0];
    if (r) { clearSearch(); openRow(r, { flash: true }); }
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    clearSearch();
    refocus();
  }
});
function clearSearch() {
  $('search').value = '';
  contentHits = null;
  cursorId = null;
  $('search-status').hidden = true;
  renderList();
}

// ---------- chrome wiring ----------
$('btn-new').onclick = (e) => { e.stopPropagation(); newChatMenu($('btn-new')); };
$('btn-settings').onclick = (e) => {
  e.stopPropagation();
  if (!$('popover').hidden) closeMenus(); else settingsPopover();
};
$('btn-update').onclick = (e) => {
  e.stopPropagation();
  if (!$('popover').hidden) closeMenus(); else updatePopover();
};
$('btn-sidebar-1').onclick = toggleSidebar;
$('btn-sidebar-2').onclick = toggleSidebar;
$('btn-back').onclick = () => goHistory(-1);
$('btn-forward').onclick = () => goHistory(1);
$('btn-fork').onclick = () => activePane.sessionId && openSession(activePane.sessionId, { fork: true, pane: activePane });
$('btn-terminal').onclick = newTerminal;
$('btn-finder').onclick = () => { const p = activePane.mdPath || activeCwd(); if (p) api('reveal', { path: p }); };
$('btn-close-term').onclick = () => {
  if (activePane.mdPath) { removeLeaf(activePane); renderGrid(); refocus(); }
  else if (activePane.termId) api('close', { termId: activePane.termId });
};

// The title bar is web content, so the native shell moves the window on request.
for (const area of document.querySelectorAll('.drag')) {
  area.addEventListener('mousedown', (e) => {
    if (e.button === 0 && !e.target.closest('button')) native('drag');
  });
  area.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) native('zoom'); });
}

// Sidebar resize.
$('resizer').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const move = (ev) => {
    const w = Math.max(200, Math.min(520, ev.clientX));
    document.documentElement.style.setProperty('--side-w', w + 'px');
    prefs.sidebarWidth = w;
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    savePrefs({ sidebarWidth: prefs.sidebarWidth });
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
});

// Hooks for the native shell.
window.panecakeBusyCount = () => [...terms.values()].filter((t) => t.status === 'busy' || t.status === 'waiting').length;
window.panecakeDrop = (paths) => {
  const t = terms.get(activePane.termId);
  if (!t) return;
  pastePaths(t, paths);
  t.term.focus();
};

// Keep relative times and live marks fresh.
setInterval(renderList, 60000);

(async function start() {
  const s = await api('state');
  prefs = { ...PREF_DEFAULTS, ...s.prefs };
  appVersion = s.version || '';
  hasNotes = !!s.hasNotes;
  applyChrome();
  showUpdate(s.update);
  showWhatsNew(s.whatsNew);
  await refreshSessions();
  connect();
  await connected;
  // The saved layout and the chats to resume are ids, and an id means nothing until its
  // chat is indexed. After an update that changes how transcripts are read, that takes
  // some seconds, and restoring before it is done would drop every chat not yet read.
  if (!data.ready) renderGrid();
  while (!data.ready) {
    await new Promise((r) => setTimeout(r, 500));
    try { await refreshSessions(); } catch {}
  }
  await restoreLayout();
  await resumeBackgroundChats(s.liveChats || []);
})();
