import type { ActivityEntry, AutomationRow, BoardOverview, ThreadDetail, ThreadRow, TimelineEntry } from "./board.js";

const STYLE = `
:root { color-scheme: light dark; --bg: #10131a; --panel: #171b24; --line: #262c3a; --text: #d7dce6; --dim: #8892a4; --accent: #7aa2f7; }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
h1 { font-size: 18px; margin: 0 0 4px; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim); margin: 24px 0 8px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.muted { color: var(--dim); }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--dim); font-weight: 500; font-size: 12px; }
.badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid var(--line); }
.status-working { color: #e0af68; } .status-waiting { color: #7dcfff; } .status-idle { color: #9ece6a; }
.status-failed { color: #f7768e; } .status-archived { color: var(--dim); }
.timeline { display: grid; gap: 4px; }
.ev { display: grid; grid-template-columns: 172px 92px 1fr; gap: 10px; padding: 6px 8px; border-left: 3px solid var(--line); background: var(--panel); border-radius: 4px; }
.ev time { color: var(--dim); font-size: 12px; }
.ev .type { font-size: 12px; color: var(--dim); }
.ev .text { white-space: pre-wrap; overflow-wrap: anywhere; }
.grp-user { border-left-color: #7dcfff; } .grp-assistant { border-left-color: #9ece6a; }
.grp-tool { border-left-color: #bb9af7; } .grp-permission { border-left-color: #e0af68; }
.grp-error { border-left-color: #f7768e; } .grp-gate { border-left-color: #7aa2f7; }
.grp-automation { border-left-color: #ff9e64; } .grp-meta { border-left-color: var(--line); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
.empty { color: var(--dim); padding: 6px 0; }
footer { margin-top: 24px; color: var(--dim); font-size: 12px; }
`;

const CLIENT = `
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
const status = document.getElementById('live');
async function refresh() {
  try {
    const threads = await (await fetch('/api/threads', { cache: 'no-store' })).json();
    const body = document.getElementById('thread-rows');
    if (body) body.replaceChildren(...threads.threads.map((thread) => {
      const row = el('tr');
      const title = el('td');
      const link = el('a', '', thread.title);
      link.href = '/t/' + encodeURIComponent(thread.id);
      title.append(link, el('div', 'muted', thread.id));
      row.append(title, el('td', 'status-' + thread.status, thread.status), el('td', '', thread.model), el('td', '', thread.costText), el('td', '', thread.updatedAt));
      return row;
    }));
    const total = document.getElementById('total');
    if (total) total.textContent = threads.total.text;
    if (status) status.textContent = 'live · ' + new Date().toLocaleTimeString();
  } catch (error) {
    if (status) status.textContent = 'refresh failed: ' + error.message;
  }
}
refresh().catch(() => {});
setInterval(() => { refresh().catch(() => {}); }, 3000);
`;

const THREAD_CLIENT = `
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
const status = document.getElementById('live');
const id = document.body.dataset.thread;
async function refresh() {
  try {
    const detail = await (await fetch('/api/threads/' + encodeURIComponent(id), { cache: 'no-store' })).json();
    const list = document.getElementById('timeline');
    if (list) list.replaceChildren(...detail.events.map((event) => {
      const row = el('div', 'ev grp-' + event.group);
      row.append(el('time', '', event.at), el('span', 'type', event.type), el('span', 'text', event.summary));
      return row;
    }));
    if (status) status.textContent = 'live · ' + new Date().toLocaleTimeString();
  } catch (error) {
    if (status) status.textContent = 'refresh failed: ' + error.message;
  }
}
refresh().catch(() => {});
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

export function renderOverviewPage(data: BoardOverview, meta: { host: string; port: number }): string {
  const rows = data.threads
    .map(
      (thread) => `<tr>
  <td><a href="/t/${encodeURIComponent(thread.id)}">${escapeHtml(thread.title)}</a><div class="muted">${escapeHtml(thread.id)}</div></td>
  <td class="status-${escapeHtml(thread.status)}">${escapeHtml(thread.status)}</td>
  <td>${escapeHtml(thread.model)}</td>
  <td>${escapeHtml(thread.costText)}</td>
  <td>${escapeHtml(thread.updatedAt)}</td>
</tr>`,
    )
    .join("\n");

  return page(
    "harness board",
    `<h1>harness board</h1>
<div class="muted">read-only · ${escapeHtml(meta.host)}:${meta.port} · total <span id="total">${escapeHtml(data.total.text)}</span> · <span id="live">starting</span></div>

