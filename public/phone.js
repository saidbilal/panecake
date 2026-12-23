// The phone page: the Freehand chats open in Panecake, and one of them at a time as a live
// terminal sized for this screen. It shows what the real CLI draws and sends it keys;
// phone.mjs is the other end.
'use strict';
const TOKEN = location.hash.slice(1);
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let ws = null;
let chats = null; // null until the first list arrives
let open = null; // id of the chat on screen
let covered = false; // the chat on screen is shown elsewhere, or has ended
let theme = 'dark';
const drafts = new Map(); // chat id -> text not sent yet

// ---------- connection ----------
const connected = () => ws?.readyState === 1;
const send = (o) => { if (connected()) ws.send(JSON.stringify(o)); return connected(); };
let retry;
function connect() {
  clearTimeout(retry);
  if (ws && ws.readyState < 2) return;
  const sock = ws = new WebSocket(`ws://${location.host}/ws?token=${TOKEN}`);
  sock.onopen = () => { offline(null); if (open && !covered) watch(); };
  sock.onmessage = (ev) => { if (sock === ws) receive(JSON.parse(ev.data)); };
  sock.onclose = async () => {
    if (sock !== ws) return;
    updateSend();
    if (document.hidden) return; // connects again when the page is back in front
    // A refused connection looks like a lost one, so ask which it was.
    let old = false;
    try { old = (await fetch('/link', { headers: { 'x-panecake-token': TOKEN }, signal: AbortSignal.timeout(4000) })).status === 403; } catch {}
    if (sock !== ws) return;
    if (old) return offline('This link no longer works. In Panecake on your Mac, open Settings, then Freehand on your phone, and scan the new code.');
    offline('Can’t reach your Mac. Check that it is awake, Panecake is open, and Tailscale is on here. Trying again…');
    retry = setTimeout(connect, 2000);
  };
}
function offline(text) {
  $('offline').hidden = !text;
  $('offline').textContent = text || '';
  updateSend();
}
// A page out of sight gives the chat back to the Mac, and takes it again when it returns.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { send({ t: 'leave' }); return; }
  if (!connected()) connect();
  else if (open && !covered) watch();
});

function receive(m) {
  if (m.t === 'chats') {
    chats = m.chats;
    if (m.theme !== theme) { theme = m.theme; applyTheme(); }
    renderList();
    renderHead();
  } else if (m.id !== open) return;
  else if (m.t === 'screen') { term.reset(); term.write(m.d); }
  else if (m.t === 'out') term.write(m.d);
  else if (m.t === 'taken') cover('This chat is in use on another screen.', 'Use it here', () => { cover(null); watch(); });
  else if (m.t === 'gone') cover('This chat was closed on your Mac.', 'All chats', () => history.back());
}

// ---------- terminal ----------
const term = new Terminal({
  allowProposedApi: true, disableStdin: true, cursorBlink: false, scrollback: 5000,
  fontFamily: 'ui-monospace, "SF Mono", Menlo, "Roboto Mono", monospace',
  fontSize: Math.min(innerWidth, innerHeight) >= 700 ? 13 : 12, lineHeight: 1.2, drawBoldTextInBrightColors: false,
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.loadAddon(new Unicode11Addon.Unicode11Addon());
term.unicode.activeVersion = '11';
term.open($('term'));
// Nothing the terminal itself would answer is sent: the one on the Mac already does that.

function applyTheme() {
  const p = TERM_THEMES[theme] || TERM_THEMES.dark;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty('--bg', p.background);
  document.documentElement.style.setProperty('--text', p.foreground);
  term.options.theme = p;
}

function watch() {
  fit.fit();
  send({ t: 'watch', id: open, cols: term.cols, rows: term.rows });
}
let fitTimer;
new ResizeObserver(() => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    if (!open || covered) return;
    fit.fit();
    send({ t: 'resize', cols: term.cols, rows: term.rows });
  }, 120);
}).observe($('screen'));

// The keyboard covers the page instead of shrinking it on iOS, so follow the visible part.
const view = window.visualViewport;
function followKeyboard() {
  document.documentElement.style.setProperty('--h', view.height + 'px');
  document.body.classList.toggle('typing', document.activeElement === $('text') && view.height < innerHeight * 0.8);
  window.scrollTo(0, 0);
}
view?.addEventListener('resize', followKeyboard);
view?.addEventListener('scroll', () => window.scrollTo(0, 0));

