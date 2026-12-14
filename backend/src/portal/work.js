// Business Hub, team side: Today, Tasks and Leads. Team-only pages on
// admin.meridiangray.in; clients never see any of this.
//
// - Leads are imported automatically from the website's own tables
//   (project briefs, System Finder health checks, strategy-call bookings) the
//   first time a team page loads after a submission. A second submission from
//   the same email lands on the same lead as a note instead of a duplicate.
// - Tasks are the founders' own to-do list: priority, due date, status, and an
//   optional link to a client or a lead.

import { now, newId, normEmail, isEmail, audit } from "./db.js";
import { esc, appPage, pageHead, ARROW } from "./ui.js";
import { html, redirect, readForm, clientIp, flashFrom, nonce } from "./http.js";
import { todayIST, fmtDay, fmtWhen, relTime } from "./time.js";
import { fmtMoney, parseAmount } from "./money.js";
import { addPerson } from "./admin.js";

export const STAGES = [
  ["new", "New"],
  ["contacted", "Contacted"],
  ["qualified", "Qualified"],
  ["proposal", "Proposal sent"],
  ["won", "Won"],
  ["lost", "Lost"],
];
const STAGE = Object.fromEntries(STAGES);
const OPEN_STAGES = ["new", "contacted", "qualified", "proposal"];

export const SOURCES = {
  website_brief: "Website enquiry",
  health_check: "Health check",
  call_booking: "Call booking",
  referral: "Referral",
  linkedin: "LinkedIn",
  whatsapp: "WhatsApp",
  manual: "Added by hand",
  other: "Other",
};
const MANUAL_SOURCES = ["referral", "linkedin", "whatsapp", "manual", "other"];

export const STATUSES = [
  ["todo", "To do"],
  ["doing", "Doing"],
  ["waiting", "Waiting"],
  ["done", "Done"],
];
const STATUS = Object.fromEntries(STATUSES);
export const PRIORITY = { 1: "Urgent", 2: "High", 3: "Normal", 4: "Low" };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const dateOrNull = (v) => (DATE_RE.test(String(v || "")) ? String(v) : null);
const sqlTs = (s) => {
  const t = Date.parse(String(s || "").replace(" ", "T") + "Z");
  return Number.isFinite(t) ? Math.floor(t / 1000) : now();
};
// Only ever go back to a team page on this site.
const safeBack = (v, fallback) => (/^\/admin(\/[a-z0-9_/-]*)?(\?[a-z0-9_=&-]*)?$/i.test(String(v || "")) ? String(v) : fallback);
const withMsg = (path, m) => `${path}${path.includes("?") ? "&" : "?"}m=${m}`;

// ---------- import from the website ----------

async function attachSource(env, source, sourceId, row) {
  const ts = sqlTs(row.created_at);
  const email = normEmail(row.email);
  const existing = email ? await env.DB.prepare(`SELECT id FROM portal_leads WHERE email = ? ORDER BY created_at DESC LIMIT 1`).bind(email).first() : null;
  const stmts = [];
  let leadId;
  if (existing) {
    leadId = existing.id;
    stmts.push(
      env.DB.prepare(`INSERT INTO portal_lead_notes (id, lead_id, author_id, kind, body, created_at) VALUES (?,?,?,?,?,?)`).bind(newId("ln"), leadId, null, "source", `${SOURCES[source]}: ${row.brief}`.slice(0, 4000), ts),
      env.DB.prepare(`UPDATE portal_leads SET last_activity_at = MAX(last_activity_at, ?), created_at = MIN(created_at, ?), updated_at = ?, phone = COALESCE(phone, ?), company_name = COALESCE(company_name, ?), city = COALESCE(city, ?) WHERE id = ?`).bind(ts, ts, now(), row.phone || null, row.company_name || null, row.city || null, leadId)
    );
    if (row.next_date) stmts.push(env.DB.prepare(`UPDATE portal_leads SET next_step = ?, next_date = ? WHERE id = ? AND (next_date IS NULL OR next_date < ?)`).bind(row.next_step, row.next_date, leadId, row.next_date));
  } else {
    leadId = newId("ld");
    stmts.push(
      env.DB.prepare(
        `INSERT INTO portal_leads (id, name, email, phone, company_name, city, source, service, brief, stage, next_step, next_date, created_at, updated_at, last_activity_at)
         VALUES (?,?,?,?,?,?,?,?,?, 'new', ?,?,?,?,?)`
      ).bind(leadId, row.name || null, email || null, row.phone || null, row.company_name || null, row.city || null, source, row.service || null, String(row.brief || "").slice(0, 4000), row.next_step || null, row.next_date || null, ts, ts, ts)
    );
  }
  stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO portal_lead_sources (source, source_id, lead_id, created_at) VALUES (?,?,?,?)`).bind(source, sourceId, leadId, now()));
  await env.DB.batch(stmts);
}

const IMPORTS = [
  {
    source: "website_brief",
    sql: `SELECT t.* FROM contact_submissions t LEFT JOIN portal_lead_sources s ON s.source = 'website_brief' AND s.source_id = t.id WHERE s.lead_id IS NULL ORDER BY t.id LIMIT 100`,
    map: (r) => ({
      ...r,
      company_name: r.business_name,
      service: r.industry,
      brief: [
        r.main_problem && `Problem: ${r.main_problem}`,
        r.current_process && `How they work today: ${r.current_process}`,
        r.planned_investment && `Budget: ${r.planned_investment}`,
        r.preferred_contact && `Prefers: ${r.preferred_contact}`,
        r.website && `Website: ${r.website}`,
      ].filter(Boolean).join("\n"),
    }),
  },
  {
    source: "health_check",
    sql: `SELECT t.* FROM health_check_submissions t LEFT JOIN portal_lead_sources s ON s.source = 'health_check' AND s.source_id = t.id WHERE s.lead_id IS NULL ORDER BY t.id LIMIT 100`,
    map: (r) => ({
      ...r,
      company_name: r.business_name,
      service: [r.sector, r.custom_label || r.business_type].filter(Boolean).join(" · "),
      brief: [
        `Took the System Finder health check${r.score_overall != null ? ` and scored ${r.score_overall}/100` : ""}.`,
        [r.sector, r.custom_label || r.business_type].filter(Boolean).join(" › "),
        [r.role && `Role: ${r.role}`, r.team_size && `Team: ${r.team_size}`, r.turnover && `Turnover: ${r.turnover}`, r.branches && `Branches: ${r.branches}`].filter(Boolean).join(" · "),
        r.website && `Website: ${r.website}`,
      ].filter(Boolean).join("\n"),
    }),
  },
  {
    source: "call_booking",
    sql: `SELECT t.* FROM call_bookings t LEFT JOIN portal_lead_sources s ON s.source = 'call_booking' AND s.source_id = t.id WHERE s.lead_id IS NULL ORDER BY t.id LIMIT 100`,
    map: (r) => ({
      ...r,
      company_name: r.business_name,
      service: [r.sector, r.business_type].filter(Boolean).join(" · "),
      next_step: "Strategy call",
      next_date: dateOrNull(r.call_date),
      brief: [`Booked a strategy call for ${r.call_date || "?"} at ${r.call_time || "?"}${r.mode ? ` (${r.mode})` : ""}.`, r.notes && `Notes: ${r.notes}`, r.status && `Booking status: ${r.status}`].filter(Boolean).join("\n"),
    }),
  },
];

let lastSync = 0;
export async function syncLeads(env, { force = false } = {}) {
  // At most once a minute per Worker instance; each run is cheap anyway.
  if (!force && Date.now() - lastSync < 60_000) return 0;
  lastSync = Date.now();
  let n = 0;
  for (const imp of IMPORTS) {
    let rows = [];
    try {
      rows = (await env.DB.prepare(imp.sql).all()).results || [];
    } catch (e) {
      // The website table doesn't exist (local dev) or has changed shape.
      console.log(`syncLeads ${imp.source}:`, e && e.message);
      continue;
    }
    for (const r of rows) {
      try {
        await attachSource(env, imp.source, r.id, imp.map(r));
        n++;
      } catch (e) {
        console.log(`syncLeads ${imp.source} #${r.id}:`, e && e.message);
      }
    }
  }
  return n;
}

