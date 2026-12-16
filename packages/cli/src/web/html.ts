import type {
  ActivityEntry,
  AutomationRow,
  BoardOverview,
  BoardView,
  ThreadDetail,
  ThreadRow,
  TimelineEntry,
  WorkspaceGroup,
} from "./board.js";
import type { OpenAsk } from "./actions.js";

const FONTS = `--font-ui: "Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, -apple-system, sans-serif;
  --font-mono: "Cascadia Code", "Consolas", "SF Mono", ui-monospace, monospace;`;

const STYLE = `
:root {
  color-scheme: dark;
  ${FONTS}
  --bg: #0d1017; --surface: #151a23; --surface-2: #1b2230; --border: #262f3f;
  --text: #dfe5ef; --muted: #8b97ab; --accent: #7aa2f7; --accent-soft: rgba(122, 162, 247, 0.14);
  --ok: #9ece6a; --warn: #e0af68; --err: #f7768e; --info: #7dcfff; --hook: #bb9af7;
  --radius: 10px; --gap: 16px;
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --bg: #f6f7f9; --surface: #ffffff; --surface-2: #eef1f5; --border: #d8dee7;
    --text: #1d2430; --muted: #5f6b7d; --accent: #2f6feb; --accent-soft: rgba(47, 111, 235, 0.12);
    --ok: #3d8b40; --warn: #a86b00; --err: #c02a3a; --info: #0a6f9e; --hook: #7a4fbf;
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.55 var(--font-ui); }
button, input, select { font: inherit; color: inherit; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }
.mono { font-family: var(--font-mono); font-size: 12.5px; }
.muted { color: var(--muted); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }

.app { display: grid; grid-template-columns: 320px minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); height: 100vh; }
.topbar { grid-column: 1 / -1; display: flex; gap: 18px; align-items: center; padding: 10px 16px; background: var(--surface); border-bottom: 1px solid var(--border); }
.topbar h1 { font-size: 15px; margin: 0; letter-spacing: 0.04em; }
.topbar .field { display: flex; gap: 6px; align-items: baseline; min-width: 0; }
.topbar .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
.topbar .value { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 34ch; }
.topbar .spacer { flex: 1; }
.nav { display: flex; gap: 4px; }
.nav a { padding: 3px 9px; border-radius: 999px; color: var(--muted); font-size: 12.5px; }
.nav a:hover { background: var(--surface-2); text-decoration: none; }
.nav a[aria-current="page"] { background: var(--accent-soft); color: var(--accent); }
.board { display: flex; flex-direction: column; gap: 10px; }
.ws { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.ws > summary { cursor: pointer; padding: 10px 12px; display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr) auto; gap: 12px; align-items: center; }
.ws .repo { font-weight: 600; }
.ws .path { color: var(--muted); font-size: 11.5px; word-break: break-all; }
.ws .stats { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
.ws .body { padding: 4px 12px 12px; border-top: 1px solid var(--border); }
.ws .body ul { margin: 6px 0 0; padding-left: 18px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; margin-top: 18px; }
.card { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); padding: 12px 14px; }
.card h2 { margin: 0 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
.card table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.card td, .card th { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--border); vertical-align: top; }

.sidebar { border-right: 1px solid var(--border); background: var(--surface); overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.sidebar .filters { display: flex; gap: 8px; }
.sidebar input[type=search] { flex: 1; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); }
.sidebar select { padding: 6px 8px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); }
.group-title { display: flex; justify-content: space-between; align-items: center; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.09em; margin: 10px 2px 4px; }
.thread-list { display: flex; flex-direction: column; gap: 4px; list-style: none; margin: 0; padding: 0; }
.thread { display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 8px; padding: 8px 9px; border-radius: 8px; border: 1px solid transparent; cursor: pointer; background: transparent; text-align: left; width: 100%; }
.thread:hover { background: var(--surface-2); }
.thread[aria-current="true"] { background: var(--accent-soft); border-color: var(--accent); }
.thread .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.thread .meta { color: var(--muted); font-size: 11.5px; display: flex; gap: 8px; flex-wrap: wrap; }
.thread .icon { text-align: center; font-family: var(--font-mono); }
.icon-working { color: var(--warn); } .icon-needs-you { color: var(--err); } .icon-waiting { color: var(--info); }
.icon-idle { color: var(--ok); } .icon-failed { color: var(--err); } .icon-archived { color: var(--muted); }

.main { display: flex; flex-direction: column; min-width: 0; overflow: hidden; }
.main-head { padding: 14px 18px 10px; border-bottom: 1px solid var(--border); background: var(--surface); }
.main-head h2 { margin: 0; font-size: 16px; }
.main-head .meta { color: var(--muted); font-size: 12px; display: flex; gap: 14px; flex-wrap: wrap; margin-top: 4px; }
.main-body { flex: 1; overflow: auto; padding: 14px 18px 24px; }
.badge { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--border); background: var(--surface-2); }
.badge.ok { color: var(--ok); border-color: var(--ok); } .badge.warn { color: var(--warn); border-color: var(--warn); }
.badge.err { color: var(--err); border-color: var(--err); } .badge.info { color: var(--info); border-color: var(--info); }

.toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
.toolbar input[type=search] { flex: 1 1 240px; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); }
.toolbar select { padding: 6px 8px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); }
.toolbar .count { color: var(--muted); font-size: 12px; }

.timeline { display: flex; flex-direction: column; gap: 6px; }
.ev { border-left: 3px solid var(--border); background: var(--surface); border-radius: 8px; padding: 8px 10px; }
.ev .head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.ev .type { font-family: var(--font-mono); font-size: 11px; padding: 0 6px; border-radius: 4px; background: var(--surface-2); color: var(--text); }
.ev .text { white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 4px; }
.ev details > summary { cursor: pointer; color: var(--accent); font-size: 12px; margin-top: 4px; }
.ev details pre { margin: 6px 0 0; padding: 8px; background: var(--surface-2); border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--font-mono); font-size: 12.5px; }
.grp-user { border-left-color: var(--info); } .grp-assistant { border-left-color: var(--ok); }
.grp-tool { border-left-color: var(--hook); } .grp-permission { border-left-color: var(--warn); }
.grp-hook { border-left-color: var(--hook); } .grp-error { border-left-color: var(--err); }
.grp-gate { border-left-color: var(--accent); } .grp-automation { border-left-color: var(--warn); }
.grp-warn { border-left-color: var(--warn); }

.asks { display: flex; flex-direction: column; gap: 10px; margin-bottom: 14px; }
.ask { border: 1px solid var(--border); border-left: 4px solid var(--info); border-radius: var(--radius); padding: 12px; background: var(--surface); }
.ask h3 { margin: 0 0 6px; font-size: 14px; }
.ask .context { white-space: pre-wrap; overflow-wrap: anywhere; margin-bottom: 10px; }
.ask .options { display: flex; flex-direction: column; gap: 6px; }
.ask button { text-align: left; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); cursor: pointer; }
.ask button:hover:enabled { border-color: var(--accent); }
.ask button.recommended { border-color: var(--accent); box-shadow: inset 3px 0 0 var(--accent); }
.ask button .star { color: var(--accent); margin-left: 6px; font-size: 12px; }
.ask button:disabled { opacity: 0.55; cursor: progress; }

.composer { display: flex; gap: 8px; align-items: center; padding: 10px 18px; border-top: 1px solid var(--border); background: var(--surface); flex-wrap: wrap; }
.composer input[type=text] { flex: 1 1 320px; padding: 9px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); }
.composer button { padding: 8px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); cursor: pointer; }
.composer button:hover:enabled { border-color: var(--accent); }
.composer button.danger { border-color: var(--err); color: var(--err); }
.composer button:disabled { opacity: 0.55; cursor: progress; }
.composer .note { font-size: 12px; color: var(--muted); }
.composer .note.err { color: var(--err); }
.composer .note.ok { color: var(--ok); }

.empty, .loading, .error { padding: 18px; border: 1px dashed var(--border); border-radius: var(--radius); color: var(--muted); background: var(--surface); }
.error { color: var(--err); border-color: var(--err); }

.help { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55); display: none; align-items: center; justify-content: center; padding: 24px; }
.help[open] { display: flex; }
.help .panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px 20px; max-width: 460px; width: 100%; }
.help h2 { margin: 0 0 10px; font-size: 15px; }
.help dl { display: grid; grid-template-columns: 90px 1fr; gap: 6px 12px; margin: 0; }
.help dt { font-family: var(--font-mono); color: var(--accent); }
.help dd { margin: 0; color: var(--muted); }

footer { color: var(--muted); font-size: 11.5px; padding: 6px 18px 12px; }

@media (max-width: 900px) {
  .app { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(0, 1fr); height: auto; min-height: 100vh; }
  .sidebar { border-right: none; border-bottom: 1px solid var(--border); max-height: 42vh; }
  .topbar { flex-wrap: wrap; gap: 10px; }
  .main { min-height: 60vh; }
  .composer { position: sticky; bottom: 0; }
}
`;