<h2>threads</h2>
<div class="panel"><table>
<thead><tr><th>title</th><th>status</th><th>model</th><th>cost</th><th>last activity</th></tr></thead>
<tbody id="thread-rows">
${rows || `<tr><td colspan="5" class="empty">no threads in ${escapeHtml(meta.host)}:${meta.port}</td></tr>`}
</tbody></table></div>

<div class="grid">
<section><h2>automations</h2><div class="panel">${renderAutomations(data.automations)}</div></section>
<section><h2>memory</h2><div class="panel">${renderMemory(data.memory)}</div></section>
<section><h2>gate</h2><div class="panel">${renderActivity(data.activity.gate)}</div></section>
<section><h2>automation runs</h2><div class="panel">${renderActivity(data.activity.automation)}</div></section>
</div>

<footer>read-only: every non-GET request is 405, no file routes, every log line is escaped. polling every 3s.</footer>`,
    { script: CLIENT },
  );
}

export function renderThreadPage(detail: ThreadDetail, meta: { host: string; port: number }): string {
  const thread = detail.thread;
  return page(
    `${thread.title} · harness board`,
    `<h1>${escapeHtml(thread.title)}</h1>
<div class="muted"><a href="/">← all threads</a> · ${escapeHtml(thread.id)} · <span class="status-${escapeHtml(thread.status)}">${escapeHtml(thread.status)}</span> · ${escapeHtml(thread.model)} · ${escapeHtml(thread.costText)} · ${escapeHtml(meta.host)}:${meta.port} · <span id="live">starting</span></div>

<h2>timeline</h2>
<div class="timeline" id="timeline">
${detail.events.map(renderTimelineEntry).join("\n")}
</div>
${detail.events.length === 0 ? '<div class="empty">no events yet</div>' : ""}`,
    { script: THREAD_CLIENT, bodyAttributes: `data-thread="${escapeHtml(thread.id)}"` },
  );
}

export function renderNotFoundPage(path: string): string {
  return page(
    "not found",
    `<h1>404</h1><div class="panel">no such page: ${escapeHtml(path)}</div><div class="muted" style="margin-top:12px"><a href="/">← all threads</a></div>`,
    {},
  );
}

function renderTimelineEntry(event: TimelineEntry): string {
  return `<div class="ev grp-${escapeHtml(event.group)}"><time>${escapeHtml(event.at)}</time><span class="type">${escapeHtml(event.type)}</span><span class="text">${escapeHtml(event.summary)}</span></div>`;
}

function renderAutomations(rows: AutomationRow[]): string {
  if (rows.length === 0) return '<div class="empty">no automations</div>';
  return `<table><thead><tr><th>id</th><th>schedule</th><th>next</th></tr></thead><tbody>${rows
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row.id)}<div class="muted">${escapeHtml(row.prompt)}</div></td><td>${escapeHtml(
          row.spec,
        )}${row.enabled ? "" : ' <span class="badge">paused</span>'}</td><td>${escapeHtml(row.nextRunAt)}</td></tr>`,
    )
    .join("")}</tbody></table>`;
}

function renderMemory(entries: { id: string; text: string; tags: string[]; createdAt: string }[]): string {
  if (entries.length === 0) return '<div class="empty">no memory entries</div>';
  return `<table><tbody>${entries
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry.text)}<div class="muted">${escapeHtml(entry.id)} · ${escapeHtml(
          entry.createdAt,
        )}${entry.tags.length > 0 ? ` · ${entry.tags.map((tag) => escapeHtml(`#${tag}`)).join(" ")}` : ""}</div></td></tr>`,
    )
    .join("")}</tbody></table>`;
}

function renderActivity(entries: ActivityEntry[]): string {
  if (entries.length === 0) return '<div class="empty">nothing yet</div>';
  return `<table><tbody>${entries
    .map(
      (entry) =>
        `<tr class="grp-${escapeHtml(entry.group)}"><td>${escapeHtml(entry.at)}<div class="muted">${escapeHtml(
          entry.type,
        )}</div></td><td>${escapeHtml(entry.summary)}</td></tr>`,
    )
    .join("")}</tbody></table>`;
}

function page(title: string, body: string, options: { script?: string; bodyAttributes?: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head><body ${options.bodyAttributes ?? ""}>
${body}
${options.script ? `<script>${options.script}</script>` : ""}
</body></html>`;
}
