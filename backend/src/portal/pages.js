// Pages: the team's own Notion-style docs and simple databases, built into
// Business Hub on admin.meridiangray.in. Team-only; clients never see them.
//
// - A page has a title, an icon, an optional parent (so pages nest), an
//   optional link to a client or lead, and a body written in plain text with
//   light formatting (headings, lists, checklists you can tick, quotes, code,
//   links, dividers).
// - A database is a page with columns (text, select, date, checkbox, number,
//   person, link) and rows, shown as a table or as a board grouped by a
//   select column.

import { now, newId } from "./db.js";
import { esc, appPage, pageHead, ARROW } from "./ui.js";
import { html, redirect, readForm, flashFrom, nonce } from "./http.js";
import { relTime, fmtDay, todayIST } from "./time.js";

const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const COL_TYPES = { text: "Text", select: "Select", date: "Date", checkbox: "Checkbox", number: "Number", person: "Person", url: "Link" };
const MAX_COLS = 20;
const MAX_ROWS = 2000;

export const TEMPLATES = {
  blank: { title: "", body: "" },
  meeting: {
    title: "Meeting notes",
    body: "# Meeting notes\n\n**Date:** \n**With:** \n\n## Agenda\n- \n\n## Notes\n- \n\n## Decisions\n- \n\n## Action items\n- [ ] \n- [ ] ",
  },
  onboarding: {
    title: "Client onboarding checklist",
    body: "# Client onboarding\n\n## Before kickoff\n- [ ] Agreement signed in the portal\n- [ ] Advance invoice issued\n- [ ] Client added to the portal with the right roles\n- [ ] Project and milestones created\n\n## Kickoff\n- [ ] Kickoff meeting scheduled\n- [ ] Access to domain, hosting and analytics received\n- [ ] Brand assets received\n\n## After kickoff\n- [ ] Minutes published and confirmed\n- [ ] First milestone dated",
  },
  sop: {
    title: "How we do it",
    body: "# Purpose\nWhat this process is for, in one line.\n\n## When to use it\n- \n\n## Steps\n1. \n2. \n3. \n\n## Done means\n- \n\n---\nOwner: \nLast reviewed: ",
  },
  proposal: {
    title: "Proposal outline",
    body: "# Proposal: \n\n## The problem\n\n## What we'll build\n- \n\n## Timeline\n1. \n\n## Investment\n\n## Next step\n> Send through the portal as an agreement once agreed.",
  },
};
const TEMPLATE_LABEL = { blank: "Blank page", meeting: "Meeting notes", onboarding: "Client onboarding", sop: "Process (SOP)", proposal: "Proposal outline" };

// ---------- formatting ----------

function inline(s) {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<i>$2</i>");
  // [text](https://…) only; everything was escaped first.
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  return out;
}