const CLIENT = String.raw`
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
const params = new URLSearchParams(location.search);
const token = params.get('token') || '';
const writable = document.body.dataset.writable === 'true' && token !== '';
const state = { threads: [], needsYou: {}, selected: document.body.dataset.thread || '', events: [], asks: [], query: '', filter: 'all', stick: true, busy: false };
const GROUPS = [['working', 'working', '◐'], ['needs-you', 'needs-you', '!'], ['waiting', 'waiting', '◔'], ['idle', 'idle', '●'], ['failed', 'failed', '✕']];

function groupOf(thread) {
  if (state.needsYou[thread.id]) return 'needs-you';
  if (thread.status === 'archived') return 'archived';
  const known = ['working', 'waiting', 'idle', 'failed'];
  return known.includes(thread.status) ? thread.status : 'idle';
}

function setLive(kind, text) {
  const node = document.getElementById('live');
  if (!node) return;
  node.className = 'badge ' + kind;
  node.textContent = text;
}

function renderSidebar() {
  const list = document.getElementById('thread-list');
  if (!list) return;
  const q = state.query.trim().toLowerCase();
  const filtered = state.threads.filter((thread) => q === '' || (thread.title + ' ' + thread.id + ' ' + thread.model).toLowerCase().includes(q));
  list.replaceChildren();
  let shown = 0;
  for (const [key, label, icon] of GROUPS) {
    const rows = filtered.filter((thread) => groupOf(thread) === key);
    if (rows.length === 0) continue;
    const title = el('div', 'group-title');
    title.append(el('span', '', label), el('span', '', String(rows.length)));
    list.append(title);
    for (const thread of rows) {
      const button = el('button', 'thread');
      button.type = 'button';
      button.setAttribute('aria-current', String(thread.id === state.selected));
      button.setAttribute('aria-label', label + ': ' + thread.title);
      button.append(el('span', 'icon icon-' + key, icon));
      const body = el('span');
      body.append(el('span', 'title', thread.title));
      const meta = el('span', 'meta');
      meta.append(el('span', '', thread.model || '—'), el('span', '', thread.costText || ''), el('span', '', thread.updatedAt.replace('T', ' ').slice(5, 16)));
      body.append(meta);
      button.append(body);
      button.onclick = () => selectThread(thread.id);
      list.append(button);
      shown += 1;
    }
  }
  if (shown === 0) {
    const empty = el('div', 'empty');
    empty.textContent = state.query ? '没有匹配的线程（清空搜索重试）' : '还没有线程：harness thread new "…" 或 harness crew new "…"';
    list.append(empty);
  }
  const count = document.getElementById('thread-count');
  if (count) count.textContent = String(state.threads.length);
}

function renderTopbar() {
  const workspace = document.getElementById('top-workspace');
  if (workspace && state.workspace) workspace.textContent = state.workspace;
  const daemon = document.getElementById('top-daemon');
  if (daemon) {
    const running = state.daemon && state.daemon.running;
    daemon.className = 'badge ' + (running ? 'ok' : '');
    daemon.textContent = running ? 'daemon running' : 'daemon idle';
  }
  const thread = state.threads.find((item) => item.id === state.selected);
  const model = document.getElementById('top-model');
  if (model) model.textContent = thread ? thread.model : '—';
  const cost = document.getElementById('top-cost');
  if (cost && state.total) cost.textContent = state.total;
}

function renderHead() {
  const thread = state.threads.find((item) => item.id === state.selected);
  const title = document.getElementById('thread-title');
  const meta = document.getElementById('thread-meta');
  if (!title || !meta) return;
  if (!thread) {
    title.textContent = '选择一个线程';
    meta.replaceChildren();
    return;
  }
  title.textContent = thread.title;
  meta.replaceChildren(
    el('span', 'mono', thread.id),
    el('span', 'badge ' + (thread.status === 'failed' ? 'err' : thread.status === 'idle' ? 'ok' : 'info'), thread.status),
    el('span', '', thread.model),
    el('span', '', thread.costText),
    el('span', '', 'updated ' + thread.updatedAt.replace('T', ' ').slice(0, 19)),
  );
  const cancel = document.getElementById('cancel');
  if (cancel) cancel.hidden = !writable || !(thread.status === 'working' || thread.status === 'waiting' || !!state.needsYou[thread.id]);
}

function lines(text) { return String(text).split(/\r?\n/); }

function entryNode(event, key) {
  const wrap = el('div', 'ev grp-' + event.group);
  wrap.dataset.type = event.type;
  wrap.dataset.group = event.group;
  const head = el('div', 'head');
  head.append(el('span', '', event.at.replace('T', ' ').slice(0, 19)), el('span', 'type', event.type));
  if (event.tool) {
    head.append(el('span', 'mono', event.tool));
    head.append(el('span', 'badge ' + (event.ok ? 'ok' : 'err'), event.ok ? 'ok' : 'failed'));
    if (typeof event.ms === 'number') head.append(el('span', '', event.ms + 'ms'));
  }
  head.append(el('span', 'muted', event.source));
  wrap.append(head);
  if (event.type === 'assistant_message' || event.type === 'user_message') {
    wrap.append(el('div', 'text', event.summary));
  } else if (event.detail && (lines(event.detail).length > 5 || event.detail.length > 400)) {
    const details = el('details');
    const preview = lines(event.detail).slice(0, 5).join('\n');
    details.append(el('summary', '', preview + ' … (展开全文)'), el('pre', '', event.detail));
    wrap.append(details);
  } else {
    wrap.append(el('div', 'text', event.summary));
  }
  wrap.dataset.key = String(key);
  return wrap;
}

function visible(event) {
  const q = state.query.trim().toLowerCase();
  if (state.filter !== 'all' && event.group !== state.filter) return false;
  if (q === '') return true;
  return (event.summary + ' ' + event.type + ' ' + (event.tool || '')).toLowerCase().includes(q);
}

function renderTimeline() {
  const list = document.getElementById('timeline');
  if (!list) return;
  const shown = state.events.filter(visible);
  list.replaceChildren(...shown.map((event, index) => entryNode(event, index)));
  const count = document.getElementById('event-count');
  if (count) count.textContent = shown.length + ' / ' + state.events.length + ' 条';
  if (shown.length === 0) {
    const empty = el('div', 'empty');
    empty.textContent = state.events.length === 0 ? '这个线程还没有事件' : '没有匹配的事件（清空搜索或切回 all）';
    list.append(empty);
  }
  const body = document.getElementById('main-body');
  if (body && state.stick) body.scrollTop = body.scrollHeight;
}

function askCard(ask) {
  const card = el('div', 'ask');
  card.append(el('h3', '', ask.title), el('div', 'context', ask.context));
  const options = el('div', 'options');
  ask.options.forEach((option, index) => {
    const label = typeof option === 'string' ? option : option.label;
    const button = el('button', index === ask.recommended ? 'recommended' : '');
    button.type = 'button';
    button.setAttribute('aria-label', label + (index === ask.recommended ? ' (推荐)' : ''));
    button.append(document.createTextNode(label));
    if (typeof option === 'object' && option && option.does) button.append(el('span', 'muted', ' — ' + option.does));
    if (index === ask.recommended) button.append(el('span', 'star', '★ recommended'));
    button.onclick = () => act('decision', { askId: ask.askId, answer: label }, button);
    options.append(button);
  });
  card.append(options);
  return card;
}

function renderAsks() {
  const host = document.getElementById('asks');
  if (!host) return;
  host.replaceChildren(...state.asks.map(askCard));
  host.hidden = state.asks.length === 0;
}

function note(kind, text) {
  const node = document.getElementById('action-note');
  if (!node) return;
  node.className = 'note ' + kind;
  node.textContent = text;
}

async function act(action, body, button) {
  if (state.busy) return;
  state.busy = true;
  if (button) button.disabled = true;
  note('', action + ' …');
  try {
    const threadId = state.selected;
    const response = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-harness-token': token },
      body: JSON.stringify(body || {}),
    });
    const data = await response.json().catch(() => ({ error: 'unreadable response' }));
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    note('ok', action + ' ok · ' + (data.detail || data.thread.status));
    await loadThreads();
    await loadThread(threadId, { keepScroll: true });
  } catch (error) {
    note('err', action + ' failed: ' + error.message);
  } finally {
    state.busy = false;
    if (button) button.disabled = false;
  }
}

async function loadThreads() {
  try {
    const data = await (await fetch('/api/threads', { cache: 'no-store' })).json();
    state.threads = data.threads || [];
    state.needsYou = data.needsYou || {};
    state.daemon = data.daemon || { running: false };
    state.workspace = data.workspace || state.workspace;
    state.total = data.total || state.total;
    if (!state.selected && state.threads.length > 0) state.selected = (params.get('thread') || state.threads[0].id);
    renderSidebar();
    renderTopbar();
    renderHead();
    setLive('ok', 'live · ' + new Date().toLocaleTimeString());
  } catch (error) {
    setLive('err', 'refresh failed: ' + error.message);
  }
}

async function loadThread(id, options) {
  if (!id) return;
  const body = document.getElementById('main-body');
  if (!body) return;
  try {
    const detail = await (await fetch('/api/threads/' + encodeURIComponent(id), { cache: 'no-store' })).json();
    if (detail.error) throw new Error(detail.error);
    state.selected = id;
    state.events = detail.events || [];
    state.asks = detail.asks || [];
    if (!options || !options.keepScroll) state.stick = true;
    if (history.replaceState) history.replaceState(null, '', '/t/' + encodeURIComponent(id) + (token ? '?token=' + encodeURIComponent(token) : ''));
    renderTimeline();
    renderAsks();
    renderHead();
  } catch (error) {
    setLive('err', 'thread failed: ' + error.message);
    const list = document.getElementById('timeline');
    if (list) {
      const box = el('div', 'error');
      box.textContent = '加载线程失败：' + error.message;
      list.replaceChildren(box);
    }
  }
}

async function selectThread(id, options) {
  if (!state.threads.some((thread) => thread.id === id)) return;
  state.selected = id;
  state.filter = 'all';
  const filter = document.getElementById('event-filter');
  if (filter) filter.value = 'all';
  renderSidebar();
  renderHead();
  await loadThread(id, options);
}

function stepThread(delta) {
  const ids = state.threads.map((thread) => thread.id);
  if (ids.length === 0) return;
  const at = ids.indexOf(state.selected);
  const next = ids[Math.max(0, Math.min(ids.length - 1, at + delta))];
  if (next && next !== state.selected) selectThread(next);
}

const help = document.getElementById('help');
function toggleHelp(force) {
  if (!help) return;
  const open = force !== undefined ? force : !help.hasAttribute('open');
  if (open) help.setAttribute('open', ''); else help.removeAttribute('open');
  const panel = help.querySelector('.panel');
  if (open && panel) panel.focus();
}

document.addEventListener('keydown', (event) => {
  const target = event.target;
  const typing = target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA');
  if (event.key === 'Escape') {
    if (help && help.hasAttribute('open')) { toggleHelp(false); return; }
    if (typing) { target.blur(); return; }
    return;
  }
  if (event.key === '?' && !typing) { event.preventDefault(); toggleHelp(); return; }
  if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'j') { event.preventDefault(); stepThread(1); }
  else if (event.key === 'k') { event.preventDefault(); stepThread(-1); }
  else if (event.key === '/') { event.preventDefault(); const search = document.getElementById('search'); if (search) { search.focus(); search.select(); } }
  else if (event.key === 'r') { event.preventDefault(); refresh(); }
});

async function refresh() {
  await loadThreads();
  if (state.selected) await loadThread(state.selected, { keepScroll: true });
}

const search = document.getElementById('search');
if (search) search.oninput = () => { state.query = search.value; renderSidebar(); renderTimeline(); };
const filter = document.getElementById('event-filter');
if (filter) filter.onchange = () => { state.filter = filter.value; renderTimeline(); };
const body = document.getElementById('main-body');
if (body) body.onscroll = () => { state.stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40; };
const cancel = document.getElementById('cancel');
if (cancel) cancel.onclick = () => act('cancel', {}, cancel);
const send = document.getElementById('send');
if (send) send.onclick = () => {
  const input = document.getElementById('message');
  if (!input || input.value.trim() === '') return;
  const text = input.value;
  input.value = '';
  act('message', { text }, send);
};
if (help) help.onclick = (event) => { if (event.target === help) toggleHelp(false); };

setLive('', 'loading');
renderTimeline();
loadThreads().then(() => loadThread(state.selected)).catch((error) => setLive('err', 'load failed: ' + error.message));
setInterval(() => { refresh().catch(() => {}); }, 3000);
`;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface AppData {
  overview: BoardOverview;
  selected?: ThreadDetail;
}