// ---------- shared bits ----------

async function staffUsers(env) {
  return (await env.DB.prepare(`SELECT id, name, email FROM portal_users WHERE is_staff = 1 AND status = 'active' ORDER BY COALESCE(name, email)`).all()).results || [];
}
async function activeCompanies(env) {
  return (await env.DB.prepare(`SELECT id, name FROM portal_companies WHERE status = 'active' ORDER BY name`).all()).results || [];
}
async function openLeads(env) {
  return (await env.DB.prepare(`SELECT id, name, company_name, email FROM portal_leads WHERE stage IN ('new','contacted','qualified','proposal') ORDER BY last_activity_at DESC LIMIT 200`).all()).results || [];
}
const leadLabel = (l) => l.company_name ? `${l.company_name}${l.name ? ` (${l.name})` : ""}` : l.name || l.email || "Unnamed lead";
const who = (u) => (u ? u.name || u.email.split("@")[0] : "");

export async function workBadges(env) {
  const today = todayIST();
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM portal_leads WHERE stage = 'new') AS leads,
            (SELECT COUNT(*) FROM portal_tasks WHERE status != 'done' AND due_date IS NOT NULL AND due_date <= ?) AS tasks`
  )
    .bind(today)
    .first();
  return { leads: r?.leads || 0, tasks: r?.tasks || 0 };
}

function dueChip(d, done = false) {
  if (!d) return "";
  const today = todayIST();
  const cls = !done && d < today ? " late" : !done && d === today ? " today" : "";
  const label = d === today ? "Today" : fmtDay(d);
  return `<span class="chip${cls}">${!done && d < today ? "Overdue · " : ""}${esc(label)}</span>`;
}
const priTag = (p) => `<span class="pri p${p}">${esc(PRIORITY[p] || "Normal")}</span>`;

function linkSelect(name, companies, leads, current = "") {
  return `<select name="${name}"><option value="">Not linked</option>${
    companies.length ? `<optgroup label="Clients">${companies.map((c) => `<option value="${esc(c.id)}"${c.id === current ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</optgroup>` : ""
  }${leads.length ? `<optgroup label="Leads">${leads.map((l) => `<option value="${esc(l.id)}"${l.id === current ? " selected" : ""}>${esc(leadLabel(l))}</option>`).join("")}</optgroup>` : ""}</select>`;
}
function ownerSelect(name, staff, current = "") {
  return `<select name="${name}"><option value="">Anyone</option>${staff.map((u) => `<option value="${esc(u.id)}"${u.id === current ? " selected" : ""}>${esc(who(u))}</option>`).join("")}</select>`;
}
function prioritySelect(name, current = 3) {
  return `<select name="${name}">${[1, 2, 3, 4].map((p) => `<option value="${p}"${p === Number(current) ? " selected" : ""}>${PRIORITY[p]}</option>`).join("")}</select>`;
}

async function resolveLink(env, v) {
  const s = String(v || "");
  if (/^co_[a-z0-9]+$/.test(s) && (await env.DB.prepare(`SELECT 1 FROM portal_companies WHERE id = ?`).bind(s).first())) return { company_id: s, lead_id: null };
  if (/^ld_[a-z0-9]+$/.test(s) && (await env.DB.prepare(`SELECT 1 FROM portal_leads WHERE id = ?`).bind(s).first())) return { company_id: null, lead_id: s };
  return { company_id: null, lead_id: null };
}

function quickAdd({ companies, leads, staff, back, link = "", me = "" }) {
  return `<form class="f qadd" method="post" action="/admin/tasks">
    <input type="hidden" name="back" value="${esc(back)}">
    <div class="qrow"><div class="fld grow"><label for="qa_t" class="sr">New task</label><input id="qa_t" name="title" type="text" maxlength="200" placeholder="Add a task, then press Enter" required></div>
    <div class="fld"><label for="qa_p" class="sr">Priority</label>${prioritySelect("priority", 3).replace("<select", '<select id="qa_p" aria-label="Priority"')}</div>
    <div class="fld"><label for="qa_d" class="sr">Due</label><input id="qa_d" name="due_date" type="date" aria-label="Due date"></div>
    ${link ? `<input type="hidden" name="link" value="${esc(link)}">` : `<div class="fld"><label class="sr" for="qa_l">Link</label>${linkSelect("link", companies, leads).replace("<select", '<select id="qa_l" aria-label="Link to a client or lead"')}</div>`}
    <input type="hidden" name="owner_id" value="${esc(me)}">
    <button class="btn pri">Add</button></div>
  </form>`;
}

function taskRow(t, back, { showLink = true } = {}) {
  const done = t.status === "done";
  const link = showLink && (t.company_name || t.lead_label) ? `<small>${t.company_name ? `<a href="/admin/clients/${esc(t.company_id)}">${esc(t.company_name)}</a>` : `<a href="/admin/leads/${esc(t.lead_id)}">${esc(t.lead_label)}</a>`}</small>` : "";
  return `<div class="row task${done ? " done" : ""}">
    <form method="post" action="/admin/tasks/${esc(t.id)}/status" class="inline"><input type="hidden" name="back" value="${esc(back)}"><input type="hidden" name="status" value="${done ? "todo" : "done"}"><button class="tick${done ? " on" : ""}" aria-label="${done ? "Mark not done" : "Mark done"}" title="${done ? "Mark not done" : "Mark done"}"></button></form>
    <div class="grow"><a class="t" href="/admin/tasks/${esc(t.id)}">${esc(t.title)}</a>${link}</div>
    ${priTag(t.priority)} ${dueChip(t.due_date, done)}${t.status === "waiting" ? ' <span class="bdg grey">Waiting</span>' : t.status === "doing" ? ' <span class="bdg blue">Doing</span>' : ""}
  </div>`;
}

const TASK_SELECT = `SELECT t.*, c.name AS company_name, COALESCE(l.company_name, l.name, l.email) AS lead_label, u.name AS owner_name, u.email AS owner_email
  FROM portal_tasks t LEFT JOIN portal_companies c ON c.id = t.company_id LEFT JOIN portal_leads l ON l.id = t.lead_id LEFT JOIN portal_users u ON u.id = t.owner_id`;
const TASK_ORDER = `ORDER BY CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END, t.due_date, t.priority, t.created_at`;

// ---------- routes ----------

export async function workRoute(request, env, ctx, mail, path) {
  const url = new URL(request.url);
  const method = request.method;
  const ip = clientIp(request);
  const n = nonce();
  const page = (o) => html(request, appPage({ nonce: n, ctx, flash: flashFrom(url), ...o }), n);
  const today = todayIST();

  // ----- Today -----
  if (path === "/admin/today" && method === "GET") {
    await syncLeads(env);
    const [companies, leads, staff] = await Promise.all([activeCompanies(env), openLeads(env), staffUsers(env)]);
    const open = (await env.DB.prepare(`${TASK_SELECT} WHERE t.status != 'done' ${TASK_ORDER}`).all()).results || [];
    const overdue = open.filter((t) => t.due_date && t.due_date < today);
    const dueToday = open.filter((t) => t.due_date === today);
    const focus = open
      .filter((t) => !(t.due_date && t.due_date <= today) && t.status !== "waiting" && (t.priority <= 2 || t.status === "doing"))
      .sort((a, b) => a.priority - b.priority)
      .slice(0, 7);
    const soon = open.filter((t) => t.due_date && t.due_date > today && t.due_date <= addDays(today, 7));
    const waiting = open.filter((t) => t.status === "waiting");
    const doneToday = (await env.DB.prepare(`SELECT COUNT(*) AS c FROM portal_tasks WHERE status = 'done' AND done_at >= ?`).bind(startOfTodayIST()).first())?.c || 0;

    const needs = await needsAttention(env, today);
    const meetings = (await env.DB.prepare(
      `SELECT mt.id, mt.title, mt.starts_at, c.name AS company_name FROM portal_meetings mt JOIN portal_companies c ON c.id = mt.company_id
        WHERE mt.status = 'scheduled' AND mt.starts_at >= ? AND mt.starts_at < ? ORDER BY mt.starts_at LIMIT 8`
    ).bind(now() - 3600, now() + 7 * 86400).all()).results || [];

    const back = "/admin/today";
    const list = (items, empty) => (items.length ? `<div class="rows">${items.map((t) => taskRow(t, back)).join("")}</div>` : `<div class="empty small">${empty}</div>`);
    const greet = greeting();
    const first = (ctx.user.name || "").split(" ")[0];

    return page({
      title: "Today",
      active: "today",
      crumbs: [["Admin", "/admin/today"], ["Today"]],
      body: `${pageHead({ eyebrow: `Today · ${fmtDay(today)}`, title: `${esc(greet)}${first ? `, ${esc(first)}` : ""}. <em>Here's your day.</em>`, lead: "What's late, what's due, and what needs a decision, in that order." })}
      ${quickAdd({ companies, leads, staff, back, me: ctx.user.id })}
      <div class="grid g4" style="margin:22px 0 28px">
        <a class="card stat${overdue.length ? " alert" : ""}" href="/admin/tasks?due=overdue"><div class="k">Overdue</div><div class="v">${overdue.length}</div><div class="s">tasks past their date</div></a>
        <div class="card stat"><div class="k">Due today</div><div class="v">${dueToday.length}</div><div class="s">${doneToday} done today</div></div>
        <a class="card stat" href="/admin/leads?stage=new"><div class="k">New leads</div><div class="v">${needs.newLeads.length}</div><div class="s">not contacted yet</div></a>
        <a class="card stat" href="/admin/billing?status=open"><div class="k">Money overdue</div><div class="v">${needs.overdueInvoices.length}</div><div class="s">${esc(needs.overdueTotal)}</div></a>
      </div>
      <div class="split today">
        <div>
          ${overdue.length ? `<div class="card sec"><div class="card-h"><h2>Overdue <span class="cnt">${overdue.length}</span></h2></div>${list(overdue, "")}</div>` : ""}
          <div class="card sec"><div class="card-h"><h2>Due today <span class="cnt">${dueToday.length}</span></h2></div>${list(dueToday, "Nothing due today.")}</div>
          <div class="card sec"><div class="card-h"><h2>Focus</h2><span class="small muted">Urgent and high priority, and what you're doing</span></div>${list(focus, "Nothing urgent. Pick from your <a href=\"/admin/tasks\">task board</a>.")}</div>
          <div class="card sec"><div class="card-h"><h2>Next 7 days <span class="cnt">${soon.length}</span></h2></div>${list(soon, "Nothing dated this week.")}</div>
          ${waiting.length ? `<div class="card sec"><div class="card-h"><h2>Waiting on someone <span class="cnt">${waiting.length}</span></h2></div>${list(waiting, "")}</div>` : ""}
        </div>
        <div>
          ${needsPanel(needs)}
          <div class="card sec"><div class="card-h"><h3>Meetings this week</h3><a class="small" href="/admin/meetings">All</a></div>${
            meetings.length
              ? `<div class="rows">${meetings.map((m) => `<div class="row"><div class="grow"><a href="/admin/meetings/${esc(m.id)}"><b>${esc(m.title)}</b></a><small>${esc(m.company_name)} · ${esc(fmtWhen(m.starts_at, { short: true }))}</small></div></div>`).join("")}</div>`
              : `<div class="empty small">No meetings in the next 7 days.</div>`
          }</div>
        </div>
      </div>`,
    });
  }

  // ----- Tasks -----
  if (path === "/admin/tasks" && method === "POST") {
    const f = await readForm(request);
    const back = safeBack(f.back, "/admin/tasks");
    const title = clip(f.title, 200);
    if (!title) return redirect(request, withMsg(back, "e_task"));
    const link = await resolveLink(env, f.link);
    const owner = (await staffUsers(env)).find((u) => u.id === f.owner_id)?.id || null;
    const ts = now();
    await env.DB.prepare(
      `INSERT INTO portal_tasks (id, title, notes, status, priority, due_date, company_id, lead_id, owner_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    )
      .bind(newId("tk"), title, clip(f.notes, 4000) || null, STATUS[f.status] ? f.status : "todo", clampPri(f.priority), dateOrNull(f.due_date), link.company_id, link.lead_id, owner, ctx.user.id, ts, ts)
      .run();
    if (link.lead_id) await touchLead(env, link.lead_id);
    return redirect(request, withMsg(back, "task_added"));
  }

  if (path === "/admin/tasks" && method === "GET") {
    const [companies, leads, staff] = await Promise.all([activeCompanies(env), openLeads(env), staffUsers(env)]);
    const mine = url.searchParams.get("who") === "me";
    const due = url.searchParams.get("due");
    const client = url.searchParams.get("client") || "";
    const where = [];
    const binds = [];
    if (mine) { where.push("t.owner_id = ?"); binds.push(ctx.user.id); }
    if (/^co_[a-z0-9]+$/.test(client)) { where.push("t.company_id = ?"); binds.push(client); }
    if (due === "overdue") { where.push("t.status != 'done' AND t.due_date < ?"); binds.push(today); }
    where.push("(t.status != 'done' OR t.done_at >= ?)");
    binds.push(now() - 14 * 86400);
    const rows = (await env.DB.prepare(`${TASK_SELECT} WHERE ${where.join(" AND ")} ${TASK_ORDER}`).bind(...binds).all()).results || [];
    const sp = new URLSearchParams(url.search);
    sp.delete("m");
    const back = "/admin/tasks" + (sp.toString() ? `?${sp}` : "");
    const col = ([k, label]) => {
      const items = rows.filter((t) => t.status === k).sort((a, b) => (k === "done" ? (b.done_at || 0) - (a.done_at || 0) : a.priority - b.priority || String(a.due_date || "9").localeCompare(String(b.due_date || "9"))));
      return `<section class="col"><h3>${esc(label)} <span class="cnt">${items.length}</span></h3>${
        items.map((t) => taskCard(t, back)).join("") || `<div class="empty small">Nothing here.</div>`
      }</section>`;
    };
    const filters = `<form method="get" action="/admin/tasks" class="actions filters">
      <select name="who" data-autosubmit aria-label="Whose tasks"><option value="">Everyone's tasks</option><option value="me"${mine ? " selected" : ""}>My tasks</option></select>
      <select name="client" data-autosubmit aria-label="Client"><option value="">All clients</option>${companies.map((c) => `<option value="${esc(c.id)}"${c.id === client ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select>
      ${due === "overdue" ? `<a class="small" href="/admin/tasks">Show all, not just overdue</a>` : ""}
      <noscript><button class="btn sm">Filter</button></noscript></form>`;
    return page({
      title: "Tasks",
      active: "tasks",
      crumbs: [["Admin", "/admin/today"], ["Tasks"]],
      body: `${pageHead({ eyebrow: "Admin · Tasks", title: `Everything on the plate, <em>by status.</em>`, lead: "Move a card along as it progresses. Done cards stay for two weeks, then drop off the board." })}
      ${quickAdd({ companies, leads, staff, back, me: ctx.user.id })}
      ${filters}
      <div class="board">${STATUSES.map(col).join("")}</div>`,
    });
  }

  const tm = path.match(/^\/admin\/tasks\/(tk_[a-z0-9]+)(\/status|\/delete)?$/);
  if (tm) {
    const t = await env.DB.prepare(`${TASK_SELECT} WHERE t.id = ?`).bind(tm[1]).first();
    if (!t) return null;
    const sub = tm[2] || "";
    if (method === "POST") {
      const f = await readForm(request);
      const back = safeBack(f.back, `/admin/tasks/${t.id}`);
      if (sub === "/status") {
        const st = STATUS[f.status] ? f.status : t.status;
        await env.DB.prepare(`UPDATE portal_tasks SET status = ?, done_at = CASE WHEN ? = 'done' THEN COALESCE(done_at, ?) ELSE NULL END, updated_at = ? WHERE id = ?`).bind(st, st, now(), now(), t.id).run();
        if (t.lead_id) await touchLead(env, t.lead_id);
        return redirect(request, back);
      }
      if (sub === "/delete") {
        await env.DB.prepare(`DELETE FROM portal_tasks WHERE id = ?`).bind(t.id).run();
        return redirect(request, withMsg(safeBack(f.back, "/admin/tasks"), "task_deleted"));
      }
      const title = clip(f.title, 200);
      if (!title) return redirect(request, `/admin/tasks/${t.id}?m=e_task`);
      const link = await resolveLink(env, f.link);
      const owner = (await staffUsers(env)).find((u) => u.id === f.owner_id)?.id || null;
      const st = STATUS[f.status] ? f.status : t.status;
      await env.DB.prepare(
        `UPDATE portal_tasks SET title = ?, notes = ?, status = ?, priority = ?, due_date = ?, company_id = ?, lead_id = ?, owner_id = ?, done_at = CASE WHEN ? = 'done' THEN COALESCE(done_at, ?) ELSE NULL END, updated_at = ? WHERE id = ?`
      )
        .bind(title, clip(f.notes, 4000) || null, st, clampPri(f.priority), dateOrNull(f.due_date), link.company_id, link.lead_id, owner, st, now(), now(), t.id)
        .run();
      return redirect(request, `/admin/tasks/${t.id}?m=saved`);
    }
    if (sub) return null;
    const [companies, leads, staff] = await Promise.all([activeCompanies(env), openLeads(env), staffUsers(env)]);
    if (t.lead_id && !leads.some((l) => l.id === t.lead_id)) {
      const l = await env.DB.prepare(`SELECT id, name, company_name, email FROM portal_leads WHERE id = ?`).bind(t.lead_id).first();
      if (l) leads.unshift(l);
    }
    return page({
      title: t.title,
      active: "tasks",
      crumbs: [["Admin", "/admin/today"], ["Tasks", "/admin/tasks"], [t.title]],
      body: `${pageHead({ eyebrow: `Task · ${STATUS[t.status]}`, title: esc(t.title), lead: `Added ${esc(relTime(t.created_at))}${t.done_at ? ` · done ${esc(relTime(t.done_at))}` : ""}.` })}
      <div class="split"><form class="f card" method="post" action="/admin/tasks/${esc(t.id)}">
        <div class="fld"><label for="t_title">Task</label><input id="t_title" name="title" type="text" maxlength="200" value="${esc(t.title)}" required></div>
        <div class="frow3"><div class="fld"><label for="t_st">Status</label><select id="t_st" name="status">${STATUSES.map(([k, l]) => `<option value="${k}"${k === t.status ? " selected" : ""}>${l}</option>`).join("")}</select></div>
        <div class="fld"><label for="t_p">Priority</label>${prioritySelect("priority", t.priority).replace("<select", '<select id="t_p"')}</div>
        <div class="fld"><label for="t_d">Due</label><input id="t_d" name="due_date" type="date" value="${esc(t.due_date || "")}"></div></div>
        <div class="frow"><div class="fld"><label for="t_o">Whose</label>${ownerSelect("owner_id", staff, t.owner_id || "").replace("<select", '<select id="t_o"')}</div>
        <div class="fld"><label for="t_l">Linked to</label>${linkSelect("link", companies, leads, t.company_id || t.lead_id || "").replace("<select", '<select id="t_l"')}</div></div>
        <div class="fld"><label for="t_n">Notes</label><textarea id="t_n" name="notes" rows="6" maxlength="4000">${esc(t.notes || "")}</textarea></div>
        <div class="actions"><button class="btn pri">Save</button><a class="btn" href="/admin/tasks">Back to the board</a></div>
      </form>
      <div><div class="card panel"><h3>Linked to</h3>${
        t.company_name ? `<p><a href="/admin/clients/${esc(t.company_id)}">${esc(t.company_name)}</a> <span class="bdg grey">Client</span></p>` : t.lead_label ? `<p><a href="/admin/leads/${esc(t.lead_id)}">${esc(t.lead_label)}</a> <span class="bdg grey">Lead</span></p>` : `<p class="small muted">Nothing yet.</p>`
      }
      <form method="post" action="/admin/tasks/${esc(t.id)}/delete" data-confirm="Delete this task?" style="margin-top:18px"><input type="hidden" name="back" value="/admin/tasks"><button class="linkbtn">Delete task</button></form></div></div></div>`,
    });
  }

  // ----- Leads -----
  if (path === "/admin/leads" && method === "GET") {
    await syncLeads(env);
    const q = clip(url.searchParams.get("q"), 100).toLowerCase();
    const stageF = STAGE[url.searchParams.get("stage")] ? url.searchParams.get("stage") : "";
    const like = `%${q}%`;
    const rows = (
      await env.DB.prepare(
        `SELECT l.*, u.name AS owner_name, u.email AS owner_email,
                (SELECT COUNT(*) FROM portal_tasks t WHERE t.lead_id = l.id AND t.status != 'done') AS open_tasks
           FROM portal_leads l LEFT JOIN portal_users u ON u.id = l.owner_id
          WHERE (? = '' OR lower(COALESCE(l.name,'') || ' ' || COALESCE(l.company_name,'') || ' ' || COALESCE(l.email,'') || ' ' || COALESCE(l.city,'') || ' ' || COALESCE(l.service,'')) LIKE ?)
            AND (l.stage NOT IN ('won','lost') OR l.updated_at >= ? OR ? != '')
          ORDER BY l.last_activity_at DESC`
      )
        .bind(q, like, now() - 60 * 86400, stageF || q)
        .all()
    ).results || [];
    const pipeline = rows.filter((l) => OPEN_STAGES.includes(l.stage));
    const sum = (cur) => pipeline.filter((l) => l.currency === cur && l.value).reduce((a, l) => a + l.value, 0);
    const shown = stageF ? rows.filter((l) => l.stage === stageF) : rows;
    const col = ([k, label]) => {
      const items = shown.filter((l) => l.stage === k);
      if (stageF && k !== stageF) return "";
      return `<section class="col"><h3>${esc(label)} <span class="cnt">${items.length}</span></h3>${items.map(leadCard).join("") || `<div class="empty small">None.</div>`}</section>`;
    };
    const inr = sum("INR"), usd = sum("USD");
    return page({
      title: "Leads",
      active: "leads",
      crumbs: [["Admin", "/admin/today"], ["Leads"]],
      body: `${pageHead({
        eyebrow: "Admin · Leads",
        title: `Every enquiry, <em>until it's a client.</em>`,
        lead: "Website briefs, health checks and call bookings arrive here on their own. Move each one along, and convert it to a client when it's won.",
        right: `<a class="btn pri" href="/admin/leads/new">Add a lead ${ARROW}</a>`,
      })}
      <div class="grid g4" style="margin-bottom:24px">
        <a class="card stat" href="/admin/leads?stage=new"><div class="k">New</div><div class="v">${rows.filter((l) => l.stage === "new").length}</div><div class="s">not contacted yet</div></a>
        <div class="card stat"><div class="k">In the pipeline</div><div class="v">${pipeline.length}</div><div class="s">open leads</div></div>
        <div class="card stat"><div class="k">Pipeline value</div><div class="v">${inr || usd ? esc([inr ? fmtMoney(inr, "INR") : "", usd ? fmtMoney(usd, "USD") : ""].filter(Boolean).join(" + ")) : "—"}</div><div class="s">where a value is set</div></div>
        <div class="card stat"><div class="k">Follow-ups due</div><div class="v">${pipeline.filter((l) => l.next_date && l.next_date <= today).length}</div><div class="s">next step dated today or earlier</div></div>
      </div>
      <form method="get" action="/admin/leads" class="actions filters"><input type="search" name="q" value="${esc(q)}" placeholder="Search name, company, email, city or service" style="max-width:360px">
        <select name="stage" data-autosubmit aria-label="Stage"><option value="">All stages</option>${STAGES.map(([k, l]) => `<option value="${k}"${k === stageF ? " selected" : ""}>${l}</option>`).join("")}</select>
        <button class="btn sm">Search</button>${q || stageF ? `<a class="small" href="/admin/leads">Clear</a>` : ""}</form>
      <div class="board leads${stageF ? " one" : ""}">${STAGES.map(col).join("")}</div>
      <p class="small muted" style="margin-top:14px">Won and lost leads leave the board after 60 days without changes. Search finds them any time.</p>`,
    });
  }

  if (path === "/admin/leads/new") {
    if (method === "POST") {
      const f = await readForm(request);
      const email = normEmail(f.email);
      const name = clip(f.name, 120), company = clip(f.company_name, 200);
      if (!name && !company) return redirect(request, "/admin/leads/new?m=e_lead");
      if (email && !isEmail(email)) return redirect(request, "/admin/leads/new?m=e_email");
      const id = newId("ld");
      const ts = now();
      await env.DB.prepare(
        `INSERT INTO portal_leads (id, name, email, phone, company_name, city, source, service, brief, stage, value, currency, owner_id, next_step, next_date, created_at, updated_at, last_activity_at)
         VALUES (?,?,?,?,?,?,?,?,?, 'new', ?,?,?,?,?,?,?,?)`
      )
        .bind(id, name || null, email || null, clip(f.phone, 40) || null, company || null, clip(f.city, 100) || null, MANUAL_SOURCES.includes(f.source) ? f.source : "manual", clip(f.service, 200) || null, clip(f.brief, 4000) || null, parseAmount(f.value), f.currency === "USD" ? "USD" : "INR", ctx.user.id, clip(f.next_step, 200) || null, dateOrNull(f.next_date), ts, ts, ts)
        .run();
      return redirect(request, `/admin/leads/${id}?m=lead_added`);
    }
    return page({
      title: "Add a lead",
      active: "leads",
      crumbs: [["Admin", "/admin/today"], ["Leads", "/admin/leads"], ["Add a lead"]],
      body: `${pageHead({ eyebrow: "Admin · Leads", title: `Add a <em>lead.</em>`, lead: "For enquiries that didn't come through the website: a referral, a call, a LinkedIn message." })}
      <form class="f card" method="post" action="/admin/leads/new" style="max-width:820px">
        <div class="frow"><div class="fld"><label for="l_n">Person</label><input id="l_n" name="name" type="text" maxlength="120"></div><div class="fld"><label for="l_c">Company</label><input id="l_c" name="company_name" type="text" maxlength="200"></div></div>
        <div class="frow3"><div class="fld"><label for="l_e">Email</label><input id="l_e" name="email" type="email" maxlength="254"></div><div class="fld"><label for="l_p">Phone</label><input id="l_p" name="phone" type="text" maxlength="40"></div><div class="fld"><label for="l_ci">City</label><input id="l_ci" name="city" type="text" maxlength="100"></div></div>
        <div class="frow3"><div class="fld"><label for="l_s">Came from</label><select id="l_s" name="source">${MANUAL_SOURCES.map((k) => `<option value="${k}"${k === "referral" ? " selected" : ""}>${SOURCES[k]}</option>`).join("")}</select></div><div class="fld"><label for="l_sv">What they need</label><input id="l_sv" name="service" type="text" maxlength="200" placeholder="Website, CRM, automation…"></div>
        <div class="fld"><label for="l_v">Rough value</label><div class="qrow"><input id="l_v" name="value" type="text" inputmode="decimal" placeholder="0"><select name="currency" aria-label="Currency"><option>INR</option><option>USD</option></select></div></div></div>
        <div class="fld"><label for="l_b">What they said</label><textarea id="l_b" name="brief" rows="5" maxlength="4000"></textarea></div>
        <div class="frow"><div class="fld"><label for="l_ns">Next step</label><input id="l_ns" name="next_step" type="text" maxlength="200" placeholder="Call back, send proposal…"></div><div class="fld"><label for="l_nd">By</label><input id="l_nd" name="next_date" type="date"></div></div>
        <div class="actions"><button class="btn pri">Add lead ${ARROW}</button><a class="btn" href="/admin/leads">Cancel</a></div>
      </form>`,
    });
  }

  const lm = path.match(/^\/admin\/leads\/(ld_[a-z0-9]+)(\/note|\/stage|\/convert|\/delete)?$/);
  if (lm) {
    const l = await env.DB.prepare(`SELECT l.*, c.name AS client_name FROM portal_leads l LEFT JOIN portal_companies c ON c.id = l.company_id WHERE l.id = ?`).bind(lm[1]).first();
    if (!l) return null;
    const sub = lm[2] || "";
    const base = `/admin/leads/${l.id}`;
    if (method === "POST") {
      const f = await readForm(request);
      if (sub === "/note") {
        const body = clip(f.body, 4000);
        if (!body) return redirect(request, `${base}?m=e_note`);
        const kind = ["note", "call", "email", "meeting", "whatsapp"].includes(f.kind) ? f.kind : "note";
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO portal_lead_notes (id, lead_id, author_id, kind, body, created_at) VALUES (?,?,?,?,?,?)`).bind(newId("ln"), l.id, ctx.user.id, kind, body, now()),
          // Logging a call or email to a brand-new lead means it's been contacted.
          env.DB.prepare(`UPDATE portal_leads SET last_activity_at = ?, updated_at = ?, stage = CASE WHEN stage = 'new' AND ? != 'note' THEN 'contacted' ELSE stage END WHERE id = ?`).bind(now(), now(), kind, l.id),
        ]);
        return redirect(request, `${base}?m=note_added#notes`);
      }
      if (sub === "/stage") {
        const st = STAGE[f.stage] ? f.stage : l.stage;
        if (st !== l.stage) {
          await env.DB.batch([
            env.DB.prepare(`UPDATE portal_leads SET stage = ?, lost_reason = ?, updated_at = ?, last_activity_at = ? WHERE id = ?`).bind(st, st === "lost" ? clip(f.lost_reason, 300) || null : null, now(), now(), l.id),
            env.DB.prepare(`INSERT INTO portal_lead_notes (id, lead_id, author_id, kind, body, created_at) VALUES (?,?,?,?,?,?)`).bind(newId("ln"), l.id, ctx.user.id, "stage", `Moved from ${STAGE[l.stage]} to ${STAGE[st]}${st === "lost" && f.lost_reason ? `: ${clip(f.lost_reason, 300)}` : ""}`, now()),
          ]);
        }
        return redirect(request, safeBack(f.back, `${base}?m=saved`));
      }
      if (sub === "/convert") {
        if (l.company_id) return redirect(request, `/admin/clients/${l.company_id}`);
        const id = newId("co");
        const ts = now();
        const name = l.company_name || l.name || l.email || "New client";
        await env.DB.prepare(`INSERT INTO portal_companies (id, name, city, country, currency, notes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`)
          .bind(id, name, l.city || null, l.currency === "USD" ? "United States" : "India", l.currency === "USD" ? "USD" : "INR", l.brief ? `From lead: ${l.brief}`.slice(0, 2000) : null, ts, ts)
          .run();
        let m = "converted";
        if (l.email && isEmail(l.email)) {
          const r = await addPerson(env, ctx, id, { name: l.name || "", email: l.email, role: "owner" }).catch(() => ({}));
          if (!r.user) m = "converted_noperson";
        }
        await env.DB.batch([
          env.DB.prepare(`UPDATE portal_leads SET company_id = ?, stage = 'won', updated_at = ?, last_activity_at = ? WHERE id = ?`).bind(id, ts, ts, l.id),
          env.DB.prepare(`INSERT INTO portal_lead_notes (id, lead_id, author_id, kind, body, created_at) VALUES (?,?,?,?,?,?)`).bind(newId("ln"), l.id, ctx.user.id, "stage", `Won and converted to the client ${name}`, ts),
          env.DB.prepare(`UPDATE portal_tasks SET company_id = ?, lead_id = NULL, updated_at = ? WHERE lead_id = ?`).bind(id, ts, l.id),
        ]);
        await audit(env, ctx, { companyId: id, action: "company.create", summary: `Created client ${name} from a lead (${l.currency === "USD" ? "USD" : "INR"})`, ip });
        return redirect(request, `/admin/clients/${id}?m=${m}`);
      }
      if (sub === "/delete") {
        await env.DB.batch([
          env.DB.prepare(`DELETE FROM portal_lead_notes WHERE lead_id = ?`).bind(l.id),
          env.DB.prepare(`UPDATE portal_tasks SET lead_id = NULL WHERE lead_id = ?`).bind(l.id),
          env.DB.prepare(`DELETE FROM portal_leads WHERE id = ?`).bind(l.id),
          // Keep portal_lead_sources so a deleted (spam) submission isn't imported again.
        ]);
        await audit(env, ctx, { action: "lead.delete", summary: `Deleted the lead ${leadLabel(l)}`, ip });
        return redirect(request, "/admin/leads?m=lead_deleted");
      }
      // Edit details
      const email = normEmail(f.email);
      if (email && !isEmail(email)) return redirect(request, `${base}?m=e_email`);
      const owner = (await staffUsers(env)).find((u) => u.id === f.owner_id)?.id || null;
      await env.DB.prepare(
        `UPDATE portal_leads SET name = ?, company_name = ?, email = ?, phone = ?, city = ?, service = ?, value = ?, currency = ?, owner_id = ?, next_step = ?, next_date = ?, updated_at = ? WHERE id = ?`
      )
        .bind(clip(f.name, 120) || null, clip(f.company_name, 200) || null, email || null, clip(f.phone, 40) || null, clip(f.city, 100) || null, clip(f.service, 200) || null, parseAmount(f.value), f.currency === "USD" ? "USD" : "INR", owner, clip(f.next_step, 200) || null, dateOrNull(f.next_date), now(), l.id)
        .run();
      return redirect(request, `${base}?m=saved`);
    }
    if (sub) return null;
    const [notes, tasks, staff, companies, sources] = await Promise.all([
      env.DB.prepare(`SELECT n.*, u.name AS author_name, u.email AS author_email FROM portal_lead_notes n LEFT JOIN portal_users u ON u.id = n.author_id WHERE n.lead_id = ? ORDER BY n.created_at DESC`).bind(l.id).all().then((r) => r.results || []),
      env.DB.prepare(`${TASK_SELECT} WHERE t.lead_id = ? OR (t.company_id IS NOT NULL AND t.company_id = ?) ${TASK_ORDER}`).bind(l.id, l.company_id || "").all().then((r) => r.results || []),
      staffUsers(env),
      activeCompanies(env),
      env.DB.prepare(`SELECT source FROM portal_lead_sources WHERE lead_id = ?`).bind(l.id).all().then((r) => r.results || []),
    ]);
    const label = leadLabel(l);
    const contact = [l.email && `<a href="mailto:${esc(l.email)}">${esc(l.email)}</a>`, l.phone && `<a href="tel:${esc(l.phone.replace(/[^\d+]/g, ""))}">${esc(l.phone)}</a>`, l.phone && `<a href="https://wa.me/${esc(waNumber(l.phone))}" rel="noopener">WhatsApp</a>`].filter(Boolean).join(" · ");
    const kindLabel = { note: "Note", call: "Call", email: "Email", meeting: "Meeting", whatsapp: "WhatsApp", stage: "Stage", source: "From the website" };
    return page({
      title: label,
      active: "leads",
      crumbs: [["Admin", "/admin/today"], ["Leads", "/admin/leads"], [label]],
      body: `${pageHead({
        eyebrow: `Lead · ${STAGE[l.stage]} · ${SOURCES[l.source] || l.source}`,
        title: `${esc(l.company_name || l.name || l.email || "Unnamed lead")}${l.company_name && l.name ? ` <em>${esc(l.name)}</em>` : ""}`,
        lead: `${contact || "No contact details yet."}${l.city ? ` · ${esc(l.city)}` : ""}<br><span class="small muted">First seen ${esc(relTime(l.created_at))} · last activity ${esc(relTime(l.last_activity_at))}${sources.length > 1 ? ` · ${sources.length} website submissions` : ""}</span>`,
        right: l.company_id
          ? `<a class="btn pri" href="/admin/clients/${esc(l.company_id)}">Open client ${esc(l.client_name || "")} ${ARROW}</a>`
          : `<form method="post" action="${base}/convert" class="inline" data-confirm="Create a client from this lead? ${l.email ? "They'll be added as its Owner, without an email." : ""}"><button class="btn pri">Convert to client ${ARROW}</button></form>`,
      })}
      <div class="stages" role="group" aria-label="Stage">${STAGES.map(([k, lab]) => `<form method="post" action="${base}/stage" class="inline"><input type="hidden" name="stage" value="${k}"><button class="stg${k === l.stage ? " on" : ""}"${k === l.stage ? ' aria-current="step"' : ""}>${esc(lab)}</button></form>`).join("")}</div>
      ${l.stage === "lost" && l.lost_reason ? `<div class="flash err" style="margin-top:14px">Lost: ${esc(l.lost_reason)}</div>` : ""}
      <div class="split" style="margin-top:22px">
        <div>
          ${l.brief ? `<div class="card sec"><div class="card-h"><h2>What they said</h2></div><p style="white-space:pre-line;margin:0">${esc(l.brief)}</p></div>` : ""}
          <div class="card sec" id="notes"><div class="card-h"><h2>Activity <span class="cnt">${notes.length}</span></h2></div>
            <form class="f" method="post" action="${base}/note"><div class="qrow"><select name="kind" aria-label="Kind">${["note", "call", "email", "meeting", "whatsapp"].map((k) => `<option value="${k}">${kindLabel[k]}</option>`).join("")}</select><div class="fld grow"><label class="sr" for="n_b">Note</label><textarea id="n_b" name="body" rows="2" maxlength="4000" placeholder="What happened, what was agreed" required></textarea></div><button class="btn pri">Log</button></div></form>
            ${notes.length ? `<div class="timeline">${notes.map((x) => `<div class="ev"><div class="ev-h"><span class="bdg ${x.kind === "stage" ? "ink" : x.kind === "source" ? "blue" : "grey"}">${esc(kindLabel[x.kind] || x.kind)}</span> <span class="small muted">${esc(x.author_name || x.author_email || "Website")} · ${esc(relTime(x.created_at))}</span></div><div class="ev-b">${esc(x.body)}</div></div>`).join("")}</div>` : `<div class="empty small">Nothing logged yet. Log your first call or email above.</div>`}
          </div>
          <div class="card sec"><div class="card-h"><h2>Tasks <span class="cnt">${tasks.filter((t) => t.status !== "done").length}</span></h2></div>
            ${quickAdd({ companies, leads: [], staff, back: base, link: l.company_id || l.id, me: ctx.user.id })}
            ${tasks.length ? `<div class="rows" style="margin-top:12px">${tasks.map((t) => taskRow(t, base, { showLink: false })).join("")}</div>` : ""}
          </div>
        </div>
        <div>
          <form class="f card panel" method="post" action="${base}">
            <h3>Details</h3>
            <div class="fld"><label for="d_n">Person</label><input id="d_n" name="name" type="text" maxlength="120" value="${esc(l.name || "")}"></div>
            <div class="fld"><label for="d_c">Company</label><input id="d_c" name="company_name" type="text" maxlength="200" value="${esc(l.company_name || "")}"></div>
            <div class="fld"><label for="d_e">Email</label><input id="d_e" name="email" type="email" maxlength="254" value="${esc(l.email || "")}"></div>
            <div class="frow"><div class="fld"><label for="d_p">Phone</label><input id="d_p" name="phone" type="text" maxlength="40" value="${esc(l.phone || "")}"></div><div class="fld"><label for="d_ci">City</label><input id="d_ci" name="city" type="text" maxlength="100" value="${esc(l.city || "")}"></div></div>
            <div class="fld"><label for="d_s">What they need</label><input id="d_s" name="service" type="text" maxlength="200" value="${esc(l.service || "")}"></div>
            <div class="fld"><label for="d_v">Value</label><div class="qrow"><input id="d_v" name="value" type="text" inputmode="decimal" value="${l.value ? esc((l.value / 100).toFixed(2)) : ""}" placeholder="0"><select name="currency" aria-label="Currency"><option${l.currency !== "USD" ? " selected" : ""}>INR</option><option${l.currency === "USD" ? " selected" : ""}>USD</option></select></div></div>
            <div class="fld"><label for="d_o">Whose lead</label>${ownerSelect("owner_id", staff, l.owner_id || "").replace("<select", '<select id="d_o"')}</div>
            <div class="fld"><label for="d_ns">Next step</label><input id="d_ns" name="next_step" type="text" maxlength="200" value="${esc(l.next_step || "")}"></div>
            <div class="fld"><label for="d_nd">By</label><input id="d_nd" name="next_date" type="date" value="${esc(l.next_date || "")}"></div>
            <button class="btn pri">Save details</button>
          </form>
          ${l.stage !== "lost" ? `<details class="card sec"><summary><b>Mark as lost</b></summary><form class="f" method="post" action="${base}/stage" style="margin-top:12px"><input type="hidden" name="stage" value="lost"><div class="fld"><label for="lr">Why</label><input id="lr" name="lost_reason" type="text" maxlength="300" placeholder="Budget, timing, went elsewhere…"></div><button class="btn sm">Mark lost</button></form></details>` : ""}
          <form method="post" action="${base}/delete" data-confirm="Delete this lead and its notes? Use this for spam; for a real enquiry, mark it lost instead." style="margin-top:14px"><button class="linkbtn">Delete lead (spam)</button></form>
        </div>
      </div>`,
    });
  }

  return null;
}

// ---------- helpers ----------

function clampPri(v) {
  const p = parseInt(v, 10);
  return p >= 1 && p <= 4 ? p : 3;
}
function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function startOfTodayIST() {
  const [y, m, d] = todayIST().split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 1000) - 330 * 60;
}
function greeting() {
  const h = Number(new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: "Asia/Kolkata" }));
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}
function waNumber(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  return d.length === 10 ? `91${d}` : d;
}
async function touchLead(env, leadId) {
  await env.DB.prepare(`UPDATE portal_leads SET last_activity_at = ? WHERE id = ?`).bind(now(), leadId).run();
}

function taskCard(t, back) {
  const next = { todo: ["doing", "Start"], doing: ["done", "Done"], waiting: ["doing", "Resume"], done: ["todo", "Reopen"] }[t.status];
  const link = t.company_name ? `<a class="lnk" href="/admin/clients/${esc(t.company_id)}">${esc(t.company_name)}</a>` : t.lead_label ? `<a class="lnk" href="/admin/leads/${esc(t.lead_id)}">${esc(t.lead_label)}</a>` : "";
  const mv = (st, label) => `<form method="post" action="/admin/tasks/${esc(t.id)}/status" class="inline"><input type="hidden" name="back" value="${esc(back)}"><input type="hidden" name="status" value="${st}"><button class="linkbtn">${label}</button></form>`;
  return `<article class="tcard p${t.priority}">
    <div class="tc-h">${priTag(t.priority)}${dueChip(t.due_date, t.status === "done")}</div>
    <a class="t" href="/admin/tasks/${esc(t.id)}">${esc(t.title)}</a>
    ${link}${t.owner_name || t.owner_email ? `<span class="who">${esc(t.owner_name || t.owner_email.split("@")[0])}</span>` : ""}
    <div class="mv">${mv(next[0], next[1])}${t.status !== "waiting" && t.status !== "done" ? mv("waiting", "Waiting") : ""}</div>
  </article>`;
}

function leadCard(l) {
  return `<article class="tcard lead">
    <div class="tc-h"><span class="src">${esc(SOURCES[l.source] || l.source)}</span>${l.next_date ? dueChip(l.next_date, !OPEN_STAGES.includes(l.stage)) : ""}</div>
    <a class="t" href="/admin/leads/${esc(l.id)}">${esc(l.company_name || l.name || l.email || "Unnamed lead")}</a>
    ${l.company_name && l.name ? `<span class="lnk">${esc(l.name)}</span>` : ""}
    ${l.service ? `<span class="who">${esc(l.service)}</span>` : ""}
    ${l.value ? `<span class="val">${esc(fmtMoney(l.value, l.currency))}</span>` : ""}
    ${l.next_step ? `<span class="who">Next: ${esc(l.next_step)}</span>` : l.stage === "new" ? `<span class="who">Arrived ${esc(relTime(l.created_at))}</span>` : ""}
    ${l.open_tasks ? `<span class="who">${l.open_tasks} open task${l.open_tasks > 1 ? "s" : ""}</span>` : ""}
  </article>`;
}

async function needsAttention(env, today) {
  const q = async (sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
  const [newLeads, followUps, overdueInvoices, requested, minutesDue, declined] = await Promise.all([
    q(`SELECT id, name, company_name, email, source, created_at FROM portal_leads WHERE stage = 'new' ORDER BY created_at DESC LIMIT 6`),
    q(`SELECT id, name, company_name, email, next_step, next_date FROM portal_leads WHERE stage IN ('new','contacted','qualified','proposal') AND next_date IS NOT NULL AND next_date <= ? ORDER BY next_date LIMIT 6`, today),
    q(`SELECT i.id, i.number, i.currency, i.total - i.paid - i.tds AS bal, i.due_date, c.name AS company_name FROM portal_invoices i JOIN portal_companies c ON c.id = i.company_id WHERE i.status = 'issued' AND i.due_date < ? ORDER BY i.due_date LIMIT 6`, today),
    q(`SELECT mt.id, mt.title, c.name AS company_name FROM portal_meetings mt JOIN portal_companies c ON c.id = mt.company_id WHERE c.status = 'active' AND mt.status = 'requested' LIMIT 6`),
    q(`SELECT mt.id, mt.title, c.name AS company_name FROM portal_meetings mt JOIN portal_companies c ON c.id = mt.company_id LEFT JOIN portal_minutes mi ON mi.meeting_id = mt.id
        WHERE c.status = 'active' AND mt.status = 'scheduled' AND mt.starts_at + mt.duration_min * 60 < ? AND (mi.meeting_id IS NULL OR mi.status IN ('draft','correction')) LIMIT 6`, now()),
    q(`SELECT a.id, a.title, c.name AS company_name FROM portal_agreements a JOIN portal_companies c ON c.id = a.company_id WHERE c.status = 'active' AND a.status = 'declined' LIMIT 6`),
  ]);
  const totals = {};
  for (const i of overdueInvoices) totals[i.currency] = (totals[i.currency] || 0) + i.bal;
  const overdueTotal = Object.entries(totals).map(([c, v]) => fmtMoney(v, c)).join(" + ") || "nothing overdue";
  return { newLeads, followUps, overdueInvoices, overdueTotal, requested, minutesDue, declined };
}

function needsPanel(x) {
  const item = (href, title, sub) => `<div class="row"><div class="grow"><a href="${href}"><b>${esc(title)}</b></a><small>${esc(sub)}</small></div></div>`;
  const parts = [
    ...x.followUps.map((l) => item(`/admin/leads/${l.id}`, l.company_name || l.name || l.email, `Follow up: ${l.next_step || "next step"} · ${l.next_date === todayIST() ? "today" : fmtDay(l.next_date)}`)),
    ...x.newLeads.map((l) => item(`/admin/leads/${l.id}`, l.company_name || l.name || l.email, `New lead · ${SOURCES[l.source] || l.source} · ${relTime(l.created_at)}`)),
    ...x.overdueInvoices.map((i) => item(`/admin/billing/invoices/${i.id}`, `${i.number} · ${i.company_name}`, `${fmtMoney(i.bal, i.currency)} overdue since ${fmtDay(i.due_date)}`)),
    ...x.requested.map((m) => item(`/admin/meetings/${m.id}`, m.title, `${m.company_name} asked for a meeting`)),
    ...x.minutesDue.map((m) => item(`/admin/meetings/${m.id}/minutes`, m.title, `${m.company_name} · minutes to write or revise`)),
    ...x.declined.map((a) => item(`/admin/agreements/${a.id}`, a.title, `${a.company_name} asked for changes`)),
  ];
  return `<div class="card sec needs"><div class="card-h"><h3>Needs a decision <span class="cnt">${parts.length}</span></h3></div>${
    parts.length ? `<div class="rows">${parts.join("")}</div>` : `<div class="empty small">Nothing is waiting on you.</div>`
  }</div>`;
}
