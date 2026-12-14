// Delivery: Projects (milestones), Tickets (requests and issues) and Files,
// on both sides of the portal. Clients see their own company only; the team
// sees every client from admin.
//
// Files live in Cloudflare R2 (binding FILES). Until that binding exists the
// Files pages say storage isn't switched on, and nothing else breaks.

import { now, newId, audit } from "./db.js";
import { esc, appPage, pageHead, ARROW } from "./ui.js";
import { html, redirect, readForm, clientIp, flashFrom, nonce } from "./http.js";
import { todayIST, fmtDay, relTime } from "./time.js";
import { emailCompany, emailTeam, p, quote } from "./notify.js";
import { portalOrigin, adminOrigin } from "./auth.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const dateOrNull = (v) => (DATE_RE.test(String(v || "")) ? String(v) : null);

export const PROJECT_STATUS = { planned: "Planned", active: "In progress", on_hold: "On hold", done: "Completed" };
export const TICKET_KIND = { request: "Request", issue: "Something's wrong", question: "Question" };
export const TICKET_STATUS = { open: "Open", in_progress: "In progress", waiting_client: "Waiting on you", resolved: "Resolved", closed: "Closed" };
const TICKET_STATUS_TEAM = { ...TICKET_STATUS, waiting_client: "Waiting on client" };
export const TICKET_PRIORITY = { normal: "Normal", high: "High", urgent: "Urgent" };
const OPEN_TICKET = ["open", "in_progress", "waiting_client"];
const MAX_FILE = 25 * 1024 * 1024;

// ---------- data ----------

async function projectsOf(env, companyId) {
  return (
    (await env.DB.prepare(
      `SELECT p.*, c.name AS company_name,
              (SELECT COUNT(*) FROM portal_milestones m WHERE m.project_id = p.id) AS ms_total,
              (SELECT COUNT(*) FROM portal_milestones m WHERE m.project_id = p.id AND m.status = 'done') AS ms_done,
              (SELECT m.title || '|' || COALESCE(m.due_date,'') FROM portal_milestones m WHERE m.project_id = p.id AND m.status != 'done' ORDER BY COALESCE(m.due_date,'9999'), m.sort LIMIT 1) AS next_ms
         FROM portal_projects p JOIN portal_companies c ON c.id = p.company_id
        WHERE (? IS NULL OR p.company_id = ?) AND c.status = 'active'
        ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 WHEN 'on_hold' THEN 2 ELSE 3 END, COALESCE(p.target_date,'9999'), p.created_at DESC`
    )
      .bind(companyId, companyId)
      .all()).results || []
  );
}
async function milestonesOf(env, projectId) {
  return (await env.DB.prepare(`SELECT * FROM portal_milestones WHERE project_id = ? ORDER BY COALESCE(due_date,'9999'), sort, created_at`).bind(projectId).all()).results || [];
}
async function nextTicketNumber(env, companyId) {
  const r = await env.DB.prepare(`INSERT INTO portal_counters (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1 RETURNING value`).bind(`ticket:${companyId}`).first();
  return r.value;
}
async function ticketsOf(env, { companyId = null, open = null, status = null }) {
  const where = ["c.status = 'active'"];
  const b = [];
  if (companyId) { where.push("t.company_id = ?"); b.push(companyId); }
  if (status) { where.push("t.status = ?"); b.push(status); } else if (open === true) where.push(`t.status IN ('open','in_progress','waiting_client')`);
  else if (open === false) where.push(`t.status IN ('resolved','closed')`);
  return (
    (await env.DB.prepare(
      `SELECT t.*, c.name AS company_name, u.name AS author_name, u.email AS author_email, p.name AS project_name
         FROM portal_tickets t JOIN portal_companies c ON c.id = t.company_id LEFT JOIN portal_users u ON u.id = t.created_by LEFT JOIN portal_projects p ON p.id = t.project_id
        WHERE ${where.join(" AND ")}
        ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.updated_at DESC LIMIT 300`
    )
      .bind(...b)
      .all()).results || []
  );
}
async function filesOf(env, companyId, projectId = null) {
  return (
    (await env.DB.prepare(
      `SELECT f.*, u.name AS uploader_name, u.email AS uploader_email, p.name AS project_name FROM portal_files f LEFT JOIN portal_users u ON u.id = f.uploaded_by LEFT JOIN portal_projects p ON p.id = f.project_id
        WHERE f.company_id = ? AND f.deleted_at IS NULL AND (? IS NULL OR f.project_id = ?) ORDER BY f.created_at DESC LIMIT 500`
    )
      .bind(companyId, projectId, projectId)
      .all()).results || []
  );
}

export async function deliveryBadges(env, ctx) {
  if (ctx.user.is_staff && !ctx.viewAs) {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS c FROM portal_tickets t JOIN portal_companies c ON c.id = t.company_id WHERE c.status = 'active' AND t.status = 'open'`).first();
    return { tickets: r?.c || 0 };
  }
  if (ctx.company && !ctx.viewAs) {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS c FROM portal_tickets WHERE company_id = ? AND status = 'waiting_client'`).bind(ctx.company.id).first();
    return { tickets: r?.c || 0 };
  }
  return {};
}

// For the client home page.
export async function homeProjects(env, companyId) {
  return (await projectsOf(env, companyId)).filter((p) => p.status !== "done").slice(0, 3);
}
export async function homeTickets(env, companyId) {
  return ticketsOf(env, { companyId, status: "waiting_client" });
}

// ---------- shared rendering ----------