export function renderApp(data: AppData, meta: { host: string; port: number; writable?: boolean }): string {
  const { overview, selected } = data;
  const writable = meta.writable === true;
  const thread = selected?.thread;
  const mode = writable ? "read + write" : "read-only";

  return page(
    thread ? `${thread.title} · harness` : "harness board",
    `<div class="app">
  <header class="topbar">
    <h1>harness</h1>
    ${renderNav("threads")}
    <div class="field"><span class="label">repo</span><span class="value mono" id="top-workspace">${escapeHtml(overview.workspace)}</span></div>
    <div class="field"><span class="label">model</span><span class="value mono" id="top-model">${escapeHtml(thread?.model ?? "—")}</span></div>
    <div class="field"><span class="label">cost</span><span class="value" id="top-cost">${escapeHtml(overview.total.text)}</span></div>
    <span class="badge ${overview.daemon.running ? "ok" : ""}" id="top-daemon">${overview.daemon.running ? "daemon running" : "daemon idle"}</span>
    <span class="badge ${writable ? "warn" : ""}">${escapeHtml(mode)}</span>
    <span class="spacer"></span>
    <span class="badge" id="live">starting</span>
  </header>

  <aside class="sidebar">
    <div class="filters">
      <input id="search" type="search" placeholder="搜索线程（/）" aria-label="搜索线程">
      <span class="badge" id="thread-count">${overview.threads.length}</span>
    </div>
    <div id="thread-list">
      ${renderSidebarGroups(overview)}
    </div>
  </aside>

  <main class="main">
    <div class="main-head">
      <h2 id="thread-title">${escapeHtml(thread?.title ?? "选择一个线程")}</h2>
      <div class="meta" id="thread-meta">${renderHeadMeta(thread, overview)}</div>
    </div>
    <div class="main-body" id="main-body">
      <div class="asks" id="asks"${selected && selected.asks.length > 0 ? "" : " hidden"}>
        ${(selected?.asks ?? []).map(renderAsk).join("\n")}
      </div>
      <div class="toolbar">
        <select id="event-filter" aria-label="按类型过滤事件">
          ${["all", "user", "assistant", "tool", "permission", "hook", "error", "gate", "automation", "meta"]
            .map((group) => `<option value="${group}">${group === "all" ? "全部类型" : group}</option>`)
            .join("")}
        </select>
        <span class="count" id="event-count">${selected ? `${selected.events.length} 条` : "—"}</span>
        <span class="spacer"></span>
        <span class="muted">j / k 切换 · / 搜索 · r 刷新 · ? 快捷键</span>
      </div>
      <div class="timeline" id="timeline">
        ${selected ? selected.events.map(renderTimelineEntry).join("\n") : '<div class="empty">左侧选择一个线程，或运行 harness thread new "…"</div>'}
      </div>
      <div class="cards">
        <div class="card" id="automations"><h2>自动化</h2>${renderAutomationCard(overview.automations)}</div>
        <div class="card" id="memory"><h2>记忆</h2>${renderMemoryCard(overview.memory)}</div>
      </div>
    </div>
    ${
      writable
        ? `<div class="composer">
      <button id="cancel" class="danger" type="button" aria-label="cancel thread"${thread && (thread.status === "working" || thread.status === "waiting" || (selected?.asks.length ?? 0) > 0) ? "" : " hidden"}>取消线程</button>
      <input id="message" type="text" placeholder="给这个线程发消息（会唤醒它）" aria-label="给线程发消息">
      <button id="send" type="button" aria-label="send message">发送</button>
      <span class="note" id="action-note"></span>
    </div>`
        : `<div class="composer"><span class="note">只读：用 --allow-write 启动后才能取消、发消息、回答 ask</span></div>`
    }
  </main>
</div>

<div class="help" id="help" role="dialog" aria-modal="true" aria-label="快捷键">
  <div class="panel" tabindex="-1">
    <h2>快捷键</h2>
    <dl>
      <dt>j / k</dt><dd>下一个 / 上一个线程</dd>
      <dt>/</dt><dd>聚焦线程搜索</dd>
      <dt>Esc</dt><dd>关闭面板或离开输入框</dd>
      <dt>r</dt><dd>立即刷新</dd>
      <dt>?</dt><dd>打开或关闭这个面板</dd>
    </dl>
    <p class="muted">写操作仍需 --allow-write 启动时打印的令牌；令牌只在这个页面的内存里。</p>
  </div>
</div>

<footer>${escapeHtml(mode)} · ${escapeHtml(meta.host)}:${meta.port} · 所有日志文本都经过转义 · 3 秒轮询${
      writable ? " · 写操作记入 .harness/web-actions.jsonl" : ""
    }</footer>`,
    {
      script: CLIENT,
      bodyAttributes: `data-writable="${writable ? "true" : "false"}" data-thread="${escapeHtml(thread?.id ?? "")}"`,
    },
  );
}

