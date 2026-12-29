// Reports (Nov 28, 2026): the department dashboard, My record, the end-of-call report,
// and the printable versions of each. Built for a computer first; works on a phone too.
import { S, CALL_TYPES, isOfficer } from "./state.js";
import { esc, dateLabel, dateTime, clock, friendlyError, copyText, debounce, daysUntil, csv, download, slug } from "./util.js";
import { icon, toast, openSheet, field, input, select, textarea } from "./ui.js";
import { bindActions, bottomNav, demoStrip, accessBanner, logo } from "./app.js";
import { CONFIG, IS_NATIVE } from "./config.js";
import { t } from "./i18n.js";

/** Away right now: marked away, and the "away until" date (if any) hasn't passed. */
export function isAway(m) {
  if (m?.availability !== "away") return false;
  return !m.away_until || m.away_until >= new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- numbers
const MIN = 60000;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct90 = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)]; };
const fmtMin = (m) => {
  if (m == null) return "–";
  if (m >= 60) return `${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, "0")}`;
  const r = Math.round(m * 10) / 10;
  return `${r >= 10 || Number.isInteger(r) ? Math.round(r) : r.toFixed(1)} min`;
};
const num = (n) => Number(n || 0).toLocaleString("en-CA", { maximumFractionDigits: 1 });
const pctTxt = (n) => (n == null ? "–" : `${Math.round(n * 100)}%`);
const ms = (iso) => (iso ? new Date(iso).getTime() : null);
const ARRIVE = /: (Responding|Staged|Standby|Rehab|OUT) to (Staged|IN|Standby)$/;

export const PERIODS = [
  ["month", "This month"],
  ["3m", "Last 3 months"],
  ["year", "This year"],
  ["12m", "Last 12 months"],
];
export function periodRange(key) {
  const now = new Date();
  let from;
  if (key === "month") from = new Date(now.getFullYear(), now.getMonth(), 1);
  else if (key === "3m") from = new Date(now.getTime() - 91 * 86400000);
  else if (key === "year") from = new Date(now.getFullYear(), 0, 1);
  else from = new Date(now.getTime() - 365 * 86400000);
  const len = now - from;
  return { from, to: now, prevFrom: new Date(from.getTime() - len), key };
}

/** Times crew went on the board, without the person who started the call (older rows without a starter fall back to skipping the first minute). */
function responders(crew, inc, start) {
  const known = inc.started_by && crew.some((p) => p.user_id === inc.started_by);
  return crew
    .filter((p) => !p.mutual_aid_id && !(known && p.user_id === inc.started_by))
    .map((p) => ms(p.created_at))
    .filter((x) => (known || !inc.started_by ? x >= start : x - start > 60000))
    .sort((a, b) => a - b);
}

/** One row per call: who came, how fast, how long. */
export function callRows(raw) {
  const byInc = new Map(raw.incidents.map((i) => [i.id, { inc: i, crew: [], events: [] }]));
  for (const p of raw.personnel) byInc.get(p.incident_id)?.crew.push(p);
  for (const e of raw.events) byInc.get(e.incident_id)?.events.push(e);
  return [...byInc.values()].map(({ inc, crew, events }) => {
    const start = ms(inc.started_at);
    // The officer who starts the call goes on the board with it, so leave them out of response times.
    const joins = responders(crew, inc, start);
    const firstResp = joins.length ? (joins[0] - start) / MIN : null;
    const scene = events.filter((e) => (e.kind === "status" && ARRIVE.test(e.message)) || (e.kind === "unit" && / to On Scene$/.test(e.message)))
      .map((e) => ms(e.at)).filter((x) => x >= start).sort((a, b) => a - b);
    const firstScene = scene.length ? (scene[0] - start) / MIN : null;
    const length = inc.closed_at ? (ms(inc.closed_at) - start) / MIN : null;
    const members = new Set(crew.filter((p) => p.member_id && !p.mutual_aid_id).map((p) => p.member_id));
    const mutual = crew.filter((p) => p.mutual_aid_id).length;
    const pars = events.filter((e) => e.kind === "par" && /^PAR check called/.test(e.message)).length;
    return { inc, start, type: inc.call_type || guessType(inc.name), crew: crew.length, members, mutual, firstResp, firstScene, length, pars,
      report: inc.report?.status === "complete" ? "complete" : inc.report ? "draft" : "none" };
  }).sort((a, b) => a.start - b.start);
}
function guessType(name = "") {
  const n = name.toLowerCase();
  if (/structure|house|chimney|barn|building/.test(n)) return "Structure";
  if (/mvc|collision|crash|vehicle/.test(n)) return /fire/.test(n) ? "Vehicle fire" : "MVC";
  if (/grass|brush|wildland|forest|field/.test(n)) return "Grass / brush";
  if (/medical|cardiac|vsa|ems|tiered/.test(n)) return "Medical assist";
  if (/alarm|co /.test(n)) return "Alarm";
  if (/rescue|ice|water/.test(n)) return "Rescue";
  if (/hazmat|spill|gas/.test(n)) return "Hazmat";
  return "Other";
}

function inRange(rows, from, to) { return rows.filter((r) => r.start >= from.getTime() && r.start <= to.getTime()); }

/** The department dashboard's numbers. */
export function deptStats(raw, members, training, attendance, range) {
  const all = callRows(raw);
  const cur = inRange(all, range.from, range.to);
  const prev = inRange(all, range.prevFrom, range.from);
  const resp = cur.map((r) => r.firstResp).filter((x) => x != null && x < 60);
  const scene = cur.map((r) => r.firstScene).filter((x) => x != null && x < 120);
  const length = cur.map((r) => r.length).filter((x) => x != null && x < 24 * 60);
  const types = new Map();
  for (const r of cur) types.set(r.type, (types.get(r.type) || 0) + 1);
  const fromISO = range.from.toISOString().slice(0, 10), toISO = range.to.toISOString().slice(0, 10);
  const sessions = training.filter((s) => s.session_date >= fromISO && s.session_date <= toISO);
  const sessionIds = new Set(sessions.map((s) => s.id));
  const hoursBy = new Map(), countBy = new Map();
  for (const a of attendance) {
    if (!sessionIds.has(a.session_id)) continue;
    const s = sessions.find((x) => x.id === a.session_id);
    hoursBy.set(a.member_id, (hoursBy.get(a.member_id) || 0) + Number(s?.hours || 0));
    countBy.set(a.member_id, (countBy.get(a.member_id) || 0) + 1);
  }
  const people = members.filter((m) => m.active !== false).map((m) => {
    const calls = cur.filter((r) => r.members.has(m.id)).length;
    return { m, calls, share: cur.length ? calls / cur.length : null, sessions: countBy.get(m.id) || 0, hours: hoursBy.get(m.id) || 0,
      trainShare: sessions.length ? (countBy.get(m.id) || 0) / sessions.length : null };
  }).sort((a, b) => b.calls - a.calls || b.hours - a.hours || a.m.name.localeCompare(b.m.name));
  const memberHours = [...hoursBy.values()].reduce((x, y) => x + y, 0);
  return {
    all, cur, prev, resp, scene, length,
    types: [...types.entries()].sort((a, b) => b[1] - a[1]),
    sessions, memberHours, deliveredHours: sessions.reduce((x, s) => x + Number(s.hours || 0), 0),
    avgHours: people.length ? memberHours / people.length : 0,
    people,
    avgTurnout: cur.length ? cur.reduce((x, r) => x + r.members.size, 0) / cur.length : 0,
    needReport: all.filter((r) => r.inc.status === "closed" && r.report !== "complete").slice(-50).reverse(),
  };
}

/** Certifications with an expiry date coming up (or past), soonest first. */
export function expiringCerts(members, days = 90) {
  const out = [];
  for (const m of members) for (const c of m.certifications || []) {
    if (!c.expiry) continue;
    const left = daysUntil(c.expiry + "T12:00:00");
    if (left <= days) out.push({ m, c, left });
  }
  return out.sort((a, b) => a.left - b.left);
}
const certState = (left) => (left < 0 ? ["bad", t("Expired")] : left <= 60 ? ["warn", t("Renew soon")] : ["good", t("Current")]);

// ---------------------------------------------------------------- small pieces
function tile(label, value, sub = "", tone = "") {
  return `<div class="kpi ${tone}"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${value}</div>${sub ? `<div class="kpi-sub">${sub}</div>` : ""}</div>`;
}
function delta(cur, prev) {
  if (!prev) return "";
  const d = cur - prev;
  if (!d) return `<span class="faint">${esc(t("Same as the period before"))}</span>`;
  return `<span class="${d > 0 ? "up" : "down"}">${d > 0 ? "▲" : "▼"} ${Math.abs(d)}</span> <span class="faint">${esc(t("vs the period before"))}</span>`;
}