// Returns HTML; checklist items become buttons that tick the matching line.
export function renderPage(src, { checkAction = null } = {}) {
  const lines = String(src || "").split(/\r?\n/);
  const out = [];
  let list = null;
  let code = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  lines.forEach((raw, idx) => {
    const line = raw.replace(/\s+$/, "");
    if (code !== null) {
      if (/^```/.test(line)) { out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`); code = null; } else code.push(raw);
      return;
    }
    if (/^```/.test(line)) { close(); code = []; return; }
    let m;
    if (!line.trim()) { close(); return; }
    if (/^---+$/.test(line.trim())) { close(); out.push("<hr>"); return; }
    if ((m = /^###\s+(.*)$/.exec(line))) { close(); out.push(`<h4>${inline(m[1])}</h4>`); return; }
    if ((m = /^##\s+(.*)$/.exec(line))) { close(); out.push(`<h3>${inline(m[1])}</h3>`); return; }
    if ((m = /^#\s+(.*)$/.exec(line))) { close(); out.push(`<h2>${inline(m[1])}</h2>`); return; }
    if ((m = /^\s*[-*]\s+\[( |x|X)\]\s?(.*)$/.exec(line))) {
      if (list !== "ul class=\"cl\"") { close(); out.push('<ul class="cl">'); list = 'ul class="cl"'; }
      const on = m[1] !== " ";
      const box = checkAction
        ? `<form method="post" action="${checkAction}" class="inline"><input type="hidden" name="line" value="${idx}"><button class="tick${on ? " on" : ""}" aria-label="${on ? "Untick" : "Tick"}"></button></form>`
        : `<span class="tick ro${on ? " on" : ""}" aria-hidden="true"></span>`;
      out.push(`<li class="${on ? "done" : ""}">${box}<span>${inline(m[2])}</span></li>`);
      return;
    }
    if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { if (list !== "ul") { close(); out.push("<ul>"); list = "ul"; } out.push(`<li>${inline(m[1])}</li>`); return; }
    if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) { if (list !== "ol") { close(); out.push("<ol>"); list = "ol"; } out.push(`<li>${inline(m[1])}</li>`); return; }
    if ((m = /^>\s?(.*)$/.exec(line))) { close(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); return; }
    close();
    out.push(`<p>${inline(line)}</p>`);
  });
  if (code !== null) out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
  close();
  return out.join("");
}
function checklistCount(src) {
  let total = 0, done = 0;
  for (const l of String(src || "").split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[( |x|X)\]/.exec(l);
    if (m) { total++; if (m[1] !== " ") done++; }
  }
  return { total, done };
}

// ---------- data ----------

async function allPages(env) {
  return (await env.DB.prepare(`SELECT id, parent_id, title, icon, kind, updated_at, pinned FROM portal_pages WHERE archived_at IS NULL ORDER BY pinned DESC, lower(title)`).all()).results || [];
}
function tree(pages, parentId = null, depth = 0, current = null, open = new Set()) {
  const kids = pages.filter((x) => (x.parent_id || null) === parentId);
  if (!kids.length || depth > 6) return "";
  return `<ul class="ptree${depth ? " sub" : ""}">${kids
    .map((x) => `<li><a href="/admin/pages/${esc(x.id)}" class="${x.id === current ? "on" : ""}"><span class="ic">${esc(x.icon || (x.kind === "database" ? "▦" : "▤"))}</span>${esc(x.title || "Untitled")}</a>${open.has(x.id) || depth < 1 ? tree(pages, x.id, depth + 1, current, open) : ""}</li>`)
    .join("")}</ul>`;
}
function ancestors(pages, id) {
  const chain = [];
  let cur = pages.find((x) => x.id === id);
  const seen = new Set();
  while (cur && cur.parent_id && !seen.has(cur.parent_id)) {
    seen.add(cur.parent_id);
    cur = pages.find((x) => x.id === cur.parent_id);
    if (cur) chain.unshift(cur);
  }
  return chain;
}
function descendantIds(pages, id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of pages) if (x.parent_id && out.has(x.parent_id) && !out.has(x.id)) { out.add(x.id); grew = true; }
  }
  return out;
}
async function staff(env) {
  return (await env.DB.prepare(`SELECT id, name, email FROM portal_users WHERE is_staff = 1 AND status = 'active' ORDER BY COALESCE(name, email)`).all()).results || [];
}
const parseCols = (s) => {
  try {
    const c = JSON.parse(s || "[]");
    return Array.isArray(c) ? c : [];
  } catch {
    return [];
  }
};
const parseData = (s) => {
  try {
    const d = JSON.parse(s || "{}");
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
};

function cellValue(col, v, people) {
  if (v == null || v === "") return "";
  if (col.type === "checkbox") return v ? '<span class="tick ro on" aria-label="Yes"></span>' : "";
  if (col.type === "date") return `<span class="chip${v < todayIST() ? "" : ""}">${esc(fmtDay(v))}</span>`;
  if (col.type === "select") return `<span class="bdg ${col.options?.indexOf(v) === 0 ? "blue" : "grey"}">${esc(v)}</span>`;
  if (col.type === "person") { const u = people.find((x) => x.id === v); return esc(u ? u.name || u.email.split("@")[0] : ""); }
  if (col.type === "url") return /^https?:\/\//.test(v) ? `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v.replace(/^https?:\/\//, "").slice(0, 40))}</a>` : esc(v);
  if (col.type === "number") return `<span class="mono">${esc(v)}</span>`;
  return esc(v);
}
function cellInput(col, v, people, idp = "c") {
  const id = `${idp}_${col.key}`;
  const name = `c_${col.key}`;
  if (col.type === "checkbox") return `<label class="check"><input type="checkbox" name="${name}" value="1"${v ? " checked" : ""}> ${esc(col.name)}</label>`;
  let input;
  if (col.type === "select") input = `<select id="${id}" name="${name}"><option value=""></option>${(col.options || []).map((o) => `<option${o === v ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
  else if (col.type === "person") input = `<select id="${id}" name="${name}"><option value=""></option>${people.map((u) => `<option value="${esc(u.id)}"${u.id === v ? " selected" : ""}>${esc(u.name || u.email.split("@")[0])}</option>`).join("")}</select>`;
  else if (col.type === "date") input = `<input id="${id}" name="${name}" type="date" value="${esc(v || "")}">`;
  else if (col.type === "number") input = `<input id="${id}" name="${name}" type="text" inputmode="decimal" value="${esc(v ?? "")}">`;
  else input = `<input id="${id}" name="${name}" type="text" maxlength="${col.type === "url" ? 500 : 1000}" value="${esc(v || "")}">`;
  return `<div class="fld"><label for="${id}">${esc(col.name)}</label>${input}</div>`;
}
function readRow(cols, f) {
  const d = {};
  for (const c of cols) {
    const v = f[`c_${c.key}`];
    if (c.type === "checkbox") d[c.key] = v ? 1 : 0;
    else if (c.type === "number") { const n = parseFloat(String(v || "").replace(/,/g, "")); d[c.key] = Number.isFinite(n) ? n : null; }
    else if (c.type === "date") d[c.key] = /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null;
    else if (c.type === "select") d[c.key] = (c.options || []).includes(v) ? v : null;
    else if (c.type === "url") d[c.key] = /^https?:\/\/\S+$/.test(String(v || "").trim()) ? String(v).trim().slice(0, 500) : clip(v, 500) || null;
    else d[c.key] = clip(v, 1000) || null;
  }
  return d;
}

// ---------- routes ----------

export async function pagesRoute(request, env, ctx, mail, path) {
  const url = new URL(request.url);
  const method = request.method;
  const n = nonce();
  const page = (o) => html(request, appPage({ nonce: n, ctx, flash: flashFrom(url), ...o }), n);

  const pages = await allPages(env);
  const side = (current = null, open = new Set()) => `<aside class="pside"><a class="btn pri sm" href="/admin/pages?new=1#new">New page</a>${tree(pages, null, 0, current, open) || `<p class="small muted">No pages yet.</p>`}</aside>`;

  if (path === "/admin/pages" && method === "GET") {
    const q = clip(url.searchParams.get("q"), 100).toLowerCase();
    const hits = q
      ? (await env.DB.prepare(`SELECT id, title, icon, kind, updated_at, substr(body, 1, 200) AS snip FROM portal_pages WHERE archived_at IS NULL AND (lower(title) LIKE ? OR lower(COALESCE(body,'')) LIKE ?) ORDER BY updated_at DESC LIMIT 50`).bind(`%${q}%`, `%${q}%`).all()).results || []
      : [];
    const recent = [...pages].sort((a, b) => b.updated_at - a.updated_at).slice(0, 12);
    const parentOpts = pages.map((x) => `<option value="${esc(x.id)}"${x.id === url.searchParams.get("parent") ? " selected" : ""}>${esc(x.title || "Untitled")}</option>`).join("");
    return page({
      title: "Pages",
      active: "pages",
      crumbs: [["Admin", "/admin/today"], ["Pages"]],
      body: `${pageHead({ eyebrow: "Admin · Pages", title: `Notes, processes and lists, <em>in one place.</em>`, lead: "Team-only pages and simple databases. Clients never see them." })}
      <div class="pgrid">${side()}<div>
        <form method="get" action="/admin/pages" class="actions filters" style="margin-top:0"><input type="search" name="q" value="${esc(q)}" placeholder="Search every page" style="max-width:380px"><button class="btn sm">Search</button>${q ? `<a class="small" href="/admin/pages">Clear</a>` : ""}</form>
        ${q ? `<div class="card sec"><div class="card-h"><h2>Results <span class="cnt">${hits.length}</span></h2></div>${hits.length ? `<div class="rows">${hits.map((h) => `<div class="row"><div class="grow"><a href="/admin/pages/${esc(h.id)}"><b>${esc(h.icon || "")} ${esc(h.title || "Untitled")}</b></a><small>${esc(String(h.snip || "").replace(/[#*>`\[\]-]/g, " ").slice(0, 140))}</small></div></div>`).join("")}</div>` : `<div class="empty small">Nothing matches.</div>`}</div>` : ""}
        <div class="card sec"><div class="card-h"><h2>Recently edited</h2></div>${recent.length ? `<div class="rows">${recent.map((x) => `<div class="row"><div class="grow"><a href="/admin/pages/${esc(x.id)}"><b>${esc(x.icon || (x.kind === "database" ? "▦" : "▤"))} ${esc(x.title || "Untitled")}</b></a><small>${x.kind === "database" ? "Database · " : ""}${esc(relTime(x.updated_at))}</small></div></div>`).join("")}</div>` : `<div class="empty"><b>No pages yet.</b>Start with a template below.</div>`}</div>
        <form class="f card sec" id="new" method="post" action="/admin/pages"><h3>New page</h3>
          <div class="frow"><div class="fld"><label for="np_t">Title</label><input id="np_t" name="title" type="text" maxlength="160" placeholder="Leave blank to use the template's title"></div>
          <div class="fld"><label for="np_k">Start from</label><select id="np_k" name="template">${Object.entries(TEMPLATE_LABEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}<option value="database">Database (table or board)</option></select></div></div>
          <div class="fld"><label for="np_p">Inside</label><select id="np_p" name="parent_id"><option value="">Top level</option>${parentOpts}</select></div>
          <button class="btn pri">Create ${ARROW}</button></form>
      </div></div>`,
    });
  }

  if (path === "/admin/pages" && method === "POST") {
    const f = await readForm(request);
    const isDb = f.template === "database";
    const tpl = TEMPLATES[f.template] || TEMPLATES.blank;
    const parent = pages.find((x) => x.id === f.parent_id)?.id || null;
    const id = newId("pg");
    const ts = now();
    const cols = isDb
      ? [
          { key: "k1", name: "Status", type: "select", options: ["To do", "Doing", "Done"] },
          { key: "k2", name: "Owner", type: "person" },
          { key: "k3", name: "Due", type: "date" },
        ]
      : null;
    await env.DB.prepare(`INSERT INTO portal_pages (id, parent_id, kind, title, icon, body, columns, created_by, updated_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, parent, isDb ? "database" : "page", clip(f.title, 160) || (isDb ? "Untitled database" : tpl.title || "Untitled"), null, isDb ? null : tpl.body, cols ? JSON.stringify(cols) : null, ctx.user.id, ctx.user.id, ts, ts)
      .run();
    return redirect(request, isDb ? `/admin/pages/${id}?m=page_created` : `/admin/pages/${id}/edit`);
  }

  const m = path.match(/^\/admin\/pages\/(pg_[a-z0-9]+)(\/edit|\/check|\/archive|\/pin|\/columns(?:\/(k\d+)\/delete)?|\/rows(?:\/(rw_[a-z0-9]+)(\/delete|\/move)?)?)?$/);
  if (!m) return null;
  const pg = await env.DB.prepare(`SELECT p.*, u.name AS editor_name, u.email AS editor_email FROM portal_pages p LEFT JOIN portal_users u ON u.id = p.updated_by WHERE p.id = ? AND p.archived_at IS NULL`).bind(m[1]).first();
  if (!pg) return null;
  const base = `/admin/pages/${pg.id}`;
  const sub = m[2] || "";
  const touch = () => env.DB.prepare(`UPDATE portal_pages SET updated_at = ?, updated_by = ? WHERE id = ?`).bind(now(), ctx.user.id, pg.id).run();
  const cols = parseCols(pg.columns);
  const people = await staff(env);
  const crumbs = [["Admin", "/admin/today"], ["Pages", "/admin/pages"], ...ancestors(pages, pg.id).map((a) => [a.title || "Untitled", `/admin/pages/${a.id}`]), [pg.title || "Untitled"]];
  const openSet = new Set([pg.id, ...ancestors(pages, pg.id).map((a) => a.id)]);

  if (method === "POST") {
    const f = await readForm(request);
    if (sub === "/check") {
      const idx = parseInt(f.line, 10);
      const lines = String(pg.body || "").split(/\r?\n/);
      if (Number.isInteger(idx) && idx >= 0 && idx < lines.length) {
        const mm = /^(\s*[-*]\s+\[)( |x|X)(\].*)$/.exec(lines[idx]);
        if (mm) {
          lines[idx] = mm[1] + (mm[2] === " " ? "x" : " ") + mm[3];
          await env.DB.prepare(`UPDATE portal_pages SET body = ?, updated_at = ?, updated_by = ? WHERE id = ?`).bind(lines.join("\n"), now(), ctx.user.id, pg.id).run();
        }
      }
      return redirect(request, base);
    }
    if (sub === "/archive") {
      const ids = [...descendantIds(pages, pg.id)];
      await env.DB.batch(ids.map((id) => env.DB.prepare(`UPDATE portal_pages SET archived_at = ? WHERE id = ?`).bind(now(), id)));
      return redirect(request, `/admin/pages?m=page_archived`);
    }
    if (sub === "/pin") {
      await env.DB.prepare(`UPDATE portal_pages SET pinned = CASE WHEN pinned = 1 THEN 0 ELSE 1 END WHERE id = ?`).bind(pg.id).run();
      return redirect(request, base);
    }
    if (sub === "/edit") {
      // A page can't move inside itself or its own sub-pages.
      const banned = descendantIds(pages, pg.id);
      const parent = f.parent_id && !banned.has(f.parent_id) ? pages.find((x) => x.id === f.parent_id)?.id || null : null;
      await env.DB.prepare(`UPDATE portal_pages SET title = ?, icon = ?, parent_id = ?, body = ?, updated_at = ?, updated_by = ? WHERE id = ?`)
        .bind(clip(f.title, 160) || "Untitled", clip(f.icon, 4) || null, parent, pg.kind === "database" ? pg.body : String(f.body ?? "").slice(0, 100000), now(), ctx.user.id, pg.id)
        .run();
      return redirect(request, `${base}?m=saved`);
    }
    if (pg.kind !== "database") return redirect(request, base);
    if (sub.startsWith("/columns")) {
      if (m[3]) {
        const next = cols.filter((c) => c.key !== m[3]);
        await env.DB.prepare(`UPDATE portal_pages SET columns = ? WHERE id = ?`).bind(JSON.stringify(next), pg.id).run();
        await touch();
        return redirect(request, `${base}?m=saved`);
      }
      const name = clip(f.name, 60);
      const type = COL_TYPES[f.type] ? f.type : "text";
      if (!name || cols.length >= MAX_COLS) return redirect(request, `${base}?m=e_col`);
      const key = `k${cols.reduce((mx, c) => Math.max(mx, parseInt(c.key.slice(1), 10) || 0), 0) + 1}`;
      const col = { key, name, type };
      if (type === "select") col.options = String(f.options || "").split(",").map((x) => x.trim().slice(0, 40)).filter(Boolean).slice(0, 20);
      await env.DB.prepare(`UPDATE portal_pages SET columns = ? WHERE id = ?`).bind(JSON.stringify([...cols, col]), pg.id).run();
      await touch();
      return redirect(request, `${base}?m=saved`);
    }
    if (sub === "/rows") {
      const count = (await env.DB.prepare(`SELECT COUNT(*) AS c FROM portal_page_rows WHERE page_id = ?`).bind(pg.id).first())?.c || 0;
      const title = clip(f.title, 200);
      if (!title || count >= MAX_ROWS) return redirect(request, `${base}?m=e_row`);
      await env.DB.prepare(`INSERT INTO portal_page_rows (id, page_id, title, data, sort, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`).bind(newId("rw"), pg.id, title, JSON.stringify(readRow(cols, f)), count, ctx.user.id, now(), now()).run();
      await touch();
      return redirect(request, safeView(f.back, base));
    }
    if (m[4]) {
      const row = await env.DB.prepare(`SELECT * FROM portal_page_rows WHERE id = ? AND page_id = ?`).bind(m[4], pg.id).first();
      if (!row) return redirect(request, base);
      if (m[5] === "/delete") {
        await env.DB.prepare(`DELETE FROM portal_page_rows WHERE id = ?`).bind(row.id).run();
        await touch();
        return redirect(request, `${base}?m=row_deleted`);
      }
      if (m[5] === "/move") {
        const col = cols.find((c) => c.key === f.col && c.type === "select");
        if (col) {
          const d = parseData(row.data);
          d[col.key] = (col.options || []).includes(f.value) ? f.value : null;
          await env.DB.prepare(`UPDATE portal_page_rows SET data = ?, updated_at = ? WHERE id = ?`).bind(JSON.stringify(d), now(), row.id).run();
          await touch();
        }
        return redirect(request, safeView(f.back, base));
      }
      const title = clip(f.title, 200);
      if (!title) return redirect(request, `${base}/rows/${row.id}?m=e_row`);
      await env.DB.prepare(`UPDATE portal_page_rows SET title = ?, data = ?, notes = ?, updated_at = ? WHERE id = ?`).bind(title, JSON.stringify(readRow(cols, f)), clip(f.notes, 10000) || null, now(), row.id).run();
      await touch();
      return redirect(request, `${base}?m=saved`);
    }
    return redirect(request, base);
  }

  // ----- GET -----
  if (sub === "/edit") {
    const banned = descendantIds(pages, pg.id);
    return page({
      title: `Edit ${pg.title}`,
      active: "pages",
      crumbs: [...crumbs.slice(0, -1), [pg.title || "Untitled", base], ["Edit"]],
      body: `<div class="pgrid">${side(pg.id, openSet)}<form class="f" method="post" action="${base}/edit">
        <div class="qrow"><div class="fld" style="width:80px"><label for="e_i">Icon</label><input id="e_i" name="icon" type="text" maxlength="4" value="${esc(pg.icon || "")}" placeholder="📄"></div>
        <div class="fld grow"><label for="e_t">Title</label><input id="e_t" name="title" type="text" maxlength="160" value="${esc(pg.title)}" required></div>
        <div class="fld"><label for="e_p">Inside</label><select id="e_p" name="parent_id"><option value="">Top level</option>${pages.filter((x) => !banned.has(x.id)).map((x) => `<option value="${esc(x.id)}"${x.id === pg.parent_id ? " selected" : ""}>${esc(x.title || "Untitled")}</option>`).join("")}</select></div></div>
        ${pg.kind === "database" ? "" : `<div class="fld"><label for="e_b">Page</label><textarea id="e_b" name="body" rows="24" class="pbody">${esc(pg.body || "")}</textarea>
        <span class="hint"># Heading · ## Smaller heading · - bullet · 1. numbered · - [ ] checklist · &gt; quote · --- divider · **bold** · *italic* · \`code\` · [text](https://link) · \`\`\` code block \`\`\`</span></div>`}
        <div class="actions"><button class="btn pri">Save</button><a class="btn" href="${base}">Cancel</a></div></form></div>`,
    });
  }

  if (m[4] && !m[5]) {
    const row = await env.DB.prepare(`SELECT * FROM portal_page_rows WHERE id = ? AND page_id = ?`).bind(m[4], pg.id).first();
    if (!row) return null;
    const d = parseData(row.data);
    return page({
      title: row.title,
      active: "pages",
      crumbs: [...crumbs.slice(0, -1), [pg.title || "Untitled", base], [row.title]],
      body: `<div class="pgrid">${side(pg.id, openSet)}<div>
        <form class="f card" method="post" action="${base}/rows/${esc(row.id)}" style="max-width:760px">
          <div class="fld"><label for="r_t">Name</label><input id="r_t" name="title" type="text" maxlength="200" value="${esc(row.title)}" required></div>
          <div class="frow">${cols.map((c) => cellInput(c, d[c.key], people, "r")).join("")}</div>
          <div class="fld"><label for="r_n">Notes</label><textarea id="r_n" name="notes" rows="8" maxlength="10000">${esc(row.notes || "")}</textarea></div>
          <div class="actions"><button class="btn pri">Save</button><a class="btn" href="${base}">Back to ${esc(pg.title)}</a></div></form>
        <form method="post" action="${base}/rows/${esc(row.id)}/delete" data-confirm="Delete this row?" style="margin-top:14px"><button class="linkbtn">Delete row</button></form>
      </div></div>`,
    });
  }
  if (sub) return null;

  const children = pages.filter((x) => x.parent_id === pg.id);
  const head = `<div class="phead"><div><p class="eyebrow">${pg.kind === "database" ? "Database" : "Page"} · edited ${esc(relTime(pg.updated_at))}${pg.editor_name || pg.editor_email ? ` by ${esc(pg.editor_name || pg.editor_email.split("@")[0])}` : ""}</p><h1>${pg.icon ? `<span class="pic">${esc(pg.icon)}</span> ` : ""}${esc(pg.title || "Untitled")}</h1></div>
    <div class="actions"><a class="btn sm" href="${base}/edit">${pg.kind === "database" ? "Rename or move" : "Edit"}</a><form method="post" action="${base}/pin" class="inline"><button class="btn sm">${pg.pinned ? "Unpin" : "Pin to top"}</button></form><a class="btn sm" href="/admin/pages?parent=${esc(pg.id)}#new">Add a sub-page</a></div></div>`;
  const kidsHtml = children.length ? `<div class="pkids">${children.map((x) => `<a href="/admin/pages/${esc(x.id)}"><span class="ic">${esc(x.icon || (x.kind === "database" ? "▦" : "▤"))}</span>${esc(x.title || "Untitled")}</a>`).join("")}</div>` : "";
  const archive = `<form method="post" action="${base}/archive" data-confirm="Archive this page${children.length ? " and its sub-pages" : ""}?" style="margin-top:28px"><button class="linkbtn">Archive page${children.length ? " and sub-pages" : ""}</button></form>`;

  if (pg.kind !== "database") {
    const cl = checklistCount(pg.body);
    return page({
      title: pg.title || "Untitled",
      active: "pages",
      crumbs,
      body: `<div class="pgrid">${side(pg.id, openSet)}<article>${head}${kidsHtml}
        ${cl.total ? `<div class="prog" style="max-width:320px" role="img" aria-label="${cl.done} of ${cl.total} ticked"><span style="width:${Math.round((cl.done / cl.total) * 100)}%"></span></div><p class="small muted" style="margin:0 0 18px">${cl.done} of ${cl.total} ticked</p>` : ""}
        <div class="pdoc">${pg.body && pg.body.trim() ? renderPage(pg.body, { checkAction: `${base}/check` }) : `<div class="empty"><b>This page is empty.</b><a href="${base}/edit">Start writing</a>.</div>`}</div>${archive}</article></div>`,
    });
  }

  // Database
  const rows = ((await env.DB.prepare(`SELECT * FROM portal_page_rows WHERE page_id = ? ORDER BY sort, created_at`).bind(pg.id).all()).results || []).map((r) => ({ ...r, d: parseData(r.data) }));
  const selects = cols.filter((c) => c.type === "select");
  const view = url.searchParams.get("view") === "board" && selects.length ? "board" : "table";
  const by = selects.find((c) => c.key === url.searchParams.get("by")) || selects[0];
  const sortKey = url.searchParams.get("sort") || "";
  const sortCol = cols.find((c) => c.key === sortKey);
  if (sortCol) rows.sort((a, b) => String(a.d[sortCol.key] ?? "~").localeCompare(String(b.d[sortCol.key] ?? "~"), undefined, { numeric: true }));
  const filterKey = url.searchParams.get("fk"), filterVal = url.searchParams.get("fv");
  const fcol = selects.find((c) => c.key === filterKey);
  const shown = fcol && filterVal ? rows.filter((r) => r.d[fcol.key] === filterVal) : rows;
  const viewUrl = (o) => { const sp = new URLSearchParams(url.search); sp.delete("m"); for (const [k, v] of Object.entries(o)) v ? sp.set(k, v) : sp.delete(k); return `${base}${sp.toString() ? `?${sp}` : ""}`; };
  const backNow = viewUrl({});

  const tabs = `<div class="actions filters" style="margin-top:0"><div class="stages"><a class="stg${view === "table" ? " on" : ""}" href="${viewUrl({ view: "" })}">Table</a>${selects.length ? `<a class="stg${view === "board" ? " on" : ""}" href="${viewUrl({ view: "board", by: by?.key })}">Board</a>` : ""}</div>
    ${view === "board" && selects.length > 1 ? `<span class="small muted">Group by</span>${selects.map((c) => `<a class="small${c.key === by.key ? " b" : ""}" href="${viewUrl({ view: "board", by: c.key })}">${esc(c.name)}</a>`).join(" ")}` : ""}
    ${view === "table" && selects.length ? `<span class="small muted" style="margin-left:auto">Show</span><a class="small" href="${viewUrl({ fk: "", fv: "" })}">All</a>${selects.slice(0, 2).map((c) => (c.options || []).map((o) => `<a class="small${fcol?.key === c.key && filterVal === o ? " b" : ""}" href="${viewUrl({ fk: c.key, fv: o })}">${esc(o)}</a>`).join(" ")).join(" · ")}` : ""}</div>`;

  const addRow = `<form class="f card sec" method="post" action="${base}/rows"><input type="hidden" name="back" value="${esc(backNow)}"><h3>Add a row</h3>
    <div class="fld"><label for="a_t">Name</label><input id="a_t" name="title" type="text" maxlength="200" required></div>
    <div class="frow">${cols.map((c) => cellInput(c, view === "board" && by && c.key === by.key ? null : null, people, "a")).join("")}</div>
    <button class="btn pri">Add</button></form>`;

  let main;
  if (view === "board") {
    const groups = [...(by.options || []), ""];
    main = `<div class="board" style="grid-template-columns:repeat(${groups.length},minmax(220px,1fr))">${groups
      .map((g) => {
        const items = shown.filter((r) => (r.d[by.key] || "") === g);
        if (!g && !items.length) return "";
        return `<section class="col"><h3>${esc(g || `No ${by.name}`)} <span class="cnt">${items.length}</span></h3>${items
          .map(
            (r) => `<article class="tcard"><a class="t" href="${base}/rows/${esc(r.id)}">${esc(r.title)}</a>${cols
              .filter((c) => c.key !== by.key && r.d[c.key] != null && r.d[c.key] !== "" && r.d[c.key] !== 0)
              .slice(0, 3)
              .map((c) => `<span class="who">${esc(c.name)}: ${cellValue(c, r.d[c.key], people)}</span>`)
              .join("")}<div class="mv">${(by.options || [])
              .filter((o) => o !== g)
              .slice(0, 3)
              .map((o) => `<form method="post" action="${base}/rows/${esc(r.id)}/move" class="inline"><input type="hidden" name="col" value="${esc(by.key)}"><input type="hidden" name="value" value="${esc(o)}"><input type="hidden" name="back" value="${esc(backNow)}"><button class="linkbtn">→ ${esc(o)}</button></form>`)
              .join("")}</div></article>`
          )
          .join("") || `<div class="empty small">Empty.</div>`}</section>`;
      })
      .join("")}</div>`;
  } else {
    main = shown.length
      ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th><a href="${viewUrl({ sort: "" })}">Name</a></th>${cols.map((c) => `<th><a href="${viewUrl({ sort: c.key })}">${esc(c.name)}</a></th>`).join("")}</tr></thead><tbody>${shown
          .map((r) => `<tr class="click" data-href="${base}/rows/${esc(r.id)}"><td><a class="rowlink" href="${base}/rows/${esc(r.id)}">${esc(r.title)}</a></td>${cols.map((c) => `<td>${cellValue(c, r.d[c.key], people)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`
      : `<div class="empty"><b>No rows${fcol && filterVal ? " match" : " yet"}.</b>Add the first one below.</div>`;
  }

  const colAdmin = `<details class="card sec"><summary><b>Columns</b> <span class="small muted">${cols.length}</span></summary>
    <div class="rows" style="margin-top:12px">${cols.map((c) => `<div class="row"><div class="grow"><b>${esc(c.name)}</b><small>${esc(COL_TYPES[c.type])}${c.options?.length ? `: ${esc(c.options.join(", "))}` : ""}</small></div><form method="post" action="${base}/columns/${esc(c.key)}/delete" class="inline" data-confirm="Remove the ${esc(c.name)} column? Its values are hidden, not lost, until a new column reuses the slot."><button class="linkbtn">Remove</button></form></div>`).join("")}</div>
    <form class="f" method="post" action="${base}/columns" style="margin-top:12px"><div class="qrow"><div class="fld grow"><label for="c_n">Column name</label><input id="c_n" name="name" type="text" maxlength="60" required></div>
    <div class="fld"><label for="c_t">Type</label><select id="c_t" name="type">${Object.entries(COL_TYPES).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></div>
    <div class="fld grow"><label for="c_o">Options (for Select, comma-separated)</label><input id="c_o" name="options" type="text" maxlength="600" placeholder="Lead, Proposal, Won"></div><button class="btn">Add column</button></div></form></details>`;

  return page({
    title: pg.title || "Untitled",
    active: "pages",
    crumbs,
    body: `<div class="pgrid">${side(pg.id, openSet)}<article>${head}${kidsHtml}${tabs}${main}${addRow}${colAdmin}${archive}</article></div>`,
  });
}

// Never send someone back anywhere but this database page.
function safeView(v, base) {
  const s = String(v || "");
  return s.startsWith(`${base}`) && /^[\w/?=&%.-]*$/.test(s) ? s : base;
}