function progress(p) {
  const pct = p.ms_total ? Math.round((p.ms_done / p.ms_total) * 100) : p.status === "done" ? 100 : 0;
  return `<div class="prog" role="img" aria-label="${pct}% of milestones done"><span style="width:${pct}%"></span></div><div class="small muted">${p.ms_done} of ${p.ms_total} milestone${p.ms_total === 1 ? "" : "s"} done</div>`;
}
const statusBdg = (s) => `<span class="bdg ${s === "active" ? "blue" : s === "done" ? "green" : s === "on_hold" ? "amber" : "grey"}">${esc(PROJECT_STATUS[s] || s)}</span>`;
const ticketBdg = (s, team = false) => `<span class="bdg ${s === "waiting_client" ? (team ? "grey" : "blue") : s === "open" ? (team ? "blue" : "grey") : s === "in_progress" ? "ink" : "green"}">${esc((team ? TICKET_STATUS_TEAM : TICKET_STATUS)[s] || s)}</span>`;
const priBdg = (p) => (p === "urgent" ? '<span class="bdg red">Urgent</span>' : p === "high" ? '<span class="bdg amber">High</span>' : "");
function nextMs(p) {
  if (!p.next_ms) return p.status === "done" ? "All milestones done" : "No milestones yet";
  const [t, d] = p.next_ms.split("|");
  return `Next: ${t}${d ? ` · ${fmtDay(d)}` : ""}`;
}
function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function msRow(m, { editable = false, base = "" } = {}) {
  const today = todayIST();
  const done = m.status === "done";
  const late = !done && m.due_date && m.due_date < today;
  const tick = editable
    ? `<form method="post" action="${base}/milestones/${esc(m.id)}/toggle" class="inline"><button class="tick${done ? " on" : ""}" aria-label="${done ? "Mark not done" : "Mark done"}" title="${done ? "Mark not done" : "Mark done"}"></button></form>`
    : `<span class="tick ro${done ? " on" : ""}" aria-hidden="true"></span>`;
  return `<div class="row ms${done ? " done" : ""}">${tick}<div class="grow"><b>${esc(m.title)}</b>${m.note ? `<small>${esc(m.note)}</small>` : ""}${done && m.done_at ? `<small>Done ${esc(relTime(m.done_at))}</small>` : ""}</div>${
    m.due_date ? `<span class="chip${late ? " late" : ""}">${late ? "Late · " : ""}${esc(fmtDay(m.due_date))}</span>` : ""
  }${editable ? `<form method="post" action="${base}/milestones/${esc(m.id)}/delete" class="inline" data-confirm="Remove this milestone?"><button class="linkbtn" aria-label="Remove milestone">Remove</button></form>` : ""}</div>`;
}
function commentList(items, { team }) {
  if (!items.length) return "";
  return `<div class="msgs">${items
    .map(
      (c) => `<div class="msg${c.author_staff ? " mg" : ""}"><div class="msg-h"><b>${esc(c.author_staff ? (team ? c.author_name || c.author_email : "Meridian Gray") : c.author_name || c.author_email)}</b><span class="msg-t">${esc(relTime(c.created_at))}</span></div><div class="msg-b">${esc(c.body)}</div></div>`
    )
    .join("")}</div>`;
}
function filesTable(files, { base, canDelete, team }) {
  if (!files.length) return `<div class="empty"><b>No files yet.</b>Deliverables, documents and assets we share will appear here.</div>`;
  return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>File</th><th>Project</th><th>Added by</th><th class="r">Size</th><th></th></tr></thead><tbody>${files
    .map(
      (f) => `<tr><td><a href="${base}/${esc(f.id)}/download">${esc(f.name)}</a></td><td>${esc(f.project_name || "—")}</td><td>${esc(f.by_staff ? (team ? f.uploader_name || f.uploader_email || "Team" : "Meridian Gray") : f.uploader_name || f.uploader_email || "—")}<div class="small muted">${esc(relTime(f.created_at))}</div></td><td class="r mono">${esc(fmtSize(f.size))}</td><td class="r">${
        canDelete(f) ? `<form method="post" action="${base}/${esc(f.id)}/delete" class="inline" data-confirm="Delete ${esc(f.name)}?"><button class="linkbtn">Delete</button></form>` : ""
      }</td></tr>`
    )
    .join("")}</tbody></table></div>`;
}
function uploadForm(action, projects, { companies = null } = {}) {
  return `<form class="f card" method="post" action="${action}" enctype="multipart/form-data">
    <h3>Add a file</h3>
    ${companies ? `<div class="fld"><label for="u_co">Client</label><select id="u_co" name="company_id" required><option value="">Select a client</option>${companies.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("")}</select></div>` : ""}
    <div class="fld"><label for="u_f">File (up to 25 MB)</label><input id="u_f" name="file" type="file" required></div>
    ${projects.length ? `<div class="fld"><label for="u_p">Project</label><select id="u_p" name="project_id"><option value="">Not tied to a project</option>${projects.map((p) => `<option value="${esc(p.id)}">${esc(companies ? `${p.company_name} · ${p.name}` : p.name)}</option>`).join("")}</select></div>` : ""}
    <button class="btn pri">Upload</button>
  </form>`;
}

async function storeFile(env, request, ctx, companyId, projects) {
  if (!env.FILES) return { err: "e_nostore" };
  let fd;
  try {
    fd = await request.formData();
  } catch {
    return { err: "e_file" };
  }
  const file = fd.get("file");
  if (!file || typeof file === "string" || !file.size) return { err: "e_file" };
  if (file.size > MAX_FILE) return { err: "e_big" };
  const pid = String(fd.get("project_id") || "");
  const project = projects.find((p) => p.id === pid && p.company_id === companyId);
  const id = newId("fl");
  const name = String(file.name || "file").replace(/[\\/\u0000-\u001f"]/g, "_").slice(0, 180) || "file";
  const key = `portal/${companyId}/${id}`;
  await env.FILES.put(key, file.stream ? file.stream() : await file.arrayBuffer(), { httpMetadata: { contentType: file.type || "application/octet-stream" } });
  await env.DB.prepare(`INSERT INTO portal_files (id, company_id, project_id, name, size, content_type, r2_key, uploaded_by, by_staff, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, companyId, project?.id || null, name, file.size, String(file.type || "application/octet-stream").slice(0, 120), key, ctx.user.id, ctx.user.is_staff ? 1 : 0, now())
    .run();
  return { id, name, project };
}

async function sendFile(env, f) {
  if (!env.FILES) return new Response("File storage isn't switched on yet.", { status: 503 });
  const obj = await env.FILES.get(f.r2_key);
  if (!obj) return new Response("That file is missing from storage.", { status: 404 });
  const safe = f.name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}