// A drag scrolls. Freehand scrolls its own conversation when the mouse wheel is reported to
// it, three lines a step; before its full screen starts, the terminal's own history moves.
let dragY = null;
$('screen').addEventListener('touchstart', (e) => { dragY = e.touches.length === 1 ? e.touches[0].clientY : null; }, { passive: true });
$('screen').addEventListener('touchmove', (e) => {
  if (dragY === null || covered) return;
  e.preventDefault();
  const step = 3 * ($('term').clientHeight / term.rows);
  const n = Math.trunc((e.touches[0].clientY - dragY) / step);
  if (!n) return;
  dragY += n * step;
  if (term.modes.mouseTrackingMode !== 'none') {
    const at = `${Math.ceil(term.cols / 2)};${Math.ceil(term.rows / 3)}`;
    key(`\x1b[<${n > 0 ? 64 : 65};${at}M`.repeat(Math.min(Math.abs(n), 10)));
  } else if (term.buffer.active.type === 'alternate') key(n > 0 ? '\x1b[5~' : '\x1b[6~');
  else term.scrollLines(-3 * n);
}, { passive: false });
// A tap puts the keyboard away.
$('screen').addEventListener('click', () => $('text').blur());

// ---------- typing ----------
const key = (d) => send({ t: 'input', d });
const arrow = (c) => () => (term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + c;
const KEYS = { esc: () => '\x1b', tab: () => '\t', enter: () => '\r', up: arrow('A'), down: arrow('B'), right: arrow('C'), left: arrow('D') };
for (const b of document.querySelectorAll('#keys button')) {
  b.addEventListener('pointerdown', (e) => e.preventDefault()); // keeps the keyboard as it is
  b.onclick = () => { if (!covered) key(KEYS[b.dataset.key]()); };
}

const text = $('text');
function sizeText() {
  text.style.height = 'auto';
  text.style.height = Math.min(text.scrollHeight + 2, 132) + 'px';
}
function updateSend() { $('send').disabled = !connected() || covered || !text.value.trim(); }
text.addEventListener('input', () => { drafts.set(open, text.value); sizeText(); updateSend(); });
text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } });
$('send').addEventListener('pointerdown', (e) => e.preventDefault());
$('composer').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
function submit() {
  // Control characters would act as keys. Several lines go in as one paste, or each line
  // break would send what came before it.
  const said = text.value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
  if (!said || covered || !connected()) return;
  key(said.includes('\n') && term.modes.bracketedPasteMode ? `\x1b[200~${said}\x1b[201~` : said.replace(/\n/g, ' '));
  key('\r');
  text.value = '';
  drafts.delete(open);
  sizeText();
  updateSend();
}

// ---------- views ----------
const WORDS = { busy: 'Working', starting: 'Starting' };
function mark(node, status) { node.className = 'mark ' + (WORDS[status] ? 'busy' : 'idle'); }

function renderList() {
  const box = $('chats');
  if (!chats.length) return box.replaceChildren(el('p', 'empty', 'No Freehand chats are open in Panecake. Open or start one on your Mac and it appears here.'));
  box.replaceChildren(...chats.map((c) => {
    const row = el('button', 'chat');
    const names = el('div', 'names');
    names.append(el('span', '', c.title), el('span', '', [c.project, WORDS[c.status]].filter(Boolean).join(' · ')));
    const m = el('span');
    mark(m, c.status);
    row.append(m, names);
    row.onclick = () => { history.pushState({ chat: c.id }, ''); show(c.id); };
    return row;
  }));
}
function renderHead() {
  const c = chats?.find((o) => o.id === open);
  if (!c) return;
  $('chat-title').textContent = c.title;
  $('chat-sub').textContent = [c.project, WORDS[c.status]].filter(Boolean).join(' · ');
  mark($('chat-mark'), c.status);
}
function cover(words, label, fn) {
  covered = !!words;
  $('cover').hidden = !words;
  $('cover-text').textContent = words || '';
  $('cover-btn').textContent = label || '';
  $('cover-btn').onclick = fn || null;
  updateSend();
}
function show(id) {
  if (open && open !== id) send({ t: 'leave' });
  open = id;
  $('list-view').hidden = !!id;
  $('chat-view').hidden = !id;
  cover(null);
  if (!id) { text.blur(); return; }
  text.value = drafts.get(id) || '';
  sizeText();
  updateSend();
  renderHead();
  term.reset();
  watch();
}
$('back').onclick = () => history.back();
window.addEventListener('popstate', (e) => show(e.state?.chat || null));

history.replaceState(null, ''); // a reload starts at the list
applyTheme();
if (TOKEN) connect();
else offline('This link is incomplete. Scan the code in Panecake’s settings on your Mac.');