const BOARD_CLIENT = String.raw`
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
const live = () => document.getElementById('live');
function badge(text, cls) { return el('span', cls || 'badge', text); }
function groupNode(group) {
  const wrap = el('details', 'ws');
  const summary = el('summary');
  const title = el('div');
  title.append(el('div', 'repo', group.repo), el('div', 'path', group.workspace));
  const meta = el('div', 'path');
  meta.textContent = group.branch ? group.branch + ' · ' + group.kind : group.kind;
  const stats = el('div', 'stats');
  stats.append(badge(group.active + ' active', group.active > 0 ? 'badge info' : 'badge'));
  if (group.needsYou > 0) stats.append(badge(group.needsYou + ' needs you', 'badge err'));
  stats.append(badge(group.costText || '—'), el('span', 'muted', 'updated ' + String(group.lastActivity).replace('T', ' ').slice(5, 16)));
  summary.append(title, meta, stats);
  const body = el('div', 'body');
  const list = el('ul');
  for (const id of group.threadIds) {
    const li = el('li');
    const link = el('a', 'mono', id);
    link.href = '/t/' + encodeURIComponent(id);
    li.append(link);
    list.append(li);
  }
  body.append(list);
  wrap.append(summary, body);
  return wrap;
}
async function refresh() {
  try {
    const data = await (await fetch('/api/board', { cache: 'no-store' })).json();
    const rows = document.getElementById('board-rows');
    if (rows) rows.replaceChildren(...data.groups.map(groupNode));
    const totals = document.getElementById('board-totals');
    if (totals) totals.textContent = data.totals.threads + ' threads · ' + data.totals.active + ' active · ' + data.totals.needsYou + ' needs you · ' + data.totals.text;
    if (live()) { live().className = 'badge ok'; live().textContent = 'live · ' + new Date().toLocaleTimeString(); }
  } catch (error) {
    if (live()) { live().className = 'badge err'; live().textContent = 'refresh failed: ' + error.message; }
  }
}
refresh().catch(() => {});
setInterval(() => { refresh().catch(() => {}); }, 3000);
`;