// ---------- client side ----------

export async function deliveryClientRoute(request, env, ctx, mail, path) {
  const url = new URL(request.url);
  const method = request.method;
  const n = nonce();
  const company = ctx.company;
  const page = (o) => html(request, appPage({ nonce: n, ctx, flash: flashFrom(url), ...o }), n);
  const ip = clientIp(request);
  if (method === "POST" && ctx.viewAs) return redirect(request, path); // preview never changes anything

  // Projects
  if (path === "/projects" && method === "GET") {
    const projects = await projectsOf(env, company.id);
    return page({
      title: "Projects",
      active: "projects",
      crumbs: [[company.name], ["Projects"]],
      body: `${pageHead({ eyebrow: `${company.name} · Projects`, title: `Milestones and deliverables, <em>where things stand.</em>`, lead: "Each project's milestones, what's been delivered and what's next." })}
      ${
        projects.length
          ? `<div class="grid g2">${projects
              .map(
                (pr) => `<a class="card proj" href="/projects/${esc(pr.id)}"><div class="card-h"><h3>${esc(pr.name)}</h3>${statusBdg(pr.status)}</div>${pr.summary ? `<p class="small muted" style="margin:0 0 12px">${esc(pr.summary)}</p>` : ""}${progress(pr)}<p class="small" style="margin:10px 0 0">${esc(nextMs(pr))}${pr.target_date ? ` · target ${esc(fmtDay(pr.target_date))}` : ""}</p></a>`
              )
              .join("")}</div>`
          : `<div class="empty"><b>No projects yet.</b>Once we start work together, each project and its milestones will show up here.</div>`
      }`,
    });
  }
  const pm = path.match(/^\/projects\/(pr_[a-z0-9]+)$/);
  if (pm && method === "GET") {
    const pr = (await projectsOf(env, company.id)).find((x) => x.id === pm[1]);
    if (!pr) return null;
    const [ms, files, tickets] = await Promise.all([milestonesOf(env, pr.id), filesOf(env, company.id, pr.id), env.DB.prepare(`SELECT * FROM portal_tickets WHERE project_id = ? ORDER BY updated_at DESC LIMIT 20`).bind(pr.id).all().then((r) => r.results || [])]);
    return page({
      title: pr.name,
      active: "projects",
      crumbs: [[company.name], ["Projects", "/projects"], [pr.name]],
      body: `${pageHead({ eyebrow: `Project · ${PROJECT_STATUS[pr.status]}`, title: esc(pr.name), lead: `${pr.summary ? esc(pr.summary) + "<br>" : ""}<span class="small muted">${pr.start_date ? `Started ${esc(fmtDay(pr.start_date))}` : ""}${pr.target_date ? ` · target ${esc(fmtDay(pr.target_date))}` : ""}</span>` })}
      <div class="split"><div class="card sec"><div class="card-h"><h2>Milestones</h2></div>${progress(pr)}<div class="rows" style="margin-top:14px">${ms.map((m) => msRow(m)).join("") || `<div class="empty small">Milestones will appear here.</div>`}</div></div>
      <div><div class="card sec"><div class="card-h"><h3>Files</h3><a class="small" href="/files">All files</a></div>${files.length ? `<div class="rows">${files.slice(0, 8).map((f) => `<div class="row"><div class="grow"><a href="/files/${esc(f.id)}/download">${esc(f.name)}</a><small>${esc(fmtSize(f.size))} · ${esc(relTime(f.created_at))}</small></div></div>`).join("")}</div>` : `<div class="empty small">No files on this project yet.</div>`}</div>
      <div class="card sec"><div class="card-h"><h3>Tickets</h3><a class="small" href="/tickets#new">New ticket</a></div>${tickets.length ? `<div class="rows">${tickets.map((t) => `<div class="row"><div class="grow"><a href="/tickets/${esc(t.id)}">#${t.number} ${esc(t.title)}</a></div>${ticketBdg(t.status)}</div>`).join("")}</div>` : `<div class="empty small">No tickets on this project.</div>`}</div></div></div>`,
    });
  }

  // Tickets
  if (path === "/tickets") {
    const projects = (await projectsOf(env, company.id)).filter((x) => x.status !== "done");
    if (method === "POST") {
      const f = await readForm(request);
      const title = clip(f.title, 160), body = clip(f.body, 5000);
      if (!title || !body) return redirect(request, "/tickets?m=e_ticket#new");
      const kind = TICKET_KIND[f.kind] ? f.kind : "request";
      const priority = TICKET_PRIORITY[f.priority] ? f.priority : "normal";
      const project = projects.find((x) => x.id === f.project_id);
      const id = newId("tkt");
      const number = await nextTicketNumber(env, company.id);
      const ts = now();
      await env.DB.prepare(`INSERT INTO portal_tickets (id, company_id, number, title, body, kind, priority, status, project_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?, 'open', ?,?,?,?)`)
        .bind(id, company.id, number, title, body, kind, priority, project?.id || null, ctx.user.id, ts, ts)
        .run();
      await audit(env, ctx, { companyId: company.id, action: "ticket.create", summary: `Opened ticket #${number}: ${title}`, ip });
      await emailTeam(env, mail, {
        subject: `[${company.name}] Ticket #${number}${priority !== "normal" ? ` (${TICKET_PRIORITY[priority]})` : ""}: ${title}`,
        replyTo: ctx.user.email,
        html: p(`<b>${esc(ctx.user.name || ctx.user.email)}</b> (${esc(company.name)}) opened a ${esc(TICKET_KIND[kind].toLowerCase())}${project ? ` on <b>${esc(project.name)}</b>` : ""}:`) + quote(body) + mail.button("Open the ticket", `${adminOrigin(request)}/admin/tickets/${id}`),
      });
      return redirect(request, `/tickets/${id}?m=ticket_opened`);
    }
    const [open, closed] = await Promise.all([ticketsOf(env, { companyId: company.id, open: true }), ticketsOf(env, { companyId: company.id, open: false })]);
    const rows = (list) => `<div class="rows">${list.map((t) => `<div class="row"><div class="grow"><a href="/tickets/${esc(t.id)}"><b>#${t.number} ${esc(t.title)}</b></a><small>${esc(TICKET_KIND[t.kind])}${t.project_name ? ` · ${esc(t.project_name)}` : ""} · updated ${esc(relTime(t.updated_at))}</small></div>${priBdg(t.priority)} ${ticketBdg(t.status)}</div>`).join("")}</div>`;
    return page({
      title: "Tickets",
      active: "tickets",
      crumbs: [[company.name], ["Tickets"]],
      body: `${pageHead({ eyebrow: `${company.name} · Tickets`, title: `Ask for something, <em>see it move.</em>`, lead: "Raise a request or report an issue, and follow it from open to done. We reply here and by email." })}
      <div class="split"><div>
        <div class="card sec"><div class="card-h"><h2>Open <span class="cnt">${open.length}</span></h2></div>${open.length ? rows(open) : `<div class="empty small">No open tickets.</div>`}</div>
        ${closed.length ? `<div class="card sec"><div class="card-h"><h2>Resolved <span class="cnt">${closed.length}</span></h2></div>${rows(closed.slice(0, 30))}</div>` : ""}
      </div>
      <form class="f card" id="new" method="post" action="/tickets"><h3>New ticket</h3>
        <div class="fld"><label for="t_k">What is it?</label><select id="t_k" name="kind">${Object.entries(TICKET_KIND).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></div>
        <div class="fld"><label for="t_t">Subject</label><input id="t_t" name="title" type="text" maxlength="160" required></div>
        <div class="fld"><label for="t_b">Details</label><textarea id="t_b" name="body" rows="6" maxlength="5000" required placeholder="What you need, or what happened and where"></textarea></div>
        <div class="frow">${projects.length ? `<div class="fld"><label for="t_p">Project</label><select id="t_p" name="project_id"><option value="">None</option>${projects.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join("")}</select></div>` : ""}
        <div class="fld"><label for="t_pr">How urgent</label><select id="t_pr" name="priority">${Object.entries(TICKET_PRIORITY).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></div></div>
        <button class="btn pri">Open ticket ${ARROW}</button></form></div>`,
    });
  }
  const tm = path.match(/^\/tickets\/(tkt_[a-z0-9]+)(\/reopen|\/close)?$/);
  if (tm) {
    const t = await env.DB.prepare(`SELECT t.*, p.name AS project_name FROM portal_tickets t LEFT JOIN portal_projects p ON p.id = t.project_id WHERE t.id = ? AND t.company_id = ?`).bind(tm[1], company.id).first();
    if (!t) return null;
    const base = `/tickets/${t.id}`;
    if (method === "POST") {
      const f = await readForm(request);
      if (tm[2] === "/close" && OPEN_TICKET.includes(t.status)) {
        await setTicketStatus(env, t, "closed", ctx, "Closed by the client");
        return redirect(request, `${base}?m=ticket_closed`);
      }
      if (tm[2] === "/reopen" && !OPEN_TICKET.includes(t.status)) {
        await setTicketStatus(env, t, "open", ctx, "Reopened by the client");
        await emailTeam(env, mail, { subject: `[${company.name}] Ticket #${t.number} reopened: ${t.title}`, replyTo: ctx.user.email, html: p(`${esc(ctx.user.name || ctx.user.email)} reopened ticket #${t.number}.`) + mail.button("Open the ticket", `${adminOrigin(request)}/admin/tickets/${t.id}`) });
        return redirect(request, `${base}?m=ticket_reopened`);
      }
      if (tm[2]) return redirect(request, base);
      const body = clip(f.body, 5000);
      if (!body) return redirect(request, `${base}?m=e_msg`);
      const ts = now();
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO portal_ticket_comments (id, ticket_id, company_id, author_id, author_staff, body, created_at) VALUES (?,?,?,?,0,?,?)`).bind(newId("tc"), t.id, company.id, ctx.user.id, body, ts),
        // A client reply puts a ticket that was waiting on them, or resolved, back in our court.
        env.DB.prepare(`UPDATE portal_tickets SET status = CASE WHEN status IN ('waiting_client','resolved') THEN 'open' ELSE status END, updated_at = ? WHERE id = ?`).bind(ts, t.id),
      ]);
      await emailTeam(env, mail, { subject: `[${company.name}] Ticket #${t.number}: ${t.title}`, replyTo: ctx.user.email, html: p(`<b>${esc(ctx.user.name || ctx.user.email)}</b> replied:`) + quote(body) + mail.button("Open the ticket", `${adminOrigin(request)}/admin/tickets/${t.id}`) });
      return redirect(request, `${base}?m=sent#end`);
    }
    if (tm[2]) return null;
    const comments = (await env.DB.prepare(`SELECT c.*, u.name AS author_name, u.email AS author_email FROM portal_ticket_comments c LEFT JOIN portal_users u ON u.id = c.author_id WHERE c.ticket_id = ? ORDER BY c.created_at, c.rowid`).bind(t.id).all()).results || [];
    const open = OPEN_TICKET.includes(t.status);
    return page({
      title: `#${t.number} ${t.title}`,
      active: "tickets",
      crumbs: [[company.name], ["Tickets", "/tickets"], [`#${t.number}`]],
      body: `${pageHead({ eyebrow: `Ticket #${t.number} · ${TICKET_KIND[t.kind]}${t.project_name ? ` · ${t.project_name}` : ""}`, title: esc(t.title), lead: `${ticketBdg(t.status)} ${priBdg(t.priority)} <span class="small muted">Opened ${esc(relTime(t.created_at))}</span>` })}
      <div class="card sec"><div class="msg"><div class="msg-b" style="white-space:pre-line">${esc(t.body)}</div></div>${commentList(comments, { team: false })}<span id="end"></span>
      ${ctx.viewAs ? "" : `<form class="f reply" method="post" action="${base}"><div class="fld"><label for="body" class="sr">Reply</label><textarea id="body" name="body" rows="4" maxlength="5000" required placeholder="${open ? "Add details or reply" : "Reply to reopen this ticket"}"></textarea></div><div class="actions"><button class="btn pri">Send</button>${
        open ? `</div></form><form method="post" action="${base}/close" class="inline" style="margin-top:10px"><button class="linkbtn">Close this ticket, it's sorted</button></form>` : `</div></form>`
      }`}</div>`,
    });
  }

  // Files
  if (path === "/files") {
    const projects = await projectsOf(env, company.id);
    if (method === "POST") {
      const r = await storeFile(env, request, ctx, company.id, projects);
      if (r.err) return redirect(request, `/files?m=${r.err}`);
      await audit(env, ctx, { companyId: company.id, action: "file.upload", summary: `Uploaded ${r.name}`, ip });
      await emailTeam(env, mail, { subject: `[${company.name}] New file: ${r.name}`, html: p(`${esc(ctx.user.name || ctx.user.email)} uploaded <b>${esc(r.name)}</b>${r.project ? ` to ${esc(r.project.name)}` : ""}.`) + mail.button("Open files", `${adminOrigin(request)}/admin/files?client=${company.id}`) });
      return redirect(request, "/files?m=uploaded");
    }
    const files = await filesOf(env, company.id);
    return page({
      title: "Files",
      active: "files",
      crumbs: [[company.name], ["Files"]],
      body: `${pageHead({ eyebrow: `${company.name} · Files`, title: `Everything we've shared, <em>in one place.</em>`, lead: "Deliverables, documents and assets, from us and from your team." })}
      ${env.FILES ? "" : `<div class="flash err">File sharing isn't switched on yet. We'll let you know when it is.</div>`}
      <div class="split"><div>${filesTable(files, { base: "/files", canDelete: (f) => !ctx.viewAs && !f.by_staff && f.uploaded_by === ctx.user.id, team: false })}</div>
      ${env.FILES && !ctx.viewAs ? uploadForm("/files", projects.filter((x) => x.status !== "done")) : ""}</div>`,
    });
  }
  const fm = path.match(/^\/files\/(fl_[a-z0-9]+)\/(download|delete)$/);
  if (fm) {
    const f = await env.DB.prepare(`SELECT * FROM portal_files WHERE id = ? AND company_id = ? AND deleted_at IS NULL`).bind(fm[1], company.id).first();
    if (!f) return null;
    if (fm[2] === "download" && method === "GET") return sendFile(env, f);
    if (fm[2] === "delete" && method === "POST" && !f.by_staff && f.uploaded_by === ctx.user.id) {
      await deleteFile(env, f);
      await audit(env, ctx, { companyId: company.id, action: "file.delete", summary: `Deleted ${f.name}`, ip });
      return redirect(request, "/files?m=file_deleted");
    }
    return redirect(request, "/files");
  }
  return null;
}

async function deleteFile(env, f) {
  await env.DB.prepare(`UPDATE portal_files SET deleted_at = ? WHERE id = ?`).bind(now(), f.id).run();
  if (env.FILES) await env.FILES.delete(f.r2_key).catch(() => {});
}

async function setTicketStatus(env, t, status, ctx, note) {
  const ts = now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE portal_tickets SET status = ?, resolved_at = CASE WHEN ? IN ('resolved','closed') THEN ? ELSE NULL END, updated_at = ? WHERE id = ?`).bind(status, status, ts, ts, t.id),
    env.DB.prepare(`INSERT INTO portal_ticket_comments (id, ticket_id, company_id, author_id, author_staff, body, created_at) VALUES (?,?,?,?,?,?,?)`).bind(newId("tc"), t.id, t.company_id, ctx.user.id, ctx.user.is_staff ? 1 : 0, `${note}.`, ts),
  ]);
}