/** Calls by month, last 12 months, as bars. Months inside the chosen period are full strength. */
function monthChart(all, range) {
  const now = new Date();
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    const n = all.filter((r) => r.start >= d.getTime() && r.start < end.getTime()).length;
    months.push({ d, n, on: end > range.from });
  }
  const max = Math.max(4, ...months.map((x) => x.n));
  const step = Math.ceil(max / 4);
  const top = step * 4;
  const W = 640, H = 220, L = 30, B = 26, T = 10;
  const bw = (W - L) / 12;
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const grid = [0, 1, 2, 3, 4].map((k) => `<line x1="${L}" x2="${W}" y1="${y(k * step)}" y2="${y(k * step)}" class="grid"/><text x="${L - 8}" y="${y(k * step) + 4}" class="tick" text-anchor="end">${k * step}</text>`).join("");
  const bars = months.map((m, i) => {
    const x = L + i * bw + bw * 0.18, w = bw * 0.64, h = (H - T - B) - (y(m.n) - T);
    const label = m.d.toLocaleDateString(undefined, { month: "short" });
    return `<g class="bar ${m.on ? "on" : ""}" tabindex="0"><title>${esc(m.d.toLocaleDateString(undefined, { month: "long", year: "numeric" }))}: ${m.n} ${esc(t(m.n === 1 ? "call" : "calls"))}</title>
      <rect x="${x}" y="${T}" width="${w}" height="${H - T - B}" class="hit"/>
      ${m.n ? `<path d="M${x},${y(0)} V${y(m.n) + 4} Q${x},${y(m.n)} ${x + 4},${y(m.n)} H${x + w - 4} Q${x + w},${y(m.n)} ${x + w},${y(m.n) + 4} V${y(0)} Z" class="fill" style="--h:${h}px"/>` : ""}
      ${m.n ? `<text x="${x + w / 2}" y="${y(m.n) - 6}" class="val" text-anchor="middle">${m.n}</text>` : ""}
      <text x="${x + w / 2}" y="${H - 8}" class="tick" text-anchor="middle">${esc(label)}</text></g>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t("Calls by month, last 12 months"))}">${grid}${bars}</svg>`;
}

/** Calls by type as labelled horizontal bars. */
function typeBars(types, total) {
  if (!types.length) return `<p class="muted">${esc(t("No calls in this period."))}</p>`;
  const max = types[0][1];
  return `<div class="hbars">${types.map(([k, n]) => `<div class="hbar" title="${esc(t(k))}: ${n}">
    <span class="hbar-label">${esc(t(k))}</span>
    <span class="hbar-track"><i style="width:${Math.max(3, (n / max) * 100)}%"></i></span>
    <span class="hbar-val">${n}<small>${Math.round((n / total) * 100)}%</small></span></div>`).join("")}</div>`;
}

/** Opens a clean, printable page. On a computer: print or save as PDF. In the iPhone app: shown in a sheet. */
export function printDoc(title, body) {
  const css = `
    @page { size: letter; margin: 0.55in; }
    * { box-sizing: border-box; }
    body { font: 14px/1.45 "Helvetica Neue", Arial, sans-serif; color: #15171a; margin: 0; }
    header { display: flex; align-items: center; justify-content: space-between; border-bottom: 4px solid #c8102e; padding-bottom: 12px; margin-bottom: 18px; }
    header img { height: 46px; }
    h1 { font: 800 26px/1.1 "Arial Narrow", Arial, sans-serif; text-transform: uppercase; letter-spacing: .5px; margin: 0 0 4px; }
    h2 { font: 800 15px/1.2 "Arial Narrow", Arial, sans-serif; text-transform: uppercase; letter-spacing: .8px; color: #8a1020; margin: 22px 0 8px; border-bottom: 1px solid #ddd; padding-bottom: 4px; }
    .sub { color: #555; font-size: 13px; }
    .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
    .kpi { border: 1px solid #ddd; border-radius: 6px; padding: 10px 12px; }
    .kpi .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: .6px; color: #666; }
    .kpi .kpi-value { font: 800 26px/1.1 "Arial Narrow", Arial, sans-serif; margin-top: 4px; }
    .kpi .kpi-sub { font-size: 12px; color: #555; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: .5px; color: #666; }
    td.n, th.n { text-align: right; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
    dl { display: grid; grid-template-columns: 190px 1fr; gap: 5px 14px; margin: 0; }
    dt { color: #666; } dd { margin: 0; font-weight: 600; }
    .pill { display: inline-block; font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 10px; border: 1px solid #ccc; }
    .pill.bad { color: #a00; border-color: #e6a3a3; } .pill.warn { color: #8a5a00; border-color: #e8cf8e; }
    .chart .grid { stroke: #e4e4e4; } .chart .tick { font-size: 11px; fill: #777; } .chart .val { font-size: 11px; fill: #333; font-weight: 700; }
    .chart .fill { fill: #c8102e; } .chart .bar:not(.on) .fill { fill: #e9a3ad; } .chart .hit { fill: transparent; }
    .hbars { display: grid; gap: 6px; } .hbar { display: grid; grid-template-columns: 140px 1fr 70px; align-items: center; gap: 10px; font-size: 13px; }
    .hbar-track { height: 10px; background: #f0f0f0; border-radius: 5px; overflow: hidden; } .hbar-track i { display: block; height: 100%; background: #c8102e; border-radius: 5px; }
    .hbar-val { text-align: right; font-weight: 700; } .hbar-val small { color: #777; font-weight: 400; margin-left: 6px; }
    .narr { white-space: pre-wrap; border: 1px solid #e5e5e5; border-radius: 6px; padding: 10px 12px; }
    footer { margin-top: 26px; padding-top: 10px; border-top: 1px solid #ddd; color: #777; font-size: 11px; display: flex; justify-content: space-between; }
    .noprint { margin: 0 0 16px; } .noprint button { font: 700 14px Arial; padding: 10px 16px; border-radius: 6px; border: 0; background: #c8102e; color: #fff; cursor: pointer; }
    @media print { .noprint { display: none; } }`;
  const base = location.origin + location.pathname.replace(/[^/]*$/, "");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css}</style></head><body>
    <div class="noprint"><button onclick="print()">Print or save as PDF</button></div>
    <header><div><h1>${esc(title)}</h1><div class="sub">${esc(S.dept.name)}</div></div><img src="${base}img/logo.png" alt="Fire Ground Board"></header>
    ${body}
    <footer><span>${esc(t("Made with Fire Ground Board"))} · fire.mkegroup.ca</span><span>${esc(t("Printed {d}", { d: dateTime(new Date().toISOString()) }))}</span></footer>
    </body></html>`;
  if (IS_NATIVE) {
    openSheet({ title, body: `<p class="hint" style="margin:0 0 10px">${esc(t("To print or save this as a PDF, open Fire Ground Board on a computer."))}</p><iframe class="doc-frame" title="${esc(title)}"></iframe>`,
      onOpen: (el) => { const f = el.querySelector("iframe"); f.srcdoc = html; } });
    return;
  }
  const w = window.open("", "_blank");
  if (!w) return toast(t("Allow pop-ups to open the printable page."), true);
  w.document.write(html);
  w.document.close();
}

// ---------------------------------------------------------------- dashboard (#/reports)
// ---------------------------------------------------------------- Pay sheet
// Hours per member for calls and training in a date range, for whoever pays the crew.
// A call counts from when the member went on the board to when the call closed, with a minimum and a cap.
const iso = (d) => d.toISOString().slice(0, 10);
export function payRows({ raw, members, training, attendance }, fromDay, toDay, o) {
  const from = new Date(fromDay + "T00:00:00").getTime(), to = new Date(toDay + "T23:59:59").getTime();
  const incs = Object.fromEntries(raw.incidents.map((i) => [i.id, i]));
  const sess = Object.fromEntries(training.map((x) => [x.id, x]));
  const roundQ = (h) => Math.round(h * 4) / 4;
  const people = new Map(members.map((m) => [m.id, { m, calls: 0, callHours: 0, trSessions: 0, trHours: 0, lines: [] }]));
  const seen = new Set();
  for (const p of raw.personnel) {
    const inc = incs[p.incident_id];
    const row = people.get(p.member_id);
    if (!inc || !row || !inc.closed_at || p.mutual_aid_id) continue;
    const start = new Date(inc.started_at).getTime();
    if (start < from || start > to || seen.has(p.incident_id + p.member_id)) continue;
    seen.add(p.incident_id + p.member_id);
    const on = Math.max(start, new Date(p.created_at).getTime());
    let h = (new Date(inc.closed_at).getTime() - on) / 3600000;
    h = roundQ(Math.min(o.capHours, Math.max(o.minHours, h)));
    row.calls++; row.callHours += h;
    row.lines.push(["Call", iso(new Date(inc.started_at)), inc.name + (inc.address ? `, ${inc.address}` : ""), h]);
  }
  for (const a of attendance) {
    const t_ = sess[a.session_id];
    const row = people.get(a.member_id);
    if (!t_ || !row) continue;
    const day = new Date(t_.session_date + "T12:00:00").getTime();
    if (day < from || day > to) continue;
    const h = Number(t_.hours) || 0;
    row.trSessions++; row.trHours += h;
    row.lines.push(["Training", t_.session_date, t_.title, h]);
  }
  return [...people.values()].filter((r) => r.calls || r.trSessions).map((r) => ({
    ...r,
    pay: r.calls * o.perCall + r.callHours * o.perCallHour + r.trHours * o.perTrainingHour,
  })).sort((a, b) => a.m.name.localeCompare(b.m.name));
}

// ---------------------------------------------------------------- OFM export
// One row per closed call in the period, in the order the Fire Marshal's incident report asks for things,
// so whoever enters them in OFM's system can work down the sheet. Times are local, 24-hour.
function ofmExport(cache, range, label) {
  const hm = (x) => (x ? new Date(x).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false }) : "");
  const at = (start, mins) => (mins === null || mins === undefined ? "" : hm(start + mins * MIN));
  const rows = callRows(cache.raw).filter((r) => r.inc.closed_at && r.start >= range.from.getTime() && r.start <= range.to.getTime());
  if (!rows.length) return toast(t("No closed calls in this period."), true);
  const head = ["Incident", "Date", "Alarm / page time", "First member responding", "First crew on scene", "Under control", "Cleared / back in service",
    "Address", "Response type", "Property use", "Area of origin", "Ignition source", "Possible cause", "Estimated dollar loss", "Smoke alarm", "Sprinklers",
    "Civilian injuries", "Civilian fatalities", "Firefighter injuries", "Persons rescued", "Firefighters responding", "Mutual aid firefighters",
    "Actions taken", "Officer in charge", "Report", "Narrative"];
  const out = [[`${S.dept.name}: ${t("incident reports")}, ${t(label)}`], [], head.map((h) => t(h))];
  for (const r of rows) {
    const rp = r.inc.report || {};
    out.push([r.inc.name, iso(new Date(r.inc.started_at)), hm(r.inc.started_at), at(r.start, r.firstResp), at(r.start, r.firstScene),
      rp.under_control ? hm(rp.under_control) : "", hm(r.inc.closed_at), r.inc.address || "", rp.response_type || "", rp.property_use || "",
      rp.area_origin || "", rp.ignition || "", rp.cause || "", rp.loss || "", rp.smoke_alarm || "", rp.sprinkler || "",
      rp.civ_inj || 0, rp.civ_dead || 0, rp.ff_inj || 0, rp.rescued || 0, r.members.size, r.mutual,
      (rp.actions || []).join("; "), rp.oic || "", r.report === "complete" ? t("Complete") : r.report === "draft" ? t("Draft") : t("Not started"), rp.narrative || ""]);
  }
  download(`${slug(S.dept.name)}-incidents-${iso(range.from)}-to-${iso(range.to)}.csv`, csv(out), "text/csv");
  const missing = rows.filter((r) => r.report !== "complete").length;
  toast(missing ? t("Downloaded. {n} of these calls don't have a finished report yet.", { n: missing }) : t("Downloaded. Every call has a finished report."));
}

function paySheet(cache, range) {
  const saved = S.dept.settings?.pay || {};
  const money2 = (n) => (Math.round(n * 100) / 100).toFixed(2);
  openSheet({
    title: t("Pay sheet"),
    body: `<p class="muted small" style="margin-bottom:12px">${esc(t("Calls and training hours for each member, ready for whoever does payroll. Rates are optional. Leave them blank for hours only."))}</p>
      <div class="grid2">${field(t("From"), input("from", iso(range.from), 'type="date"'))}${field(t("To"), input("to", iso(new Date(Math.min(range.to.getTime(), Date.now()))), 'type="date"'))}</div>
      <div class="grid2">${field(t("Pay per call ($)"), input("perCall", saved.perCall ?? "", 'type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00"'))}${field(t("Per call hour ($)"), input("perCallHour", saved.perCallHour ?? "", 'type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00"'))}</div>
      <div class="grid2">${field(t("Per training hour ($)"), input("perTrainingHour", saved.perTrainingHour ?? "", 'type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00"'))}${field(t("Minimum hours a call"), input("minHours", saved.minHours ?? 1, 'type="number" inputmode="decimal" min="0" max="12" step="0.25"'))}</div>
      <p class="hint">${esc(t("A call counts from when the member went on the board until the call closed, rounded to the quarter hour, at most 12 hours. Mutual aid isn't included."))}</p>
      <label class="check" style="margin-top:10px"><input type="checkbox" name="detail"> ${esc(t("Include every call and training night, not just totals"))}</label>`,
    submitLabel: t("Download spreadsheet"),
    errorText: friendlyError,
    onSubmit: async (form) => {
      const v = (n) => Math.max(0, Number(form.querySelector(`[name="${n}"]`).value || 0));
      const o = { perCall: v("perCall"), perCallHour: v("perCallHour"), perTrainingHour: v("perTrainingHour"), minHours: v("minHours"), capHours: 12 };
      const fromDay = form.querySelector('[name="from"]').value, toDay = form.querySelector('[name="to"]').value;
      if (!fromDay || !toDay || fromDay > toDay) throw new Error(t("Pick a start date before the end date."));
      const rows = payRows(cache, fromDay, toDay, o);
      if (!rows.length) throw new Error(t("Nobody has calls or training in those dates."));
      const paid = o.perCall || o.perCallHour || o.perTrainingHour;
      const head = [t("Member"), t("Rank"), t("Calls"), t("Call hours"), t("Training sessions"), t("Training hours"), t("Total hours")];
      const out = [[`${S.dept.name}: ${t("pay sheet")} ${fromDay} ${t("to")} ${toDay}`], [], paid ? [...head, t("Pay ($)")] : head];
      for (const r of rows) {
        const base = [r.m.name, r.m.rank || "", r.calls, r.callHours, r.trSessions, r.trHours, r.callHours + r.trHours];
        out.push(paid ? [...base, money2(r.pay)] : base);
      }
      const tot = rows.reduce((a, r) => [a[0] + r.calls, a[1] + r.callHours, a[2] + r.trSessions, a[3] + r.trHours, a[4] + r.pay], [0, 0, 0, 0, 0]);
      out.push([]);
      const totals = [t("Total"), "", tot[0], tot[1], tot[2], tot[3], tot[1] + tot[3]];
      out.push(paid ? [...totals, money2(tot[4])] : totals);
      if (form.querySelector('[name="detail"]').checked) {
        out.push([], [], [t("Member"), t("Date"), t("Type"), t("Call or training"), t("Hours")]);
        for (const r of rows) {
          for (const [kind, day, what, h] of r.lines.sort((a, b) => a[1].localeCompare(b[1]))) out.push([r.m.name, day, t(kind), what, h]);
        }
      }
      download(`${slug(S.dept.name)}-pay-${fromDay}-to-${toDay}.csv`, csv(out), "text/csv");
      // Keep the rates for next time. Only the owner can save department settings, so this may quietly not stick.
      const pay = { perCall: o.perCall || null, perCallHour: o.perCallHour || null, perTrainingHour: o.perTrainingHour || null, minHours: o.minHours };
      if (!S.api.isDemo && JSON.stringify(pay) !== JSON.stringify(saved)) {
        const settings = { ...(S.dept.settings || {}), pay };
        S.api.updateDepartment(S.dept.id, { settings }).then(() => { S.dept.settings = settings; }).catch(() => {});
      }
      toast(t("Pay sheet downloaded. Opens in Excel or Google Sheets."));
    },
  });
}

export function reportsView(root) {
  let alive = true;
  let period = (() => { try { return sessionStorage.getItem("fgb_period") || "year"; } catch { return "year"; } })();
  let cache = null; // { raw, members, training, attendance }

  const load = async () => {
    const since = new Date(Date.now() - 2 * 366 * 86400000).toISOString();
    const [raw, members, training, attendance] = await Promise.all([
      S.api.activity(S.dept.id, since), S.api.listMembers(S.dept.id), S.api.listTraining(S.dept.id), S.api.listAttendance(S.dept.id),
    ]);
    cache = { raw, members, training, attendance };
  };

  const paint = () => {
    if (!alive || !cache) return;
    const range = periodRange(period);
    const st = deptStats(cache.raw, cache.members, cache.training, cache.attendance, range);
    const target = Number(S.dept.settings?.training_target_hours || 0);
    const yearFrac = Math.min(1, (Date.now() - new Date(new Date().getFullYear(), 0, 1)) / (365 * 86400000));
    const certs = expiringCerts(cache.members, 90);
    const officer = isOfficer();
    const respMed = median(st.resp), sceneMed = median(st.scene);
    const away = cache.members.filter(isAway);

    root.innerHTML = `
    ${demoStrip()}
    <div class="screen with-nav">
      <header class="topbar"><div class="wrap topbar-in"><h1>${esc(t("Reports"))}</h1>
        <div class="topbar-acts">${isOfficer() ? `<button class="btn sm" data-act="ofm">${icon("download", "sm")} <span class="show-wide">${esc(t(/^(ON|Ontario)$/i.test(S.dept.settings?.profile?.province || "") ? "OFM export" : "Incident export"))}</span></button>` : ""}<button class="btn sm" data-act="print-dash">${icon("print", "sm")} ${esc(t("Council report"))}</button></div></div></header>
      <div class="wrap reports" style="padding-top:16px;padding-bottom:40px">
        ${accessBanner()}
        <div class="period" role="radiogroup" aria-label="${esc(t("Period"))}">${PERIODS.map(([k, l]) => `<button data-act="period" data-k="${k}" role="radio" aria-checked="${period === k}" class="${period === k ? "on" : ""}">${esc(t(l))}</button>`).join("")}</div>

        <div class="kpis">
          ${tile(t("Calls"), num(st.cur.length), delta(st.cur.length, st.prev.length))}
          ${tile(t("Crew responding"), fmtMin(respMed), esc(t("Median, page to first member responding")))}
          ${tile(t("First on scene"), fmtMin(sceneMed), esc(t("Median, page to first crew on scene")))}
          ${tile(t("Training hours"), num(st.memberHours), esc(t("{a} sessions, {b} hours each member on average", { a: st.sessions.length, b: num(st.avgHours) })))}
        </div>

        <div class="rgrid">
          <section class="panel rpanel span2">
            <div class="rhead"><div class="h3">${esc(t("Calls by month"))}</div><span class="faint small">${esc(t("Last 12 months. The chosen period is shown in full colour."))}</span></div>
            ${monthChart(st.all, range)}
          </section>
          <section class="panel rpanel">
            <div class="rhead"><div class="h3">${esc(t("Calls by type"))}</div><span class="faint small">${num(st.cur.length)} ${esc(t("calls"))}</span></div>
            ${typeBars(st.types, st.cur.length)}
          </section>
          <section class="panel rpanel">
            <div class="rhead"><div class="h3">${esc(t("Response times"))}</div><span class="faint small">${esc(t("Median and slowest 10%"))}</span></div>
            <table class="rtable">
              <thead><tr><th></th><th class="n">${esc(t("Median"))}</th><th class="n">${esc(t("90th percentile"))}</th><th class="n">${esc(t("Calls"))}</th></tr></thead>
              <tbody>
                <tr><td>${esc(t("Page to first member responding"))}</td><td class="n">${fmtMin(respMed)}</td><td class="n">${fmtMin(pct90(st.resp))}</td><td class="n">${st.resp.length}</td></tr>
                <tr><td>${esc(t("Page to first crew on scene"))}</td><td class="n">${fmtMin(sceneMed)}</td><td class="n">${fmtMin(pct90(st.scene))}</td><td class="n">${st.scene.length}</td></tr>
                <tr><td>${esc(t("Page to back in service"))}</td><td class="n">${fmtMin(median(st.length))}</td><td class="n">${fmtMin(pct90(st.length))}</td><td class="n">${st.length.length}</td></tr>
              </tbody>
            </table>
            <p class="hint">${esc(t("Average turnout: {n} members per call.", { n: num(st.avgTurnout) }))} ${esc(t("Times come from the board, so they're only as good as the taps on scene."))}</p>
          </section>

          <section class="panel rpanel span2">
            <div class="rhead"><div class="h3">${esc(t("Member attendance"))}</div>${officer ? `<button class="btn sm" data-act="pay">${icon("download", "sm")} ${esc(t("Pay sheet"))}</button>` : `<span class="faint small">${esc(t("Calls and training in this period"))}</span>`}</div>
            <div class="rtable-wrap"><table class="rtable people">
              <thead><tr><th>${esc(t("Member"))}</th><th class="n">${esc(t("Calls"))}</th><th class="meter-col">${esc(t("Share of calls"))}</th><th class="n">${esc(t("Training"))}</th><th class="n">${esc(t("Hours"))}</th>${target ? `<th class="meter-col">${esc(t("Toward {h} h target", { h: target }))}</th>` : ""}</tr></thead>
              <tbody>${st.people.map((p) => {
                const tgt = target ? Math.min(1, p.hours / (target * (period === "year" ? yearFrac : 1))) : 0;
                return `<tr>
                <td><b>${esc(p.m.name)}</b><div class="faint small">${esc([p.m.rank, p.m.crew].filter(Boolean).join(", "))}${isAway(p.m) ? ` · <span class="away">${esc(p.m.away_until ? t("Away until {d}", { d: dateLabel(p.m.away_until + "T12:00:00") }) : t("Away"))}</span>` : ""}</div></td>
                <td class="n">${p.calls}</td>
                <td class="meter-col"><span class="meter"><i style="width:${Math.round((p.share || 0) * 100)}%"></i></span><span class="meter-val">${pctTxt(p.share)}</span></td>
                <td class="n">${p.sessions}</td>
                <td class="n">${num(p.hours)}</td>
                ${target ? `<td class="meter-col"><span class="meter gold"><i style="width:${Math.round(tgt * 100)}%"></i></span><span class="meter-val">${Math.round(tgt * 100)}%</span></td>` : ""}
              </tr>`; }).join("")}</tbody>
            </table></div>
          </section>

          <section class="panel rpanel">
            <div class="rhead"><div class="h3">${esc(t("Training"))}</div>${officer ? `<button class="btn sm quiet" data-act="target">${esc(target ? t("Change target") : t("Set a yearly target"))}</button>` : ""}</div>
            <div class="mini-kpis">
              <div><b>${st.sessions.length}</b><span>${esc(t("sessions"))}</span></div>
              <div><b>${num(st.deliveredHours)}</b><span>${esc(t("hours run"))}</span></div>
              <div><b>${num(st.memberHours)}</b><span>${esc(t("member-hours"))}</span></div>
            </div>
            ${target ? `<p class="small" style="margin-top:12px">${esc(t("Target: {h} hours a year for each member. {n} of {m} members are on pace.", { h: target, n: st.people.filter((p) => p.hours >= target * (period === "year" ? yearFrac : 1)).length, m: st.people.length }))}</p>` : `<p class="hint">${esc(t("Set a yearly training target and the attendance table shows who's on pace."))}</p>`}
            <a class="btn sm block" href="#/records/training" style="margin-top:12px">${esc(t("Open training records"))}</a>
          </section>

          <section class="panel rpanel">
            <div class="rhead"><div class="h3">${esc(t("Certifications to renew"))}</div><span class="faint small">${esc(t("Next 90 days"))}</span></div>
            ${certs.length ? `<div class="cert-list">${certs.slice(0, 8).map(({ m, c, left }) => { const [tone, word] = certState(left); return `<div class="cert-row">
              <div class="grow"><b>${esc(m.name)}</b><div class="faint small">${esc(c.name)}</div></div>
              <div class="cert-when"><span class="pill ${tone}">${esc(word)}</span><span class="faint small">${esc(left < 0 ? t("{n} days ago", { n: -left }) : t("in {n} days", { n: left }))}</span></div></div>`; }).join("")}</div>
              ${certs.length > 8 ? `<p class="hint">${esc(t("And {n} more.", { n: certs.length - 8 }))}</p>` : ""}` : `<p class="muted">${esc(t("Nothing expires in the next 90 days."))}</p>`}
          </section>

          <section class="panel rpanel span2">
            <div class="rhead"><div class="h3">${esc(t("End-of-call reports"))}</div><span class="faint small">${esc(t("Closed calls without a finished report"))}</span></div>
            ${st.needReport.length ? `<div class="list flat">${st.needReport.slice(0, 8).map((r) => `<a class="row" href="#/incident/${r.inc.id}/report">
              <div class="grow"><div class="title">${esc(r.inc.name)}</div><div class="meta">${esc(dateTime(r.inc.started_at))}${r.inc.address ? `, ${esc(r.inc.address)}` : ""}</div></div>
              <span class="pill ${r.report === "draft" ? "warn" : ""}">${esc(r.report === "draft" ? t("Draft") : t("Not started"))}</span><span class="chev">${icon("chev", "sm")}</span></a>`).join("")}</div>
              ${st.needReport.length > 8 ? `<p class="hint">${esc(t("And {n} more.", { n: st.needReport.length - 8 }))}</p>` : ""}` : `<p class="muted">${esc(t("Every closed call has a finished report."))}</p>`}
          </section>
          ${away.length ? `<section class="panel rpanel span2">
            <div class="rhead"><div class="h3">${esc(t("Away right now"))}</div></div>
            <p class="small">${away.map((m) => `<b>${esc(m.name)}</b>${m.away_until ? ` ${esc(t("until {d}", { d: dateLabel(m.away_until + "T12:00:00") }))}` : ""}${m.away_note ? ` <span class="faint">(${esc(m.away_note)})</span>` : ""}`).join(" · ")}</p>
          </section>` : ""}
        </div>
        <p class="faint small" style="margin-top:18px">${esc(t("Calls, times and attendance come from the board. Training comes from Records. Updated {d}", { d: dateTime(new Date().toISOString()) }))}</p>
      </div>
    </div>
    ${bottomNav("reports")}`;
  };

  const printDash = () => {
    const range = periodRange(period);
    const st = deptStats(cache.raw, cache.members, cache.training, cache.attendance, range);
    const label = PERIODS.find((p) => p[0] === period)?.[1] || "";
    const certs = expiringCerts(cache.members, 90);
    printDoc(t("Department report"), `
      <p class="sub">${esc(t(label))}: ${esc(dateLabel(range.from.toISOString()))} to ${esc(dateLabel(range.to.toISOString()))}</p>
      <div class="kpis">
        ${tile(t("Calls"), num(st.cur.length), st.prev.length ? esc(t("{n} the period before", { n: st.prev.length })) : "")}
        ${tile(t("Crew responding"), fmtMin(median(st.resp)), esc(t("Median")))}
        ${tile(t("First on scene"), fmtMin(median(st.scene)), esc(t("Median")))}
        ${tile(t("Training hours"), num(st.memberHours), esc(t("{a} sessions", { a: st.sessions.length })))}
      </div>
      <h2>${esc(t("Calls by month"))}</h2>${monthChart(st.all, range)}
      <div class="grid2">
        <div><h2>${esc(t("Calls by type"))}</h2>${typeBars(st.types, st.cur.length)}</div>
        <div><h2>${esc(t("Response times"))}</h2><table><thead><tr><th></th><th class="n">${esc(t("Median"))}</th><th class="n">${esc(t("90th percentile"))}</th></tr></thead><tbody>
          <tr><td>${esc(t("Page to first member responding"))}</td><td class="n">${fmtMin(median(st.resp))}</td><td class="n">${fmtMin(pct90(st.resp))}</td></tr>
          <tr><td>${esc(t("Page to first crew on scene"))}</td><td class="n">${fmtMin(median(st.scene))}</td><td class="n">${fmtMin(pct90(st.scene))}</td></tr>
          <tr><td>${esc(t("Page to back in service"))}</td><td class="n">${fmtMin(median(st.length))}</td><td class="n">${fmtMin(pct90(st.length))}</td></tr>
        </tbody></table><p class="sub">${esc(t("Average turnout: {n} members per call.", { n: num(st.avgTurnout) }))}</p></div>
      </div>
      <h2>${esc(t("Member attendance"))}</h2>
      <table><thead><tr><th>${esc(t("Member"))}</th><th>${esc(t("Rank"))}</th><th class="n">${esc(t("Calls"))}</th><th class="n">${esc(t("Share of calls"))}</th><th class="n">${esc(t("Training sessions"))}</th><th class="n">${esc(t("Training hours"))}</th></tr></thead>
      <tbody>${st.people.map((p) => `<tr><td>${esc(p.m.name)}</td><td>${esc(p.m.rank || "")}</td><td class="n">${p.calls}</td><td class="n">${pctTxt(p.share)}</td><td class="n">${p.sessions}</td><td class="n">${num(p.hours)}</td></tr>`).join("")}</tbody></table>
      ${certs.length ? `<h2>${esc(t("Certifications to renew"))}</h2><table><tbody>${certs.map(({ m, c, left }) => { const [tone, word] = certState(left); return `<tr><td>${esc(m.name)}</td><td>${esc(c.name)}</td><td>${esc(dateLabel(c.expiry + "T12:00:00"))}</td><td><span class="pill ${tone}">${esc(word)}</span></td></tr>`; }).join("")}</tbody></table>` : ""}`);
  };

  const off = bindActions(root, {
    period: (b) => { period = b.dataset.k; try { sessionStorage.setItem("fgb_period", period); } catch { /* private */ } paint(); },
    "print-dash": () => (cache ? printDash() : null),
    pay: () => (cache ? paySheet(cache, periodRange(period)) : null),
    ofm: () => (cache ? ofmExport(cache, periodRange(period), PERIODS.find((p) => p[0] === period)?.[1] || "") : null),
    target: () => {
      const cur = Number(S.dept.settings?.training_target_hours || 0);
      openSheet({
        title: t("Yearly training target"),
        body: `<p class="muted small" style="margin-bottom:12px">${esc(t("Hours each member should train in a year. Many volunteer departments aim for 40 to 60."))}</p>
          ${field(t("Hours a year"), input("hours", cur ? String(cur) : "", 'type="number" inputmode="numeric" min="0" max="500" placeholder="e.g. 48"'))}`,
        submitLabel: t("Save target"),
        errorText: friendlyError,
        onSubmit: async (form) => {
          const h = Math.max(0, Math.min(500, Math.round(Number(form.querySelector('[name="hours"]').value || 0))));
          const settings = { ...(S.dept.settings || {}), training_target_hours: h || null };
          await S.api.updateDepartment(S.dept.id, { settings });
          S.dept.settings = settings;
          paint();
          toast(h ? t("Target saved.") : t("Target removed."));
        },
      });
    },
  });

  root.innerHTML = `${demoStrip()}<div class="screen with-nav"><header class="topbar"><div class="wrap topbar-in"><h1>${esc(t("Reports"))}</h1></div></header><div class="wrap" style="padding-top:20px"><div class="spinner"></div></div></div>${bottomNav("reports")}`;
  load().then(paint).catch((e) => toast(friendlyError(e), true));
  return () => { alive = false; off(); };
}

// ---------------------------------------------------------------- My record (Me page)
export async function myRecordHtml() {
  const me = S.me;
  const since = new Date(new Date().getFullYear(), 0, 1);
  const [raw, training, attendance] = await Promise.all([
    S.api.activity(S.dept.id, new Date(Date.now() - 366 * 86400000).toISOString()).catch(() => ({ incidents: [], personnel: [], events: [] })),
    S.api.listTraining(S.dept.id).catch(() => []), S.api.listAttendance(S.dept.id).catch(() => []),
  ]);
  const rows = callRows(raw);
  const ytd = rows.filter((r) => r.start >= since.getTime());
  const mine = ytd.filter((r) => r.members.has(me.id));
  const iso = since.toISOString().slice(0, 10);
  const sess = training.filter((s) => s.session_date >= iso);
  const mySess = sess.filter((s) => attendance.some((a) => a.session_id === s.id && a.member_id === me.id));
  const hours = mySess.reduce((x, s) => x + Number(s.hours || 0), 0);
  const certs = (me.certifications || []).filter((c) => c.name);
  const last = rows.filter((r) => r.members.has(me.id)).at(-1);
  return { html: `
    <div class="kpis kpis-me">
      ${tile(t("Calls this year"), num(mine.length), ytd.length ? esc(t("{p} of the department's {n}", { p: pctTxt(mine.length / ytd.length), n: ytd.length })) : "")}
      ${tile(t("Training hours"), num(hours), esc(t("{n} sessions this year", { n: mySess.length })))}
      ${tile(t("Last call"), last ? esc(dateLabel(last.inc.started_at)) : "–", last ? esc(last.inc.name) : "")}
    </div>
    <div class="panel" style="margin-top:12px">
      <div class="rhead"><div class="h3">${esc(t("Certifications"))}</div><button class="btn sm quiet" data-act="profile">${esc(t("Edit"))}</button></div>
      ${certs.length ? `<div class="cert-list">${certs.map((c) => { const left = c.expiry ? daysUntil(c.expiry + "T12:00:00") : null; const [tone, word] = left == null ? ["", t("No expiry")] : certState(left); return `<div class="cert-row">
        <div class="grow"><b>${esc(c.name)}</b><div class="faint small">${c.date ? esc(t("Earned {d}", { d: dateLabel(c.date + "T12:00:00") })) : ""}${c.expiry ? ` · ${esc(t("Expires {d}", { d: dateLabel(c.expiry + "T12:00:00") }))}` : ""}</div></div>
        <span class="pill ${tone}">${esc(word)}</span></div>`; }).join("")}</div>` : `<p class="muted small">${esc(t("No certifications yet. Add them so officers can see them on a call."))}</p>`}
    </div>
    <button class="btn block" data-act="record-pdf" style="margin-top:12px">${icon("download", "sm")} ${esc(t("Download my record"))}</button>
    <p class="hint">${esc(t("A one-page record of your calls, training and certifications. Handy for applications and pension hours."))}</p>`,
  print: () => {
    const all = rows.filter((r) => r.members.has(me.id));
    const myAll = training.filter((s) => attendance.some((a) => a.session_id === s.id && a.member_id === me.id)).sort((a, b) => b.session_date.localeCompare(a.session_date));
    printDoc(t("Member record: {name}", { name: me.name }), `
      <dl><dt>${esc(t("Name"))}</dt><dd>${esc(me.name)}</dd><dt>${esc(t("Rank"))}</dt><dd>${esc(me.rank || "")}</dd>
        ${me.crew ? `<dt>${esc(t("Crew"))}</dt><dd>${esc(me.crew)}</dd>` : ""}${me.call_sign ? `<dt>${esc(t("Call sign"))}</dt><dd>${esc(me.call_sign)}</dd>` : ""}
        <dt>${esc(t("Department"))}</dt><dd>${esc(S.dept.name)}</dd></dl>
      <div class="kpis" style="margin-top:16px">
        ${tile(t("Calls this year"), num(mine.length))}${tile(t("Calls, last 12 months"), num(all.length))}
        ${tile(t("Training hours this year"), num(hours))}${tile(t("Training sessions, all time"), num(myAll.length))}
      </div>
      <h2>${esc(t("Certifications"))}</h2>
      ${certs.length ? `<table><thead><tr><th>${esc(t("Certification"))}</th><th>${esc(t("Earned"))}</th><th>${esc(t("Expires"))}</th></tr></thead><tbody>${certs.map((c) => `<tr><td>${esc(c.name)}</td><td>${c.date ? esc(dateLabel(c.date + "T12:00:00")) : ""}</td><td>${c.expiry ? esc(dateLabel(c.expiry + "T12:00:00")) : esc(t("No expiry"))}</td></tr>`).join("")}</tbody></table>` : `<p>${esc(t("None recorded."))}</p>`}
      <h2>${esc(t("Training"))}</h2>
      ${myAll.length ? `<table><thead><tr><th>${esc(t("Date"))}</th><th>${esc(t("Session"))}</th><th>${esc(t("Type"))}</th><th class="n">${esc(t("Hours"))}</th></tr></thead><tbody>${myAll.slice(0, 40).map((s) => `<tr><td>${esc(dateLabel(s.session_date + "T12:00:00"))}</td><td>${esc(s.title)}</td><td>${esc(s.kind || "")}</td><td class="n">${num(s.hours)}</td></tr>`).join("")}</tbody></table>` : `<p>${esc(t("None recorded."))}</p>`}
      <h2>${esc(t("Calls, last 12 months"))}</h2>
      ${all.length ? `<table><thead><tr><th>${esc(t("Date"))}</th><th>${esc(t("Call"))}</th><th>${esc(t("Type"))}</th><th class="n">${esc(t("Length"))}</th></tr></thead><tbody>${[...all].reverse().slice(0, 60).map((r) => `<tr><td>${esc(dateTime(r.inc.started_at))}</td><td>${esc(r.inc.name)}</td><td>${esc(t(r.type))}</td><td class="n">${fmtMin(r.length)}</td></tr>`).join("")}</tbody></table>` : `<p>${esc(t("None recorded."))}</p>`}`);
  } };
}

// ---------------------------------------------------------------- end-of-call report (#/incident/:id/report)
export const RESPONSE_TYPES = ["Fire (property fire or explosion)", "Burning, controlled", "Pre-fire conditions, no fire", "Overpressure rupture or explosion, no fire", "False fire call", "CO false call", "Public hazard", "Rescue", "Medical or resuscitator call", "Assistance to other agency", "Other response"];
const PROPERTY = ["", "Detached home", "Semi-detached or row house", "Apartment or multi-unit", "Mobile home or cottage", "Farm building", "Commercial", "Industrial", "Institutional", "Vehicle", "Outdoor, grass or brush", "Road or highway", "Other"];
const ALARM = ["", "Present and operated", "Present, did not operate", "No smoke alarm", "Unknown"];
const SPRINKLER = ["", "None", "Present and operated", "Present, did not operate", "Unknown"];
const ACTIONS = ["Extinguishment", "Search", "Rescue", "Ventilation", "Overhaul", "Salvage", "Water supply", "Medical aid", "Traffic control", "Hazard control", "Investigation", "Standby"];
const CALL_WORDS = { Structure: "a structure fire", "Vehicle fire": "a vehicle fire", "Grass / brush": "a grass or brush fire", MVC: "a motor vehicle collision", "Medical assist": "a medical assist", Alarm: "an alarm activation", Hazmat: "a hazmat call", Rescue: "a rescue", Other: "a call" };
const isFire = (rt) => /^(Fire|Burning|Pre-fire|Overpressure)/.test(rt || "");

export function reportView(root, incidentId) {
  let alive = true;
  let st = null;
  let rep = {};
  let saving = null;
  const canEdit = () => isOfficer();

  const times = () => {
    const inc = st.incident;
    const start = ms(inc.started_at);
    const ev = [...st.events].sort((a, b) => ms(a.at) - ms(b.at));
    const joins = responders(st.personnel, inc, start);
    const scene = ev.filter((e) => (e.kind === "status" && ARRIVE.test(e.message)) || (e.kind === "unit" && / to On Scene$/.test(e.message))).map((e) => ms(e.at)).filter((x) => x >= start);
    const pars = ev.filter((e) => e.kind === "par" && /^PAR check called/.test(e.message)).map((e) => ms(e.at));
    return {
      start, firstResp: joins[0] ?? null, firstScene: scene[0] ?? null, pars,
      under: rep.under_control ? ms(rep.under_control) : null,
      clear: inc.closed_at ? ms(inc.closed_at) : null,
    };
  };
  const at = (x) => (x ? clock(new Date(x).toISOString()) : "–");
  const after = (x, s) => (x && s ? `<span class="faint">+${fmtMin((x - s) / MIN)}</span>` : "");

  const draftNarrative = () => {
    const inc = st.incident, tm = times();
    const ours = st.personnel.filter((p) => !p.mutual_aid_id);
    const apps = st.apparatus.map((a) => a.name);
    const addr = inc.address;
    const what = t(CALL_WORDS[inc.call_type] || "a call");
    const n = ours.length;
    const lines = [
      addr ? t("Call received {d} for {what} at {a}.", { d: dateTime(inc.started_at), what, a: addr }) : t("Call received {d} for {what}.", { d: dateTime(inc.started_at), what }),
      tm.firstScene ? t("First crew was on scene at {t}, {x} after the page.", { t: at(tm.firstScene), x: fmtMin((tm.firstScene - tm.start) / MIN) }) : "",
      n ? (apps.length
        ? t(n === 1 ? "1 member of {dept} responded with {apps}." : "{n} members of {dept} responded with {apps}.", { n, dept: S.dept.name, apps: apps.join(", ") })
        : t(n === 1 ? "1 member of {dept} responded." : "{n} members of {dept} responded.", { n, dept: S.dept.name })) : "",
      st.mutualAid.length ? t("Mutual aid: {list}.", { list: st.mutualAid.map((m) => m.name).join(", ") }) : "",
      tm.pars.length ? t(tm.pars.length === 1 ? "1 PAR check was called and all crew were accounted for." : "{n} PAR checks were called and all crew were accounted for.", { n: tm.pars.length }) : "",
      (rep.actions || []).length ? t("Actions taken: {list}.", { list: rep.actions.map((x) => t(x)).join(", ").toLowerCase() }) : "",
      tm.under ? t("Under control {x} after the page.", { x: fmtMin((tm.under - tm.start) / MIN) }) : "",
      tm.clear ? t("Back in service at {t}, {x} after the page.", { t: at(tm.clear), x: fmtMin((tm.clear - tm.start) / MIN) }) : "",
    ];
    return lines.filter(Boolean).join(" ");
  };

  const ofmText = () => {
    const inc = st.incident, tm = times();
    const ours = st.personnel.filter((p) => !p.mutual_aid_id);
    const L = (k, v) => `${k}: ${v ?? ""}`;
    return [
      `END-OF-CALL REPORT: ${S.dept.name}`,
      L("Incident", inc.name), L("Address", inc.address || ""), L("Response type", rep.response_type || ""), L("Property", rep.property_use || ""),
      L("Alarm / page time", dateTime(inc.started_at)), L("First member responding", at(tm.firstResp)), L("First crew on scene", at(tm.firstScene)),
      L("Under control", at(tm.under)), L("Cleared / back in service", at(tm.clear)),
      L("Firefighters responding", ours.length), L("Mutual aid firefighters", st.personnel.length - ours.length),
      L("Apparatus", st.apparatus.map((a) => a.name).join(", ")), L("Mutual aid departments", st.mutualAid.map((m) => m.name).join(", ")),
      ...(isFire(rep.response_type) ? [L("Area of origin", rep.area_origin), L("Ignition source", rep.ignition), L("Possible cause", rep.cause), L("Estimated dollar loss", rep.loss ? `$${rep.loss}` : ""), L("Smoke alarm", rep.smoke_alarm), L("Sprinklers", rep.sprinkler)] : []),
      L("Civilian injuries", rep.civ_inj || 0), L("Civilian fatalities", rep.civ_dead || 0), L("Firefighter injuries", rep.ff_inj || 0), L("Persons rescued", rep.rescued || 0),
      L("Actions taken", (rep.actions || []).join(", ")), L("Officer in charge", rep.oic || ""), "", "Narrative:", rep.narrative || "",
    ].join("\n");
  };

  const save = debounce(async () => {
    if (!canEdit()) return;
    try {
      saving = "saving"; status();
      await S.api.saveIncidentReport(incidentId, { ...rep, updated_at: new Date().toISOString(), updated_by: S.me?.name || "" });
      st.incident.report = rep;
      saving = "saved"; status();
    } catch (e) { saving = "error"; status(); toast(friendlyError(e), true); }
  }, 700);
  const status = () => {
    const el = root.querySelector("[data-save-state]");
    if (el) el.textContent = saving === "saving" ? t("Saving...") : saving === "saved" ? t("Saved") : saving === "error" ? t("Not saved") : "";
  };

  const paint = () => {
    if (!alive) return;
    const inc = st.incident, tm = times();
    const ours = st.personnel.filter((p) => !p.mutual_aid_id);
    const ma = st.personnel.filter((p) => p.mutual_aid_id);
    const ro = !canEdit();
    const sel = (name, opts, label) => field(t(label), select(name, opts.map((o) => [o, o ? t(o) : t("Choose")]), rep[name] || "", ro ? "disabled" : ""));
    const numIn = (name, label) => field(t(label), input(name, String(rep[name] ?? ""), `type="number" inputmode="numeric" min="0" placeholder="0" ${ro ? "disabled" : ""}`));
    const done = rep.status === "complete";
    root.innerHTML = `
    ${demoStrip()}
    <div class="screen with-nav">
      <header class="topbar"><div class="wrap topbar-in">
        <a class="iconbtn" href="#/incident/${incidentId}" aria-label="${esc(t("Back to the incident"))}">${icon("back")}</a>
        <h1 style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t("End-of-call report"))}</h1>
        <span class="faint small" data-save-state></span>
        <div class="topbar-acts"><button class="btn sm" data-act="copy-ofm">${icon("copy", "sm")} <span class="show-wide">${esc(t("Copy for OFM"))}</span></button>
        <button class="btn sm" data-act="print-report">${icon("print", "sm")} <span class="show-wide">${esc(t("Print or PDF"))}</span></button></div>
      </div></header>
      <div class="wrap report-page" style="padding-top:16px;padding-bottom:48px">
        <section class="panel report-hero ${done ? "good" : ""}">
          <div class="grow"><div class="h2">${esc(inc.name)}</div>
            <div class="muted">${esc([inc.address, dateTime(inc.started_at), inc.closed_at ? t("Length {x}", { x: fmtMin((ms(inc.closed_at) - tm.start) / MIN) }) : t("Still active")].filter(Boolean).join(" · "))}</div></div>
          <span class="pill ${done ? "good" : rep.response_type ? "warn" : ""}">${esc(done ? t("Complete") : rep.response_type ? t("Draft") : t("Not started"))}</span>
        </section>
        <p class="hint" style="margin:10px 2px 0">${esc(t("The fields follow Ontario's Standard Incident Report, so you can enter it in a few minutes. Times come from the board."))}</p>

        <div class="report-grid">
          <section class="panel">
            <div class="h3">${esc(t("Times"))}</div>
            <div class="tline">
              <div class="tl"><span class="dot"></span><b>${esc(t("Page received"))}</b><span>${at(tm.start)}</span></div>
              <div class="tl"><span class="dot"></span><b>${esc(t("First member responding"))}</b><span>${at(tm.firstResp)} ${after(tm.firstResp, tm.start)}</span></div>
              <div class="tl"><span class="dot"></span><b>${esc(t("First crew on scene"))}</b><span>${at(tm.firstScene)} ${after(tm.firstScene, tm.start)}</span></div>
              ${tm.pars.length ? `<div class="tl"><span class="dot hv"></span><b>${esc(t("PAR checks"))}</b><span>${tm.pars.map((p) => at(p)).join(", ")}</span></div>` : ""}
              <div class="tl"><span class="dot"></span><b>${esc(t("Under control"))}</b><span>${ro ? at(tm.under) : `<input class="input sm" type="time" data-f="under_control_time" value="${tm.under ? new Date(tm.under).toTimeString().slice(0, 5) : ""}"> ${tm.under ? after(tm.under, tm.start) : ""}`}</span></div>
              <div class="tl"><span class="dot"></span><b>${esc(t("Back in service"))}</b><span>${at(tm.clear)} ${after(tm.clear, tm.start)}</span></div>
            </div>
          </section>

          <section class="panel">
            <div class="h3">${esc(t("Who responded"))}</div>
            <div class="mini-kpis">
              <div><b>${ours.length}</b><span>${esc(t("our firefighters"))}</span></div>
              <div><b>${ma.length}</b><span>${esc(t("mutual aid"))}</span></div>
              <div><b>${st.apparatus.length}</b><span>${esc(t("apparatus"))}</span></div>
            </div>
            ${st.apparatus.length ? `<p class="small" style="margin-top:12px"><b>${esc(t("Apparatus"))}:</b> ${st.apparatus.map((a) => esc(a.name)).join(", ")}</p>` : ""}
            ${st.mutualAid.length ? `<p class="small"><b>${esc(t("Mutual aid"))}:</b> ${st.mutualAid.map((m) => esc(m.name)).join(", ")}</p>` : ""}
            <details class="more" style="margin-top:8px"><summary class="muted small">${esc(t("Names ({n})", { n: st.personnel.length }))}</summary>
              <p class="small" style="margin-top:6px">${st.personnel.map((p) => esc(p.name)).join(", ") || "–"}</p></details>
          </section>
        </div>

        <section class="panel section">
          <div class="h3">${esc(t("The call"))}</div>
          <div class="grid2" style="margin-top:10px">${sel("response_type", ["", ...RESPONSE_TYPES], "Response type")}${sel("property_use", PROPERTY, "Property")}</div>
          ${isFire(rep.response_type) ? `
          <div class="grid2">${field(t("Area of origin"), input("area_origin", rep.area_origin || "", `placeholder="${esc(t("e.g. Kitchen"))}" ${ro ? "disabled" : ""}`))}${field(t("Ignition source"), input("ignition", rep.ignition || "", `placeholder="${esc(t("e.g. Cooking equipment"))}" ${ro ? "disabled" : ""}`))}</div>
          <div class="grid2">${field(t("Possible cause"), input("cause", rep.cause || "", `placeholder="${esc(t("e.g. Unattended cooking"))}" ${ro ? "disabled" : ""}`))}${field(t("Estimated dollar loss"), input("loss", String(rep.loss ?? ""), `type="number" inputmode="numeric" min="0" placeholder="0" ${ro ? "disabled" : ""}`))}</div>
          <div class="grid2">${sel("smoke_alarm", ALARM, "Smoke alarm")}${sel("sprinkler", SPRINKLER, "Sprinklers")}</div>` : ""}
        </section>

        <section class="panel section">
          <div class="h3">${esc(t("Casualties and rescues"))}</div>
          <div class="grid4" style="margin-top:10px">${numIn("civ_inj", "Civilian injuries")}${numIn("civ_dead", "Civilian fatalities")}${numIn("ff_inj", "Firefighter injuries")}${numIn("rescued", "Persons rescued")}</div>
        </section>

        <section class="panel section">
          <div class="h3">${esc(t("Actions taken"))}</div>
          <div class="chips-check">${ACTIONS.map((a) => `<label class="choice"><input type="checkbox" data-action="${esc(a)}" ${(rep.actions || []).includes(a) ? "checked" : ""} ${ro ? "disabled" : ""}><span>${esc(t(a))}</span></label>`).join("")}</div>
        </section>

        <section class="panel section">
          <div class="rhead"><div class="h3">${esc(t("Narrative"))}</div>${ro ? "" : `<button class="btn sm" data-act="draft">${icon("edit", "sm")} ${esc(t("Draft it from the timeline"))}</button>`}</div>
          ${ro ? `<p class="narr">${esc(rep.narrative || t("Not written yet."))}</p>` : textarea("narrative", rep.narrative || "", `rows="7" placeholder="${esc(t("What happened, in plain words. Tap Draft it from the timeline to start."))}"`)}
          <div class="grid2" style="margin-top:12px">${field(t("Officer in charge"), input("oic", rep.oic || "", `placeholder="${esc(t("Name"))}" ${ro ? "disabled" : ""}`))}<div></div></div>
        </section>

        ${ro ? "" : `<div class="report-done">
          ${done ? `<p class="small">${esc(t("Marked complete by {name} on {d}.", { name: rep.completed_by || "", d: rep.completed_at ? dateTime(rep.completed_at) : "" }))}</p><button class="btn" data-act="reopen">${esc(t("Reopen as draft"))}</button>`
            : `<button class="btn primary" data-act="complete">${icon("check", "sm")} ${esc(t("Mark report complete"))}</button><p class="hint">${esc(t("It saves as you type. Mark it complete once it's been entered with OFM."))}</p>`}
        </div>`}
      </div>
    </div>
    ${bottomNav("home")}`;
    status();
    // inputs: save as you go
    root.querySelectorAll(".report-page [name]").forEach((el) => el.addEventListener("input", () => {
      const v = el.value;
      rep[el.name] = el.type === "number" ? (v === "" ? null : Number(v)) : v;
      if (el.name === "response_type") paint();
      save();
    }));
    root.querySelectorAll("[data-action]").forEach((el) => el.addEventListener("change", () => {
      rep.actions = [...root.querySelectorAll("[data-action]:checked")].map((x) => x.dataset.action);
      save();
    }));
    root.querySelector('[data-f="under_control_time"]')?.addEventListener("change", (e) => {
      const v = e.target.value;
      if (!v) { rep.under_control = null; save(); paint(); return; }
      const [h, mi] = v.split(":").map(Number);
      const d = new Date(st.incident.started_at);
      d.setHours(h, mi, 0, 0);
      if (d.getTime() < ms(st.incident.started_at)) d.setDate(d.getDate() + 1);
      rep.under_control = d.toISOString();
      save(); paint();
    });
  };

  const printReport = () => {
    const inc = st.incident, tm = times();
    const ours = st.personnel.filter((p) => !p.mutual_aid_id);
    const row = (k, v) => `<dt>${esc(t(k))}</dt><dd>${v || "–"}</dd>`;
    printDoc(t("End-of-call report"), `
      <dl>${row("Incident", esc(inc.name))}${row("Address", esc(inc.address || ""))}${row("Response type", esc(rep.response_type ? t(rep.response_type) : ""))}${row("Property", esc(rep.property_use ? t(rep.property_use) : ""))}${row("Officer in charge", esc(rep.oic || ""))}</dl>
      <h2>${esc(t("Times"))}</h2>
      <dl>${row("Page received", esc(dateTime(inc.started_at)))}${row("First member responding", at(tm.firstResp))}${row("First crew on scene", at(tm.firstScene))}${row("Under control", at(tm.under))}${row("Back in service", at(tm.clear))}${tm.pars.length ? row("PAR checks", tm.pars.map((p) => at(p)).join(", ")) : ""}</dl>
      <h2>${esc(t("Who responded"))}</h2>
      <dl>${row("Our firefighters", String(ours.length))}${row("Mutual aid firefighters", String(st.personnel.length - ours.length))}${row("Apparatus", esc(st.apparatus.map((a) => a.name).join(", ")))}${row("Mutual aid departments", esc(st.mutualAid.map((m) => m.name).join(", ")))}${row("Names", esc(st.personnel.map((p) => p.name).join(", ")))}</dl>
      ${isFire(rep.response_type) ? `<h2>${esc(t("Fire details"))}</h2><dl>${row("Area of origin", esc(rep.area_origin || ""))}${row("Ignition source", esc(rep.ignition || ""))}${row("Possible cause", esc(rep.cause || ""))}${row("Estimated dollar loss", rep.loss ? `$${num(rep.loss)}` : "")}${row("Smoke alarm", esc(rep.smoke_alarm ? t(rep.smoke_alarm) : ""))}${row("Sprinklers", esc(rep.sprinkler ? t(rep.sprinkler) : ""))}</dl>` : ""}
      <h2>${esc(t("Casualties and rescues"))}</h2>
      <dl>${row("Civilian injuries", String(rep.civ_inj || 0))}${row("Civilian fatalities", String(rep.civ_dead || 0))}${row("Firefighter injuries", String(rep.ff_inj || 0))}${row("Persons rescued", String(rep.rescued || 0))}</dl>
      <h2>${esc(t("Actions taken"))}</h2><p>${esc((rep.actions || []).map((a) => t(a)).join(", ")) || "–"}</p>
      <h2>${esc(t("Narrative"))}</h2><div class="narr">${esc(rep.narrative || "")}</div>
      <p class="sub" style="margin-top:14px">${esc(rep.status === "complete" ? t("Marked complete by {name} on {d}.", { name: rep.completed_by || "", d: rep.completed_at ? dateTime(rep.completed_at) : "" }) : t("Draft"))}</p>`);
  };

  const off = bindActions(root, {
    draft: () => { rep.narrative = rep.narrative && !confirm(t("Replace what's written with a fresh draft?")) ? rep.narrative : draftNarrative(); save(); paint(); },
    "copy-ofm": async () => { await copyText(ofmText()); toast(t("Copied. Paste it next to the OFM form, or into an email.")); },
    "print-report": () => printReport(),
    complete: () => {
      if (!rep.response_type) return toast(t("Pick a response type first."), true);
      rep.status = "complete"; rep.completed_at = new Date().toISOString(); rep.completed_by = S.me?.name || ""; save(); paint();
      toast(t("Report marked complete."));
    },
    reopen: () => { rep.status = "draft"; save(); paint(); },
  });

  root.innerHTML = `${demoStrip()}<div class="screen with-nav"><div class="wrap" style="padding-top:30px"><div class="spinner"></div></div></div>${bottomNav("home")}`;
  S.api.incidentState(incidentId).then((s) => {
    st = s;
    rep = { status: "draft", ...(s.incident.report || {}) };
    if (!rep.oic) {
      const lead = s.personnel.find((p) => /chief|captain|lieutenant/i.test(p.rank || "")) || s.personnel[0];
      if (lead) rep.oic = lead.name;
    }
    paint();
  }).catch((e) => toast(friendlyError(e), true));
  return () => { alive = false; off(); };
}

// ---------------------------------------------------------------- referrals (Department page, owners, website)
export async function referralHtml() {
  const code = S.dept.ref_code;
  if (!code) return "";
  const link = `${CONFIG.APP_URL}/?ref=${code}`;
  const list = await S.api.myReferrals(S.dept.id).catch(() => []);
  const paid = list.filter((r) => r.credited).length;
  return `
    <div class="panel refer">
      <div class="refer-top">
        <div class="refer-badge">${icon("share")}</div>
        <div class="grow"><div class="h3">${esc(t("Give a month, get a month"))}</div>
        <p class="muted small">${esc(t("Share your link with another department. When they start a paid plan, they get their first month free, and so do you."))}</p></div>
      </div>
      <div class="copy-row" style="margin-top:12px"><input class="input" readonly value="${esc(link)}" data-ref-link aria-label="${esc(t("Your referral link"))}"><button class="btn" data-act="ref-copy">${icon("copy", "sm")} ${esc(t("Copy"))}</button></div>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn" data-act="ref-share">${icon("share", "sm")} ${esc(t("Share"))}</button>
        <a class="btn" href="mailto:?subject=${encodeURIComponent(t("Have a look at Fire Ground Board"))}&body=${encodeURIComponent(t("Hi,\n\nWe use Fire Ground Board for crew accountability on calls, PAR and our training records. I think it'd work well for your department too. If you sign up with this link, your first month is free:\n\n{link}\n\n{name}", { link, name: S.me?.name || "" }))}">${icon("mail", "sm")} ${esc(t("Email a chief"))}</a>
      </div>
      ${list.length ? `<div class="list flat" style="margin-top:14px">${list.map((r) => `<div class="row"><div class="grow"><div class="title">${esc(r.name)}</div><div class="meta">${esc(t("Joined {d}", { d: dateLabel(r.joined_at) }))}</div></div><span class="pill ${r.credited ? "good" : ""}">${esc(r.credited ? t("Free month earned") : t("On free trial"))}</span></div>`).join("")}</div>
        <p class="hint">${esc(t(paid === 1 ? "{n} free month earned so far." : "{n} free months earned so far.", { n: paid }))}</p>` : `<p class="hint" style="margin-top:12px">${esc(t("No departments yet. Neighbouring departments and mutual aid partners are a good place to start."))}</p>`}
    </div>`;
}