export function renderBoardPage(data: BoardView, meta: { host: string; port: number; writable?: boolean }): string {
  const rows = data.groups.map(renderWorkspaceGroup).join("\n");
  return page(
    "board · harness",
    `<div class="app">
  <header class="topbar">
    <h1>harness</h1>
    ${renderNav("board")}
    <div class="field"><span class="label">repo</span><span class="value mono">${escapeHtml(data.workspace)}</span></div>
    <span class="spacer"></span>
    <span class="badge">${escapeHtml(meta.writable ? "read + write" : "read-only")}</span>
    <span class="badge" id="live">starting</span>
  </header>
  <aside class="sidebar">
    <div class="group-title"><span>board</span><span>${data.groups.length}</span></div>
    <div class="muted" style="font-size:12px">按 workspace 聚合：仓库、分支、活跃线程、成本、最近活动、待你决定；展开看该 workspace 下的线程。</div>
    <div class="muted" style="font-size:12px;margin-top:10px">写操作只在单线程详情页（/t/&lt;id&gt;），看板不暴露任何写入口。</div>
  </aside>
  <main class="main">
    <div class="main-head">
      <h2>任务看板</h2>
      <div class="meta"><span id="board-totals">${data.totals.threads} threads · ${data.totals.active} active · ${data.totals.needsYou} needs you · ${escapeHtml(data.totals.text)}</span></div>
    </div>
    <div class="main-body">
      <div class="board" id="board-rows">${rows || '<div class="empty" id="board-empty">还没有线程：harness thread new "…" 或 harness crew new "…" 之后这里会按 workspace 分组</div>'}</div>
      <div class="cards">
        <div class="card">${renderGateCard(data.gate)}</div>
        <div class="card">${renderAutomationCard(data.automations)}</div>
      </div>
    </div>
  </main>
</div>`,
    { script: BOARD_CLIENT },
  );
}