// ---------- team side ----------

export async function deliveryAdminRoute(request, env, ctx, mail, path) {
  const url = new URL(request.url);
  const method = request.method;
  const n = nonce();
  const page = (o) => html(request, appPage({ nonce: n, ctx, flash: flashFrom(url), ...o }), n);
  const ip = clientIp(request);
  const companies = (await env.DB.prepare(`SELECT id, name FROM portal_companies WHERE status = 'active' ORDER BY name`).all()).results || [];

  // Projects
  if (path === "/admin/projects") {
    if (method === "POST") {
      const f = await readForm(request);
      const company = companies.find((c) => c.id === f.company_id);
      const name = clip(f.name, 160);
      if (!company || !name) return redirect(request, "/admin/projects?m=e_project#new");
      const id = newId("pr");
      const ts = now();
      const stmts = [
        env.DB.prepare(`INSERT INTO portal_projects (id, company_id, name, summary, status, start_date, target_date, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(
          id, company.id, name, clip(f.summary, 1000) || null, PROJECT_STATUS[f.status] ? f.status : "active", dateOrNull(f.start_date), dateOrNull(f.target_date), ctx.user.id, ts, ts
        ),
      ];
      // One milestone per line: "Title" or "Title | 2027-01-31"
      String(f.milestones || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 40).forEach((line, i) => {
        const [t, d] = line.split("|").map((x) => x.trim());
        if (t) stmts.push(env.DB.prepare(`INSERT INTO portal_milestones (id, project_id, company_id, title, due_date, status, sort, created_at) VALUES (?,?,?,?,?, 'todo', ?, ?)`).bind(newId("ms"), id, company.id, t.slice(0, 200), dateOrNull(d), i, ts));
      });
      await env.DB.batch(stmts);
      await audit(env, ctx, { companyId: company.id, action: "project.create", summary: `Created project ${name}`, ip });
      return redirect(request, `/admin/projects/${id}?m=project_created`);
    }
    const clientF = url.searchParams.get("client") || "";
    const projects = (await projectsOf(env, null)).filter((x) => !clientF || x.company_id === clientF);
    return page({
      title: "Projects",
      active: "projects",
      crumbs: [["Admin", "/admin/today"], ["Projects"]],
      body: `${pageHead({ eyebrow: "Admin · Projects", title: `Every project, <em>every milestone.</em>`, lead: "What clients see on their Projects page. Tick milestones off as they're delivered; the client can be told by email." })}
      <form method="get" action="/admin/projects" class="actions filters"><select name="client" data-autosubmit aria-label="Client"><option value="">All clients</option>${companies.map((c) => `<option value="${esc(c.id)}"${c.id === clientF ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select><noscript><button class="btn sm">Filter</button></noscript></form>
      <div class="split"><div>${
        projects.length
          ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Project</th><th>Client</th><th>Status</th><th>Progress</th><th>Next</th></tr></thead><tbody>${projects
              .map((x) => `<tr class="click" data-href="/admin/projects/${esc(x.id)}"><td><a class="rowlink" href="/admin/projects/${esc(x.id)}">${esc(x.name)}</a></td><td>${esc(x.company_name)}</td><td>${statusBdg(x.status)}</td><td class="mono">${x.ms_done}/${x.ms_total}</td><td class="small">${esc(nextMs(x))}</td></tr>`)
              .join("")}</tbody></table></div>`
          : `<div class="empty"><b>No projects yet.</b>Add one on the right; the client sees it straight away.</div>`
      }</div>
      <form class="f card" id="new" method="post" action="/admin/projects"><h3>New project</h3>
        <div class="fld"><label for="p_c">Client</label><select id="p_c" name="company_id" required><option value="">Select a client</option>${companies.map((c) => `<option value="${esc(c.id)}"${c.id === clientF ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select></div>
        <div class="fld"><label for="p_n">Name</label><input id="p_n" name="name" type="text" maxlength="160" required placeholder="Website rebuild"></div>
        <div class="fld"><label for="p_s">Summary (clients see this)</label><textarea id="p_s" name="summary" rows="2" maxlength="1000"></textarea></div>
        <div class="frow"><div class="fld"><label for="p_sd">Start</label><input id="p_sd" name="start_date" type="date" value="${esc(todayIST())}"></div><div class="fld"><label for="p_td">Target</label><input id="p_td" name="target_date" type="date"></div></div>
        <div class="fld"><label for="p_m">Milestones</label><textarea id="p_m" name="milestones" rows="5" placeholder="Discovery | 2027-01-10&#10;Design sign-off | 2027-01-24&#10;Launch"></textarea><span class="hint">One per line. Add “| date” for a due date.</span></div>
        <button class="btn pri">Create project ${ARROW}</button></form></div>`,
    });
  }
  const pm = path.match(/^\/admin\/projects\/(pr_[a-z0-9]+)(\/milestones(?:\/(ms_[a-z0-9]+)\/(toggle|delete))?)?$/);
  if (pm) {
    const pr = (await projectsOf(env, null)).find((x) => x.id === pm[1]);
    if (!pr) return null;
    const base = `/admin/projects/${pr.id}`;
    if (method === "POST") {
      const f = await readForm(request);
      if (pm[3]) {
        const m = await env.DB.prepare(`SELECT * FROM portal_milestones WHERE id = ? AND project_id = ?`).bind(pm[3], pr.id).first();
        if (!m) return redirect(request, base);
        if (pm[4] === "delete") {
          await env.DB.prepare(`DELETE FROM portal_milestones WHERE id = ?`).bind(m.id).run();
          return redirect(request, `${base}?m=saved`);
        }
        const done = m.status !== "done";
        await env.DB.prepare(`UPDATE portal_milestones SET status = ?, done_at = ? WHERE id = ?`).bind(done ? "done" : "todo", done ? now() : null, m.id).run();
        await env.DB.prepare(`UPDATE portal_projects SET updated_at = ? WHERE id = ?`).bind(now(), pr.id).run();
        if (done) {
          await audit(env, ctx, { companyId: pr.company_id, action: "milestone.done", summary: `${pr.name}: ${m.title} done`, ip });
          const sent = await emailCompany(env, mail, pr.company_id, { subject: `${pr.name}: “${m.title}” is done`, html: p(`We've completed <b>${esc(m.title)}</b> on <b>${esc(pr.name)}</b>.`) + mail.button("See the project", `${portalOrigin(request)}/projects/${pr.id}`) });
          return redirect(request, `${base}?m=${sent ? "ms_done" : "ms_done_nomail"}`);
        }
        return redirect(request, `${base}?m=saved`);
      }
      if (pm[2]) {
        const title = clip(f.title, 200);
        if (!title) return redirect(request, `${base}?m=e_ms`);
        await env.DB.prepare(`INSERT INTO portal_milestones (id, project_id, company_id, title, note, due_date, status, sort, created_at) VALUES (?,?,?,?,?,?, 'todo', ?, ?)`).bind(newId("ms"), pr.id, pr.company_id, title, clip(f.note, 300) || null, dateOrNull(f.due_date), 999, now()).run();
        return redirect(request, `${base}?m=saved#ms`);
      }
      const name = clip(f.name, 160);
      if (!name) return redirect(request, `${base}?m=e_project`);
      await env.DB.prepare(`UPDATE portal_projects SET name = ?, summary = ?, status = ?, start_date = ?, target_date = ?, updated_at = ? WHERE id = ?`).bind(name, clip(f.summary, 1000) || null, PROJECT_STATUS[f.status] ? f.status : pr.status, dateOrNull(f.start_date), dateOrNull(f.target_date), now(), pr.id).run();
      if (f.status && f.status !== pr.status) await audit(env, ctx, { companyId: pr.company_id, action: "project.status", summary: `${name}: ${PROJECT_STATUS[pr.status]} → ${PROJECT_STATUS[f.status] || pr.status}`, ip });
      return redirect(request, `${base}?m=saved`);
    }
    if (pm[2]) return null;
    const [ms, files] = await Promise.all([milestonesOf(env, pr.id), filesOf(env, pr.company_id, pr.id)]);
    return page({
      title: pr.name,
      active: "projects",
      crumbs: [["Admin", "/admin/today"], ["Projects", "/admin/projects"], [pr.name]],
      body: `${pageHead({ eyebrow: `${pr.company_name} · Project`, title: esc(pr.name), lead: `${statusBdg(pr.status)} <a class="small" href="/admin/clients/${esc(pr.company_id)}">${esc(pr.company_name)}</a>`, right: `<a class="btn" href="/admin/files?client=${esc(pr.company_id)}">Files</a>` })}
      <div class="split"><div class="card sec" id="ms"><div class="card-h"><h2>Milestones</h2></div>${progress(pr)}
        <div class="rows" style="margin-top:14px">${ms.map((m) => msRow(m, { editable: true, base })).join("") || `<div class="empty small">No milestones yet.</div>`}</div>
        <form class="f" method="post" action="${base}/milestones" style="margin-top:16px"><div class="qrow"><div class="fld grow"><label class="sr" for="m_t">Milestone</label><input id="m_t" name="title" type="text" maxlength="200" placeholder="Add a milestone" required></div><div class="fld"><label class="sr" for="m_d">Due</label><input id="m_d" name="due_date" type="date" aria-label="Due date"></div><button class="btn">Add</button></div></form>
        ${files.length ? `<h3 style="margin-top:24px">Files on this project</h3><div class="rows">${files.map((f) => `<div class="row"><div class="grow"><a href="/admin/files/${esc(f.id)}/download">${esc(f.name)}</a><small>${esc(fmtSize(f.size))} · ${esc(relTime(f.created_at))}</small></div></div>`).join("")}</div>` : ""}
      </div>
      <form class="f card panel" method="post" action="${base}"><h3>Details</h3>
        <div class="fld"><label for="e_n">Name</label><input id="e_n" name="name" type="text" maxlength="160" value="${esc(pr.name)}" required></div>
        <div class="fld"><label for="e_s">Summary</label><textarea id="e_s" name="summary" rows="3" maxlength="1000">${esc(pr.summary || "")}</textarea></div>
        <div class="fld"><label for="e_st">Status</label><select id="e_st" name="status">${Object.entries(PROJECT_STATUS).map(([k, l]) => `<option value="${k}"${k === pr.status ? " selected" : ""}>${l}</option>`).join("")}</select></div>
        <div class="frow"><div class="fld"><label for="e_sd">Start</label><input id="e_sd" name="start_date" type="date" value="${esc(pr.start_date || "")}"></div><div class="fld"><label for="e_td">Target</label><input id="e_td" name="target_date" type="date" value="${esc(pr.target_date || "")}"></div></div>
        <button class="btn pri">Save</button></form></div>`,
    });
  }

  // Tickets
  if (path === "/admin/tickets" && method === "GET") {
    const clientF = url.searchParams.get("client") || "";
    const show = url.searchParams.get("show") === "closed" ? false : true;
    const list = await ticketsOf(env, { companyId: /^co_[a-z0-9]+$/.test(clientF) ? clientF : null, open: show });
    return page({
      title: "Tickets",
      active: "tickets",
      crumbs: [["Admin", "/admin/today"], ["Tickets"]],
      body: `${pageHead({ eyebrow: "Admin · Tickets", title: `Client requests, <em>none dropped.</em>`, lead: "Urgent first, then the most recently active. A client reply puts a ticket back to Open." })}
      <form method="get" action="/admin/tickets" class="actions filters"><select name="client" data-autosubmit aria-label="Client"><option value="">All clients</option>${companies.map((c) => `<option value="${esc(c.id)}"${c.id === clientF ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select>
      <select name="show" data-autosubmit aria-label="Which tickets"><option value="">Open</option><option value="closed"${show ? "" : " selected"}>Resolved and closed</option></select><noscript><button class="btn sm">Filter</button></noscript></form>
      ${
        list.length
          ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Ticket</th><th>Client</th><th>Status</th><th>Updated</th></tr></thead><tbody>${list
              .map((t) => `<tr class="click" data-href="/admin/tickets/${esc(t.id)}"><td><a class="rowlink" href="/admin/tickets/${esc(t.id)}">#${t.number} ${esc(t.title)}</a> ${priBdg(t.priority)}<div class="small muted">${esc(TICKET_KIND[t.kind])}${t.project_name ? ` · ${esc(t.project_name)}` : ""}</div></td><td>${esc(t.company_name)}</td><td>${ticketBdg(t.status, true)}</td><td class="mono">${esc(relTime(t.updated_at))}</td></tr>`)
              .join("")}</tbody></table></div>`
          : `<div class="empty"><b>${show ? "No open tickets." : "Nothing resolved yet."}</b>Clients raise tickets from their portal.</div>`
      }`,
    });
  }
  const tm = path.match(/^\/admin\/tickets\/(tkt_[a-z0-9]+)$/);
  if (tm) {
    const t = await env.DB.prepare(`SELECT t.*, c.name AS company_name, p.name AS project_name, u.name AS author_name, u.email AS author_email FROM portal_tickets t JOIN portal_companies c ON c.id = t.company_id LEFT JOIN portal_projects p ON p.id = t.project_id LEFT JOIN portal_users u ON u.id = t.created_by WHERE t.id = ?`).bind(tm[1]).first();
    if (!t) return null;
    const base = `/admin/tickets/${t.id}`;
    if (method === "POST") {
      const f = await readForm(request);
      const body = clip(f.body, 5000);
      const status = TICKET_STATUS[f.status] ? f.status : t.status;
      if (!body && status === t.status) return redirect(request, `${base}?m=e_msg`);
      const ts = now();
      const stmts = [env.DB.prepare(`UPDATE portal_tickets SET status = ?, resolved_at = CASE WHEN ? IN ('resolved','closed') THEN COALESCE(resolved_at, ?) ELSE NULL END, updated_at = ? WHERE id = ?`).bind(status, status, ts, ts, t.id)];
      if (body) stmts.push(env.DB.prepare(`INSERT INTO portal_ticket_comments (id, ticket_id, company_id, author_id, author_staff, body, created_at) VALUES (?,?,?,?,1,?,?)`).bind(newId("tc"), t.id, t.company_id, ctx.user.id, body, ts));
      if (status !== t.status) stmts.push(env.DB.prepare(`INSERT INTO portal_ticket_comments (id, ticket_id, company_id, author_id, author_staff, body, created_at) VALUES (?,?,?,?,1,?,?)`).bind(newId("tc"), t.id, t.company_id, ctx.user.id, `Status changed to ${TICKET_STATUS[status]}.`, ts));
      await env.DB.batch(stmts);
      if (status !== t.status) await audit(env, ctx, { companyId: t.company_id, action: "ticket.status", summary: `Ticket #${t.number}: ${TICKET_STATUS[t.status]} → ${TICKET_STATUS[status]}`, ip });
      let sent = 1;
      if (body || ["waiting_client", "resolved"].includes(status)) {
        sent = await emailCompany(env, mail, t.company_id, {
          subject: `Ticket #${t.number}: ${status === "resolved" ? "resolved" : status === "waiting_client" ? "we need something from you" : "new reply"} · ${t.title}`,
          html: (body ? p(`Meridian Gray replied on <b>#${t.number} ${esc(t.title)}</b>:`) + quote(body) : p(`<b>#${t.number} ${esc(t.title)}</b> is now <b>${esc(TICKET_STATUS[status].toLowerCase())}</b>.`)) + mail.button("Open the ticket", `${portalOrigin(request)}/tickets/${t.id}`),
        });
      }
      return redirect(request, `${base}?m=${sent ? "sent" : "sent_nomail"}#end`);
    }
    const comments = (await env.DB.prepare(`SELECT c.*, u.name AS author_name, u.email AS author_email FROM portal_ticket_comments c LEFT JOIN portal_users u ON u.id = c.author_id WHERE c.ticket_id = ? ORDER BY c.created_at, c.rowid`).bind(t.id).all()).results || [];
    return page({
      title: `#${t.number} ${t.title}`,
      active: "tickets",
      crumbs: [["Admin", "/admin/today"], ["Tickets", "/admin/tickets"], [`#${t.number}`]],
      body: `${pageHead({ eyebrow: `${t.company_name} · Ticket #${t.number} · ${TICKET_KIND[t.kind]}${t.project_name ? ` · ${t.project_name}` : ""}`, title: esc(t.title), lead: `${ticketBdg(t.status, true)} ${priBdg(t.priority)} <span class="small muted">Opened by ${esc(t.author_name || t.author_email || "client")} ${esc(relTime(t.created_at))}</span>` })}
      <div class="card sec"><div class="msg"><div class="msg-b" style="white-space:pre-line">${esc(t.body)}</div></div>${commentList(comments, { team: true })}<span id="end"></span>
      <form class="f reply" method="post" action="${base}"><div class="fld"><label for="body" class="sr">Reply</label><textarea id="body" name="body" rows="4" maxlength="5000" placeholder="Reply to the client (optional when only changing the status)"></textarea></div>
      <div class="actions"><select name="status" aria-label="Status">${Object.entries(TICKET_STATUS_TEAM).map(([k, l]) => `<option value="${k}"${k === t.status ? " selected" : ""}>${l}</option>`).join("")}</select><button class="btn pri">Send</button><span class="small muted">The client gets an email for replies, and when it's waiting on them or resolved.</span></div></form></div>`,
    });
  }

  // Files
  if (path === "/admin/files") {
    const projects = await projectsOf(env, null);
    if (method === "POST") {
      // company_id comes with the multipart body, so read it from a clone first.
      let cid = "";
      try {
        cid = String((await request.clone().formData()).get("company_id") || "");
      } catch {}
      const company = companies.find((c) => c.id === cid);
      if (!company) return redirect(request, "/admin/files?m=e_file");
      const r = await storeFile(env, request, ctx, company.id, projects);
      if (r.err) return redirect(request, `/admin/files?client=${company.id}&m=${r.err}`);
      await audit(env, ctx, { companyId: company.id, action: "file.upload", summary: `Shared ${r.name}`, ip });
      const sent = await emailCompany(env, mail, company.id, { subject: `New file from Meridian Gray: ${r.name}`, html: p(`We've shared <b>${esc(r.name)}</b>${r.project ? ` on <b>${esc(r.project.name)}</b>` : ""} in your portal.`) + mail.button("Open your files", `${portalOrigin(request)}/files`) });
      return redirect(request, `/admin/files?client=${company.id}&m=${sent ? "uploaded" : "uploaded_nomail"}`);
    }
    const clientF = url.searchParams.get("client") || "";
    const company = companies.find((c) => c.id === clientF);
    const files = company ? await filesOf(env, company.id) : [];
    return page({
      title: "Files",
      active: "files",
      crumbs: [["Admin", "/admin/today"], ["Files"]],
      body: `${pageHead({ eyebrow: "Admin · Files", title: `Shared files, <em>per client.</em>`, lead: "Files you add here appear on the client's Files page, and they get an email." })}
      ${env.FILES ? "" : `<div class="flash err">File storage isn't switched on yet: it needs a Cloudflare R2 bucket bound to this Worker as FILES.</div>`}
      <form method="get" action="/admin/files" class="actions filters"><select name="client" data-autosubmit aria-label="Client"><option value="">Pick a client</option>${companies.map((c) => `<option value="${esc(c.id)}"${c.id === clientF ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select><noscript><button class="btn sm">Show</button></noscript></form>
      <div class="split"><div>${company ? filesTable(files, { base: "/admin/files", canDelete: () => true, team: true }) : `<div class="empty"><b>Pick a client</b>to see their files.</div>`}</div>
      ${env.FILES ? uploadForm("/admin/files", projects.filter((x) => x.status !== "done" && (!company || x.company_id === company.id)), { companies: company ? [company] : companies }) : ""}</div>`,
    });
  }
  const fm = path.match(/^\/admin\/files\/(fl_[a-z0-9]+)\/(download|delete)$/);
  if (fm) {
    const f = await env.DB.prepare(`SELECT * FROM portal_files WHERE id = ? AND deleted_at IS NULL`).bind(fm[1]).first();
    if (!f) return null;
    if (fm[2] === "download" && method === "GET") return sendFile(env, f);
    if (fm[2] === "delete" && method === "POST") {
      await deleteFile(env, f);
      await audit(env, ctx, { companyId: f.company_id, action: "file.delete", summary: `Deleted ${f.name}`, ip });
      return redirect(request, `/admin/files?client=${f.company_id}&m=file_deleted`);
    }
  }
  return null;
}
