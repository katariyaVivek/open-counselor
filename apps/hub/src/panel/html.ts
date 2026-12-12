/** HTML helpers for the control panel. Everything untrusted goes through esc(). */

export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Tagged template that escapes interpolations unless they are Raw. */
export class Raw {
  constructor(readonly html: string) {}
  toString() {
    return this.html;
  }
}
export const raw = (html: string) => new Raw(html);

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0];
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1];
  });
  return new Raw(out);
}

function render(v: unknown): string {
  if (v instanceof Raw) return v.html;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(v);
}

/** Inline markdown on already-escaped text: `code` and **bold** only. */
function inline(escaped: string): string {
  return escaped
    .split("`")
    .map((seg, i) => (i % 2 === 1 ? `<code>${seg}</code>` : seg.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")))
    .join("");
}

/**
 * Renders a safe subset of markdown (headings, lists, tables, code blocks,
 * rules, bold, inline code). Input is escaped before any tag is added, so model
 * output can never inject markup. Links are left as plain text on purpose.
 */
export function markdown(source: string): Raw {
  const out: string[] = [];
  const parts = source.replace(/\r\n/g, "\n").split(/^```[^\n]*\n?/m);
  parts.forEach((part, i) => {
    if (i % 2 === 1) out.push(`<pre><code>${esc(part.replace(/\n$/, ""))}</code></pre>`);
    else out.push(blocks(part));
  });
  return raw(out.join(""));
}

function blocks(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;
  let table: string[][] | null = null;

  const flush = () => {
    if (para.length) out.push(`<p>${para.map((l) => inline(esc(l))).join("<br>")}</p>`);
    if (list) out.push(`<${list.tag}>${list.items.map((it) => `<li>${inline(esc(it))}</li>`).join("")}</${list.tag}>`);
    if (table) out.push(renderTable(table));
    para = [];
    list = null;
    table = null;
  };

  for (const line of lines) {
    const t = line.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(t);
    const bullet = /^[-*•]\s+(.*)$/.exec(t);
    const numbered = /^\d+[.)]\s+(.*)$/.exec(t);
    if (!t) {
      flush();
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flush();
      out.push("<hr>");
    } else if (heading) {
      flush();
      out.push(`<h4>${inline(esc(heading[1].replace(/^\*\*(.*)\*\*$/, "$1")))}</h4>`);
    } else if (t.startsWith("|") && t.endsWith("|")) {
      if (!table) flush();
      if (!/^\|[\s:|-]+\|$/.test(t)) (table ??= []).push(t.slice(1, -1).split("|").map((c) => c.trim()));
      else table ??= [];
    } else if (bullet || numbered) {
      const tag = bullet ? "ul" : "ol";
      if (!list || list.tag !== tag) {
        flush();
        list = { tag, items: [] };
      }
      list.items.push((bullet ?? numbered)![1]);
    } else if (list && /^\s{2,}/.test(line)) {
      list.items[list.items.length - 1] += ` ${t}`;
    } else {
      if (list || table) flush();
      para.push(t);
    }
  }
  flush();
  return out.join("");
}

function renderTable(rows: string[][]): string {
  if (!rows.length) return "";
  const [head, ...body] = rows;
  const cell = (tag: string, c: string) => `<${tag}>${inline(esc(c))}</${tag}>`;
  return `<div class="table"><table><thead><tr>${head.map((c) => cell("th", c)).join("")}</tr></thead><tbody>${body
    .map((r) => `<tr>${r.map((c) => cell("td", c)).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
}

export function timeAgo(iso: string, nowMs = Date.now()): string {
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function formatTokens(n: number | null | undefined): string {
  if (!n) return "0";
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
}

/** No scripts by default; the Council page adds its own drag-to-reorder script. */
export const PANEL_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": PANEL_CSP,
  "x-content-type-options": "nosniff",
  // same-origin (not no-referrer): with no-referrer, browsers send `Origin: null` on
  // form posts, which the same-origin check would reject.
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

export function page(
  title: string,
  body: Raw,
  opts: { status?: number; nav?: "sessions" | "council" | "connections" | "oversight" | null; refreshSeconds?: number; headers?: Record<string, string> } = {},
): Response {
  const nav =
    opts.nav === null
      ? ""
      : html`<nav>
          <a class="brand" href="/panel">Open Counselor</a>
          <span class="spacer"></span>
          <a href="/panel" class="${opts.nav === "sessions" ? "on" : ""}">Sessions</a>
          <a href="/panel/council" class="${opts.nav === "council" ? "on" : ""}">Council</a>
          <a href="/panel/connections" class="${opts.nav === "connections" ? "on" : ""}">Connections</a>
          <a href="/panel/oversight" class="${opts.nav === "oversight" ? "on" : ""}">Oversight</a>
          <form method="post" action="/panel/logout"><button class="link">Log out</button></form>
        </nav>`;
  const doc = html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${opts.refreshSeconds ? raw(`<meta http-equiv="refresh" content="${opts.refreshSeconds}">`) : ""}
<title>${title} · Open Counselor</title>
<style>${raw(CSS)}</style>
</head>
<body>
${nav}
<main>${body}</main>
</body>
</html>`;
  return new Response(doc.html, { status: opts.status ?? 200, headers: { ...SECURITY_HEADERS, ...opts.headers } });
}

const CSS = `
:root{--bg:#f7f7f5;--card:#fff;--fg:#1c1c1a;--muted:#6b6b66;--line:#e4e4df;--accent:#3d5afe;--ok:#1b873f;--warn:#b35c00;--bad:#c62828;--code:#f0f0ec;
font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1d1d1b;--fg:#ecece8;--muted:#9a9a93;--line:#2e2e2b;--accent:#8c9eff;--ok:#4caf6a;--warn:#e0a050;--bad:#ef6a6a;--code:#262624}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font-size:16px;line-height:1.55;-webkit-text-size-adjust:100%}
nav{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:4px;padding:10px 16px;background:var(--card);border-bottom:1px solid var(--line)}
nav a,nav .link{color:var(--muted);text-decoration:none;padding:6px 10px;border-radius:8px;font-size:15px}
nav a.on{color:var(--fg);background:var(--bg)}
nav .brand{color:var(--fg);font-weight:650;padding-left:0}
nav form{margin:0}
.spacer{flex:1}
@media (max-width:520px){nav .brand{display:none}nav .spacer{display:none}nav{justify-content:space-between}}
main{max-width:860px;margin:0 auto;padding:20px 16px 64px}
h1{font-size:24px;line-height:1.25;margin:4px 0 6px}
h2{font-size:15px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:28px 0 10px;font-weight:600}
h4{font-size:16px;margin:14px 0 4px}
a{color:var(--accent)}
.muted{color:var(--muted)}
.small{font-size:13.5px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:10px 0}
.card > :first-child{margin-top:0}.card > :last-child{margin-bottom:0}
a.row{display:block;color:inherit;text-decoration:none}
a.row:hover{border-color:var(--muted)}
.row-title{font-weight:600;font-size:16.5px;margin:2px 0 6px}
.meta{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:13.5px;color:var(--muted);align-items:center}
.pill{display:inline-block;font-size:12px;font-weight:600;padding:2px 9px;border-radius:999px;border:1px solid currentColor;line-height:1.6}
.pill.done{color:var(--ok)}.pill.running{color:var(--warn)}.pill.failed{color:var(--bad)}.pill.mode{color:var(--muted)}
.turn-head{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;margin-bottom:8px}
.turn-head strong{font-size:15.5px}
.synthesis{border-color:var(--accent);border-width:1.5px}
.error{border-style:dashed}
.error .body{color:var(--bad);font-size:14px}
.body p{margin:8px 0}.body ul,.body ol{margin:8px 0;padding-left:22px}.body li{margin:3px 0}
.body hr{border:0;border-top:1px solid var(--line);margin:14px 0}
code{background:var(--code);padding:1px 5px;border-radius:5px;font-size:.9em;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:var(--code);padding:12px;border-radius:10px;overflow-x:auto;font-size:13.5px}
pre code{padding:0;background:none}
.table{overflow-x:auto}
table{border-collapse:collapse;font-size:14px;width:100%}
th,td{border-bottom:1px solid var(--line);padding:7px 8px;text-align:left;vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:13px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
dl.brief{margin:0}dl.brief dt{font-size:13px;font-weight:600;color:var(--muted);margin-top:12px}dl.brief dt:first-child{margin-top:0}
dl.brief dd{margin:2px 0 0;white-space:pre-wrap;word-wrap:break-word}
details summary{cursor:pointer;color:var(--muted);font-size:14px}
ol.timeline{list-style:none;padding:0;margin:0;font-size:14px}
ol.timeline li{padding:4px 0;border-bottom:1px solid var(--line);display:flex;gap:10px}
ol.timeline time{color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin:14px 0}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px}
.stat b{display:block;font-size:22px;font-variant-numeric:tabular-nums}
.stat span{font-size:12.5px;color:var(--muted)}
form.search{display:flex;gap:8px;margin:12px 0}
input[type=search],input[type=password]{flex:1;font:inherit;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--fg);min-width:0}
button{font:inherit;padding:10px 16px;border-radius:10px;border:0;background:var(--fg);color:var(--bg);font-weight:600;cursor:pointer}
button.link{background:none;border:0;padding:6px 10px;font-weight:400}
.login{max-width:380px;margin:12vh auto 0}
.login form{display:flex;flex-direction:column;gap:12px}
.notice{border-left:3px solid var(--warn);padding:8px 12px;background:var(--card);border-radius:6px;font-size:14px}
.pager{display:flex;justify-content:center;margin-top:18px}
.pill.ok{color:var(--ok)}.pill.warn{color:var(--warn)}.pill.accent{color:var(--accent)}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}
.controls form{display:contents}
button.small,a.button.small{padding:7px 12px;font-size:14px;border-radius:9px}
button.ghost,a.button.ghost{background:none;color:var(--fg);border:1px solid var(--line)}
button.danger{background:none;color:var(--bad);border:1px solid var(--line)}
a.button{display:inline-block;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:10px;background:var(--fg);color:var(--bg)}
select,input[type=text]{font:inherit;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--fg);max-width:100%}
input[type=text]{flex:1;min-width:0}
.stack{display:flex;flex-direction:column;gap:10px}.stack > p{margin:0}
.stack label{font-size:14px;color:var(--muted);display:flex;flex-direction:column;gap:4px}
.big-code{font-size:28px;font-weight:700;letter-spacing:.08em;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.copy{user-select:all;-webkit-user-select:all;word-break:break-all;white-space:pre-wrap}
.reorder-fallback{display:contents}.js-reorder .reorder-fallback{display:none}
.reorder-hint,.grip{display:none}.js-reorder .reorder-hint{display:block;margin:4px 0 0}
.js-reorder .grip{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin:0 4px 0 -6px;padding:0;border:0;background:none;color:var(--muted);font-size:18px;line-height:1;cursor:grab;touch-action:none;vertical-align:middle}
.js-reorder .grip:focus-visible{outline:2px solid var(--accent);border-radius:6px}
.js-reorder > .card{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;cursor:grab}
.js-reorder > .card :is(select,button:not(.grip),input,a){cursor:auto}
.card.dragging{position:relative;z-index:5;cursor:grabbing;box-shadow:0 14px 34px rgba(0,0,0,.28);border-color:var(--accent)}
.reorder-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:8px 16px;border-radius:999px;font-size:14px;opacity:0;transition:opacity .2s;pointer-events:none;z-index:10}
.reorder-toast.show{opacity:1}
.rank{display:inline-block;min-width:24px;height:24px;line-height:24px;text-align:center;border-radius:999px;background:var(--bg);font-size:13px;font-weight:700;margin-right:6px}
.ok-note{border-left:3px solid var(--ok);padding:8px 12px;background:var(--card);border-radius:6px;font-size:14px}
textarea{font:inherit;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--fg);width:100%;box-sizing:border-box;min-height:96px;resize:vertical}
.stack label.check{flex-direction:row;align-items:center;gap:8px;color:var(--fg)}
.bad-text{color:var(--bad)}ol.questions li{margin-bottom:6px}.stack label.check{align-items:flex-start}
.pill.bad{color:var(--bad)}
`;