export function renderNotFoundPage(path: string): string {
  return page(
    "not found",
    `<div class="app" style="grid-template-columns: 1fr; grid-template-rows: auto auto">
  <header class="topbar"><h1>harness</h1><span class="badge err">404</span></header>
  <main class="main"><div class="main-body"><div class="error">no such page: ${escapeHtml(path)}</div>
  <p><a href="/">← 回到看板</a></p></div></main>
</div>`,
    {},
  );
}

function renderSidebarGroups(overview: BoardOverview): string {
  const groups: Array<[string, string]> = [
    ["working", "working"],
    ["needs-you", "needs-you"],
    ["waiting", "waiting"],
    ["idle", "idle"],
    ["failed", "failed"],
  ];
  const html: string[] = [];
  for (const [key, label] of groups) {
    const rows = overview.threads.filter((thread) => groupOfRow(thread, overview.needsYou) === key);
    if (rows.length === 0) continue;
    html.push(`<div class="group-title"><span>${label}</span><span>${rows.length}</span></div>`);
    html.push('<ul class="thread-list">');
    for (const row of rows) {
      html.push(renderSidebarRow(row, key));
    }
    html.push("</ul>");
  }
  if (html.length === 0) {
    html.push('<div class="empty">还没有线程：harness thread new "…" 或 harness crew new "…"</div>');
  }
  return html.join("\n");
}

function groupOfRow(thread: ThreadRow, needsYou: Record<string, number>): string {
  if (needsYou[thread.id]) return "needs-you";
  if (thread.status === "archived") return "archived";
  return thread.status;
}

function iconFor(group: string): string {
  return group === "working" ? "◐" : group === "needs-you" ? "!" : group === "waiting" ? "◔" : group === "idle" ? "●" : "✕";
}

function renderSidebarRow(thread: ThreadRow, group: string): string {
  return `<li><button class="thread" type="button" data-thread-link="${escapeHtml(thread.id)}" aria-current="${
    thread.id
  }"><span class="icon icon-${escapeHtml(group)}">${iconFor(group)}</span><span><span class="title">${escapeHtml(
    thread.title,
  )}</span><span class="meta"><span>${escapeHtml(thread.model || "—")}</span><span>${escapeHtml(
    thread.costText,
  )}</span><span>${escapeHtml(thread.updatedAt.replace("T", " ").slice(5, 16))}</span></span></span></button></li>`;
}

function renderNav(active: "threads" | "board"): string {
  const link = (href: string, label: string, key: string): string =>
    `<a href="${href}" aria-current="${active === key ? "page" : "false"}">${label}</a>`;
  return `<nav class="nav" aria-label="主导航">${link("/", "线程", "threads")}${link("/board", "看板", "board")}${link("/#automations", "自动化", "automations")}${link("/#memory", "记忆", "memory")}</nav>`;
}

function renderWorkspaceGroup(group: WorkspaceGroup): string {
  const meta = group.branch ? `${escapeHtml(group.branch)} · ${escapeHtml(group.kind)}` : escapeHtml(group.kind);
  const stats = [
    `<span class="badge ${group.active > 0 ? "info" : ""}">${group.active} active</span>`,
    group.needsYou > 0 ? `<span class="badge err">${group.needsYou} needs you</span>` : "",
    `<span class="badge">${escapeHtml(group.costText || "—")}</span>`,
    `<span class="muted">updated ${escapeHtml(group.lastActivity.replace("T", " ").slice(5, 16))}</span>`,
  ]
    .filter(Boolean)
    .join("");
  const threads = group.threadIds
    .map((id) => `<li><a class="mono" href="/t/${encodeURIComponent(id)}">${escapeHtml(id)}</a></li>`)
    .join("");
  return `<details class="ws"><summary>
  <div><div class="repo">${escapeHtml(group.repo)}</div><div class="path">${escapeHtml(group.workspace)}</div></div>
  <div class="path">${meta}</div>
  <div class="stats">${stats}</div>
</summary><div class="body"><ul>${threads}</ul></div></details>`;
}

function renderGateCard(entries: ActivityEntry[]): string {
  const body =
    entries.length === 0
      ? '<div class="empty">还没有批准或合并记录</div>'
      : `<table><tbody>${entries
          .map(
            (entry) =>
              `<tr><td>${escapeHtml(entry.at.replace("T", " ").slice(5, 16))}</td><td>${escapeHtml(entry.type)}</td><td>${escapeHtml(entry.summary)}</td></tr>`,
          )
          .join("")}</tbody></table>`;
  return `<h2>门禁</h2>${body}`;
}

function renderAutomationCard(rows: AutomationRow[]): string {
  return rows.length === 0
    ? '<h2>自动化</h2><div class="empty">还没有自动化</div>'
    : `<h2>自动化</h2><table><tbody>${rows
        .map(
          (row) =>
            `<tr><td>${escapeHtml(row.id)}<div class="muted">${escapeHtml(row.prompt)}</div></td><td>${escapeHtml(row.spec)}${
              row.enabled ? "" : ' <span class="badge">paused</span>'
            }</td><td>next ${escapeHtml(row.nextRunAt)}${row.lastRunAt ? `<div class="muted">last ${escapeHtml(row.lastRunAt)}</div>` : ""}</td></tr>`,
        )
        .join("")}</tbody></table>`;
}

function renderMemoryCard(entries: { id: string; text: string; tags: string[]; createdAt: string }[]): string {
  return entries.length === 0
    ? '<h2>记忆</h2><div class="empty">还没有记忆条目</div>'
    : `<h2>记忆</h2><table><tbody>${entries
        .map(
          (entry) =>
            `<tr><td>${escapeHtml(entry.text)}<div class="muted">${escapeHtml(entry.id)} · ${escapeHtml(entry.createdAt)}</div></td></tr>`,
        )
        .join("")}</tbody></table>`;
}

function renderHeadMeta(thread: ThreadRow | undefined, overview: BoardOverview): string {
  if (!thread) return `<span>${overview.threads.length} thread(s) in this workspace</span>`;
  return [
    `<span class="mono">${escapeHtml(thread.id)}</span>`,
    `<span class="badge ${thread.status === "failed" ? "err" : thread.status === "idle" ? "ok" : "info"}">${escapeHtml(thread.status)}</span>`,
    `<span>${escapeHtml(thread.model)}</span>`,
    `<span>${escapeHtml(thread.costText)}</span>`,
    `<span>updated ${escapeHtml(thread.updatedAt.replace("T", " ").slice(0, 19))}</span>`,
  ].join("");
}

function renderAsk(ask: OpenAsk): string {
  const options = ask.options
    .map(
      (option, index) =>
        `<button type="button" class="${index === ask.recommended ? "recommended" : ""}" data-ask="${escapeHtml(
          ask.askId,
        )}" data-answer="${escapeHtml(option)}" aria-label="${escapeHtml(option)}${
          index === ask.recommended ? " (推荐)" : ""
        }">${escapeHtml(option)}${
          index === ask.recommended ? '<span class="star">★ recommended</span>' : ""
        }</button>`,
    )
    .join("");
  return `<div class="ask"><h3>${escapeHtml(ask.title)}</h3><div class="context">${escapeHtml(
    ask.context,
  )}</div><div class="options">${options}</div></div>`;
}

export function renderTimelineEntry(event: TimelineEntry): string {
  const head = [
    `<span>${escapeHtml(event.at.replace("T", " ").slice(0, 19))}</span>`,
    `<span class="type">${escapeHtml(event.type)}</span>`,
    event.tool ? `<span class="mono">${escapeHtml(event.tool)}</span>` : "",
    event.tool ? `<span class="badge ${event.ok ? "ok" : "err"}">${event.ok ? "ok" : "failed"}</span>` : "",
    typeof event.ms === "number" ? `<span>${event.ms}ms</span>` : "",
    `<span class="muted">${escapeHtml(event.source)}</span>`,
  ]
    .filter(Boolean)
    .join("");

  const detail = event.detail;
  const body =
    detail !== undefined && (detail.split(/\r?\n/).length > 5 || detail.length > 400)
      ? `<details><summary>${escapeHtml(detail.split(/\r?\n/).slice(0, 5).join("\n"))} … (展开全文)</summary><pre>${escapeHtml(
          detail,
        )}</pre></details>`
      : `<div class="text">${escapeHtml(event.summary)}</div>`;

  return `<div class="ev grp-${escapeHtml(event.group)}" data-type="${escapeHtml(event.type)}" data-group="${escapeHtml(
    event.group,
  )}"><div class="head">${head}</div>${body}</div>`;
}

function page(title: string, body: string, options: { script?: string; bodyAttributes?: string }): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head><body ${options.bodyAttributes ?? ""}>
${body}
${options.script ? `<script>${options.script}</script>` : ""}
</body></html>`;
}
