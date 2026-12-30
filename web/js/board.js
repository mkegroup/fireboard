// The incident board: live accountability for one incident.
import { t } from "./i18n.js";
import { createMap, geocode, directions, addressPicker } from "./maps.js";
import { CONFIG } from "./config.js";
import { S, STATUSES, STATUS_HELP, STATUS_SHORT, APP_STATUSES, APP_KINDS, MA_STATUSES, RANKS, CREWS, isOfficer, hasAccess } from "./state.js";
import { esc, initials, colorFor, clock, dateTime, elapsed, stopwatch, ago, formData, download, slug, copyText, vibrate, friendlyError, debounce, alertTone, keepAwake, setTheme } from "./util.js";
import { icon, toast, openSheet, confirmSheet, field, input, select, textarea } from "./ui.js";
import { bindActions, demoStrip } from "./app.js";
import { openMemberProfile } from "./records.js";
import { sendOrQueue, pendingFor, isNetError, saveCopy, loadCopy } from "./outbox.js";
import { mountChat, lastSeen } from "./chat.js";

const GROUP_ORDER = ["MISSING", "IN", "Staged", "Standby", "Rehab", "Responding", "OUT"];
const STATUS_VAR = { Responding: "--st-responding", Staged: "--st-staged", IN: "--st-in", OUT: "--st-out", Rehab: "--st-rehab", Standby: "--st-standby", MISSING: "--st-missing" };

// One audio element for the scanner so it keeps playing across re-renders.
let scannerAudio = null;

export function boardView(root, incidentId) {
  let st = null;
  let tab = sessionStorage.getItem("fgb_board_tab") || "crew";
  let filter = null;
  let alive = true;
  let map = null;
  let geoTried = "";
  let watchId = null;
  let etaAuto = false;   // sharing was started for the drive in, so it stops once they're on scene
  let etaAsked = false;
  let chatOpen = false;
  let wantChat = /[?&]chat=1/.test(location.hash);
  let lastPar = undefined;
  let lastMissing = new Set();
  let members = [];
  let iCalledPar = false;
  const releaseScreen = keepAwake();

  const officer = () => isOfficer() && hasAccess();
  const active = () => st?.incident.status === "active";
  const myRow = () => st?.personnel.find((p) => p.member_id === S.me.id || (p.user_id && p.user_id === S.user.id));

  root.innerHTML = `${demoStrip()}<div class="screen" id="board">
    <header class="topbar"><div class="wrap" id="b-head"></div></header>
    <div id="b-banners"></div>
    <div class="wrap" id="b-body" style="padding-top:12px;padding-bottom:110px"><div class="spinner"></div></div>
  </div>
  <div id="b-fab"></div>`;

  // ---------------- data ----------------
  let offlineCopy = null; // when the board came from the phone's saved copy
  async function load() {
    let next;
    try {
      next = await S.api.incidentState(incidentId);
      offlineCopy = null;
      if (!S.api.isDemo) saveCopy(incidentId, next);
    } catch (e) {
      const copy = !S.api.isDemo && isNetError(e) ? loadCopy(incidentId) : null;
      if (!copy) throw e;
      next = copy.state; offlineCopy = copy.at;
    }
    // Changes still waiting to send show on the board as if they'd gone through.
    for (const op of pendingFor(incidentId)) {
      const p = next.personnel.find((x) => x.id === op.personnelId);
      if (!p) continue;
      if (op.kind === "status") { p.status = op.status; p.status_changed_at = new Date(op.at).toISOString(); }
      if (op.kind === "ack") p.par_ack_at = p.par_ack_at || new Date(op.at).toISOString();
    }
    if (!alive) return;
    if (next.incident.dept_id && next.incident.dept_id !== S.dept.id) {
      const m = S.memberships.find((x) => x.dept.id === next.incident.dept_id);
      if (m) { S.dept = m.dept; S.me = m.member; }
    }
    alerts(st, next);
    st = next;
    paint();
  }
  const reload = debounce(() => load().catch((e) => console.warn(e)), 150);

  function alerts(prev, next) {
    if (!prev) {
      lastPar = next.incident.par_started_at;
      lastMissing = new Set(next.personnel.filter((p) => p.status === "MISSING").map((p) => p.id));
      return;
    }
    if (next.incident.par_started_at && next.incident.par_started_at !== lastPar) {
      if (!iCalledPar) { vibrate([400, 150, 400, 150, 400]); alertTone("par"); }
      iCalledPar = false;
    }
    lastPar = next.incident.par_started_at;
    const missing = new Set(next.personnel.filter((p) => p.status === "MISSING").map((p) => p.id));
    if ([...missing].some((id) => !lastMissing.has(id))) { vibrate([900, 200, 900]); alertTone("missing"); }
    lastMissing = missing;
  }

  // ---------------- painting ----------------
  function paint() {
    if (!st || !alive) return;
    paintHead();
    paintBanners();
    paintBody();
    paintFab();
    if (wantChat && !chatOpen && active()) { wantChat = false; openChat(); }
    etaWatch();
  }

  // ---------------- ETA while responding ----------------
  // Responders share their location for the drive in. The board shows roughly how far out they are.
  const ETA_KEY = "fgb_eta";
  function etaPref() { try { return localStorage.getItem(ETA_KEY); } catch { return null; } }
  function etaWatch() {
    const mine = myRow();
    if (etaAuto && watchId !== null && (!active() || !mine || mine.status !== "Responding")) { stopSharing(); return; }
    if (S.api.isDemo || !active() || !hasAccess() || !mine || mine.status !== "Responding" || watchId !== null || !navigator.geolocation) return;
    if (st.locations.some((l) => l.user_id === S.user.id)) return;
    const pref = etaPref();
    if (pref === "on") { etaAuto = true; toggleLocation(true); return; }
    if (pref === "off" || etaAsked) return;
    etaAsked = true;
    confirmSheet({
      title: "Share your location on the way in?",
      message: "Command sees about how far out you are. It stops when you change your status or the call ends.",
      confirmLabel: "Share on the way in",
    }).then((yes) => {
      try { localStorage.setItem(ETA_KEY, yes ? "on" : "off"); } catch { /* private mode */ }
      if (yes && alive) { etaAuto = true; toggleLocation(true); }
    });
  }
  function stopSharing() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null; etaAuto = false;
    S.api.stopLocation(incidentId, S.user.id).catch(() => {});
  }
  // Straight-line distance, stretched for roads, at about 60 km/h. Rough on purpose.
  function etaFor(p) {
    const inc = st.incident;
    if (p.status !== "Responding" || !p.user_id || typeof inc.lat !== "number" || typeof inc.lng !== "number") return "";
    const l = st.locations.find((x) => x.user_id === p.user_id);
    if (!l) return "";
    const age = (Date.now() - new Date(l.updated_at).getTime()) / 60000;
    if (age > 15) return "";
    const R = 6371, rad = (d) => d * Math.PI / 180;
    const a = Math.sin(rad(l.lat - inc.lat) / 2) ** 2 + Math.cos(rad(inc.lat)) * Math.cos(rad(l.lat)) * Math.sin(rad(l.lng - inc.lng) / 2) ** 2;
    const km = 2 * R * Math.asin(Math.sqrt(a)) * 1.3;
    const txt = km < 0.3 ? t("Here") : `~${Math.max(1, Math.round(km))} ${t("min")}`;
    return `<span class="eta" title="${esc(t("About {k} km away by road, updated {a}", { k: km.toFixed(1), a: ago(l.updated_at) }))}">${esc(txt)}${age > 3 ? ` <small>${esc(ago(l.updated_at))}</small>` : ""}</span>`;
  }

  function counts() {
    const c = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    st.personnel.forEach((p) => { c[p.status] = (c[p.status] || 0) + 1; });
    return c;
  }

  function paintHead() {
    const inc = st.incident;
    const c = counts();
    root.querySelector("#b-head").innerHTML = `
      <div class="inc-head">
        <div class="inc-head-row">
          <a href="#/" class="iconbtn ghost" aria-label="Back to incidents">${icon("back")}</a>
          <div class="inc-title">
            <div class="name">${esc(inc.name)}</div>
            <div class="addr">${esc(inc.address || t("No address"))}${inc.call_type ? `, ${esc(t(inc.call_type))}` : ""}</div>
          </div>
          <div class="inc-clock" ${active() ? `data-clock="${inc.started_at}"` : ""}>${active() ? elapsed(inc.started_at) : "Closed"}<small>${active() ? `since ${clock(inc.started_at)}` : dateTime(inc.closed_at)}</small></div>
          <button class="iconbtn" data-act="menu" aria-label="Incident menu">${icon("more")}</button>
        </div>
        ${active() ? `<div class="tally" role="group" aria-label="Filter by status">${STATUSES.map((s) => `
          <button data-act="filter" data-s="${s}" class="${filter === s ? "on" : ""} ${c[s] ? "" : "zero"}" aria-pressed="${filter === s}">
            <b class="c-${s}">${c[s]}</b><span>${STATUS_SHORT[s]}</span>
          </button>`).join("")}</div>` : ""}
      </div>
      <nav class="views" role="tablist">
        ${[["crew", "Crew"], ["units", "Units"], ["map", "Map"], ["log", active() ? "Log" : "Report"]].map(([k, l]) => `<button role="tab" data-act="tab" data-tab="${k}" class="${tab === k ? "on" : ""}">${l}</button>`).join("")}
      </nav>`;
  }

  function paintBanners() {
    const el = root.querySelector("#b-banners");
    if (!active()) { el.innerHTML = ""; return; }
    const inc = st.incident;
    const missing = st.personnel.filter((p) => p.status === "MISSING");
    const me = myRow();
    let html = "";
    if (offlineCopy) html += `<div class="wrap" style="margin-top:12px"><div class="banner warn"><div class="grow"><b>No signal.</b> <span class="muted">Showing the board as of ${esc(clock(new Date(offlineCopy).toISOString()))}. Your taps save on this phone and send when you're back online.</span></div></div></div>`;
    if (missing.length) {
      html += `<div class="alarm" role="alert"><div class="wrap" style="display:flex;align-items:center;gap:10px">${icon("alert")}<span style="flex:1">Missing: ${missing.map((p) => esc(p.name)).join(", ")}</span>${filter !== "MISSING" ? '<button class="btn sm" data-act="filter" data-s="MISSING" style="background:#fff;color:#a00;border-color:#fff">Show</button>' : ""}</div></div>`;
    }
    if (inc.par_started_at) {
      const pool = st.personnel.filter((p) => p.status !== "OUT");
      const acked = pool.filter((p) => p.par_ack_at).length;
      const needMine = me && !me.par_ack_at && me.status !== "OUT";
      html += `<div class="par" role="alert"><div class="wrap par-in">
        <div style="flex:1;min-width:0">
          <div class="par-title">PAR check</div>
          <div class="par-sub"><span data-stopwatch="${inc.par_started_at}">${stopwatch(inc.par_started_at)}</span> elapsed, ${acked} of ${pool.length} confirmed</div>
        </div>
        ${needMine ? `<button class="btn hivis" data-act="ack-me">I'm accounted for</button>` : ""}
        ${officer() ? `<button class="btn" data-act="end-par">Close PAR</button>` : ""}
      </div></div>`;
    }
    if (!me && hasAccess()) {
      html += `<div class="wrap" style="margin-top:12px"><div class="banner"><div class="grow"><b>You're not on this board.</b><br><span class="muted">Join so command knows you're responding.</span></div><button class="btn primary sm" data-act="join">Join board</button></div></div>`;
    }
    el.innerHTML = html;
  }

  function paintBody() {
    const body = root.querySelector("#b-body");
    if (tab !== "map" && map) { if (map !== "loading") map.destroy(); map = null; }
    if (tab === "crew") body.innerHTML = crewHtml();
    else if (tab === "units") body.innerHTML = unitsHtml();
    else if (tab === "log") body.innerHTML = active() ? logHtml() : reportHtml();
    else if (tab === "map") paintMap(body);
  }

  function crewHtml() {
    const me = myRow();
    const parOn = !!st.incident.par_started_at;
    const apps = Object.fromEntries(st.apparatus.map((a) => [a.id, a.name]));
    const mas = Object.fromEntries(st.mutualAid.map((a) => [a.id, a.name]));
    const list = st.personnel.filter((p) => !filter || p.status === filter);
    const tools = active() && officer() ? `<div class="btn-row" style="margin-bottom:6px">
        <button class="btn primary" data-act="add-crew">${icon("plus", "sm")} Add crew</button>
        ${parOn ? "" : `<button class="btn" data-act="start-par" style="border-color:var(--hivis);color:var(--hivis)">Call PAR</button>`}
      </div>` : "";
    if (!st.personnel.length) {
      return `${tools}<div class="empty"><div class="h3">Nobody on the board yet</div><p>${officer() ? "Add crew from your roster, or have them open the incident on their phones and tap Join board." : "Tap Join board above when you're responding."}</p></div>`;
    }
    const tag = (p) => {
      const mine = me && p.id === me.id;
      const parCls = parOn && p.status !== "OUT" ? (p.par_ack_at ? "par-ok" : "par-wait") : "";
      return `<button class="tag ${mine ? "me" : ""} ${parCls}" data-act="person" data-id="${p.id}">
        <div class="tag-status st-${p.status}">${esc(p.status === "Responding" ? "Resp" : p.status)}<small ${active() ? `data-since="${p.status_changed_at}"` : ""}>${elapsed(p.status_changed_at, active() ? Date.now() : st.incident.closed_at)}</small></div>
        <div class="tag-body">
          <div class="tag-name"><span>${esc(p.name)}</span>${mine ? '<span class="pill">You</span>' : ""}</div>
          <div class="tag-meta">
            <span>${esc([p.rank, p.crew].filter(Boolean).join(", ") || "Crew")}</span>
            ${p.apparatus_id && apps[p.apparatus_id] ? `<span class="pill">${icon("truck", "sm")}${esc(apps[p.apparatus_id])}</span>` : ""}
            ${p.mutual_aid_id && mas[p.mutual_aid_id] ? `<span class="pill">${esc(mas[p.mutual_aid_id])}</span>` : ""}
            ${p.no_radio ? '<span class="pill warn">No radio</span>' : ""}
          </div>
        </div>
        <div class="tag-side">${etaFor(p)}</div>
      </button>`;
    };
    const groups = GROUP_ORDER.map((s) => [s, list.filter((p) => p.status === s)]).filter(([, g]) => g.length);
    return `${tools}
      ${filter ? `<div class="banner" style="margin:10px 0"><div class="grow">Showing <b>${esc(filter)}</b> only</div><button class="btn sm" data-act="filter" data-s="${filter}">Show all</button></div>` : ""}
      ${groups.map(([s, g]) => `
        <div class="group-label"><span class="dot" style="background:var(${STATUS_VAR[s]})"></span>${esc(s === "IN" ? "In" : s === "OUT" ? "Out" : s === "MISSING" ? "Missing" : s)} (${g.length})</div>
        <div class="tags">${g.map(tag).join("")}</div>`).join("")}
      ${!list.length ? `<div class="empty"><p>No one is ${esc(filter)} right now.</p></div>` : ""}`;
  }

  function unitsHtml() {
    const byApp = (aid) => st.personnel.filter((p) => p.apparatus_id === aid);
    const byMa = (mid) => st.personnel.filter((p) => p.mutual_aid_id === mid);
    const me = myRow();
    const canEditUnits = active() && hasAccess();
    const chip = (p) => `<span class="chip"><span class="dot" style="background:var(${STATUS_VAR[p.status]})"></span>${esc(p.name)}</span>`;
    return `
      <div class="section-head" style="margin-top:4px"><div class="h2">Apparatus</div>${canEditUnits ? `<button class="btn sm" data-act="add-app">${icon("plus", "sm")} Add</button>` : ""}</div>
      ${st.apparatus.length ? `<div class="units">${st.apparatus.map((a) => `
        <div class="unit">
          <div class="unit-head">
            <div class="title">${esc(a.name)}${a.kind ? ` <span class="faint small" style="font-family:var(--body);font-weight:500">${esc(a.kind)}</span>` : ""}</div>
            ${canEditUnits ? select("app-status", APP_STATUSES, a.status, `class="select inline" data-change="app-status" data-id="${a.id}" aria-label="${esc(a.name)} status"`).replace('class="select"', "") : `<span class="pill">${esc(a.status)}</span>`}
          </div>
          <div class="unit-crew">${byApp(a.id).map(chip).join("") || '<span class="faint small">No crew assigned</span>'}</div>
          ${canEditUnits ? `<div class="btn-row" style="margin-top:10px">
            ${me && me.apparatus_id !== a.id ? `<button class="btn sm" data-act="on-truck" data-id="${a.id}">I'm on this truck</button>` : ""}
            ${officer() ? `<button class="btn sm quiet" data-act="del-app" data-id="${a.id}">Remove</button>` : ""}
          </div>` : ""}
        </div>`).join("")}</div>` : `<p class="muted">No apparatus added yet.${canEditUnits ? " Add trucks so crew can assign themselves." : ""}</p>`}

      <div class="section-head section"><div class="h2">Mutual aid</div>${officer() && active() ? `<button class="btn sm" data-act="add-ma">${icon("plus", "sm")} Add</button>` : ""}</div>
      ${st.mutualAid.length ? `<div class="units">${st.mutualAid.map((m) => `
        <div class="unit">
          <div class="unit-head">
            <div class="title">${esc(m.name)}</div>
            ${officer() && active() ? select("ma-status", MA_STATUSES, m.status, `class="select inline" data-change="ma-status" data-id="${m.id}" aria-label="${esc(m.name)} status"`).replace('class="select"', "") : `<span class="pill">${esc(m.status)}</span>`}
          </div>
          ${m.notes ? `<p class="muted small" style="margin-top:6px">${esc(m.notes)}</p>` : ""}
          <div class="unit-crew">${byMa(m.id).map(chip).join("") || '<span class="faint small">No personnel listed</span>'}</div>
          ${officer() && active() ? `<div class="btn-row" style="margin-top:10px">
            <button class="btn sm" data-act="add-crew" data-ma="${m.id}">Add their crew</button>
            <button class="btn sm quiet" data-act="edit-ma" data-id="${m.id}">Edit</button>
          </div>` : ""}
        </div>`).join("")}</div>` : `<p class="muted">No mutual aid on this call.</p>`}`;
  }

  function logHtml() {
    return `
      <div class="section-head" style="margin-top:4px"><div class="h2">Activity log</div>${hasAccess() ? `<button class="btn sm" data-act="note">${icon("plus", "sm")} Add note</button>` : ""}</div>
      ${st.events.map(logItem).join("") || '<p class="muted">Nothing logged yet.</p>'}`;
  }

  function logItem(e) {
    return `<div class="log-item k-${esc(e.kind)}"><time>${clock(e.at)}</time><div><div class="log-msg">${esc(e.message)}</div>${e.actor && !e.message.includes(e.actor) ? `<div class="who">${esc(e.actor)}</div>` : ""}</div></div>`;
  }

  function reportHtml() {
    const inc = st.incident;
    const pars = st.events.filter((e) => e.kind === "par" && /^PAR (check called|closed)/.test(e.message));
    const c = counts();
    return `
      ${isOfficer() ? `<a class="panel eoc-cta no-print" href="#/incident/${incidentId}/report">
        <span class="eoc-ic">${icon("log")}</span>
        <span class="grow"><b>End-of-call report</b><small>${inc.report?.status === "complete" ? "Complete. Open it to print or copy for OFM." : inc.report ? "Draft saved. Finish it and mark it complete." : "Times are filled in from the board. Takes a few minutes."}</small></span>
        <span class="btn sm ${inc.report?.status === "complete" ? "" : "primary"}">${inc.report?.status === "complete" ? "Open" : inc.report ? "Finish" : "Start"}</span>
      </a>` : ""}
      <div class="btn-row no-print" style="margin-bottom:14px">
        <button class="btn" data-act="download">${icon("download", "sm")} Download report</button>
        <button class="btn" data-act="print">${icon("print", "sm")} Print</button>
      </div>
      <div class="panel">
        <div class="h3">Summary</div>
        <dl class="kv" style="margin-top:10px">
          <dt>Started</dt><dd>${dateTime(inc.started_at)}</dd>
          <dt>Closed</dt><dd>${dateTime(inc.closed_at)}</dd>
          <dt>Duration</dt><dd>${elapsed(inc.started_at, inc.closed_at)}</dd>
          <dt>Personnel</dt><dd>${st.personnel.length}</dd>
          <dt>Apparatus</dt><dd>${st.apparatus.map((a) => esc(a.name)).join(", ") || "None"}</dd>
          <dt>Mutual aid</dt><dd>${st.mutualAid.map((a) => esc(a.name)).join(", ") || "None"}</dd>
          <dt>PAR checks</dt><dd>${pars.filter((e) => e.message.startsWith("PAR check")).length}</dd>
          ${c.MISSING ? `<dt>Still missing at close</dt><dd class="c-bad">${c.MISSING}</dd>` : ""}
        </dl>
      </div>
      ${inc.iocanc ? `<div class="panel section"><div class="h3">Arrival report</div><p style="margin-top:8px;white-space:pre-wrap">${esc(iocancScript(inc.iocanc))}</p></div>` : ""}
      <div class="section"><div class="h3" style="margin-bottom:8px">Personnel</div>
        <div class="list">${st.personnel.map((p) => `<div class="row"><div class="grow"><div class="title">${esc(p.name)}</div><div class="meta">${esc([p.rank, p.crew].filter(Boolean).join(", "))}</div></div><span class="pill c-${p.status}">${esc(p.status)}</span></div>`).join("") || '<div class="row muted">No personnel</div>'}</div>
      </div>
      <div class="section"><div class="h3" style="margin-bottom:6px">Full log</div>${[...st.events].reverse().map(logItem).join("")}</div>
      ${st.messages.length ? `<div class="section"><div class="h3" style="margin-bottom:6px">Chat</div>${st.messages.map((m) => `<div class="log-item"><time>${clock(m.created_at)}</time><div><div class="log-msg">${esc(m.body)}</div><div class="who">${esc(m.sender)}</div></div></div>`).join("")}</div>` : ""}`;
  }

  // ---------------- map ----------------
  // The map fills what's left of the screen under the header, so the page
  // doesn't grow past the bottom and drag everything with it.
  function sizeMap() {
    const el = root.querySelector("#map");
    if (!el) return;
    if (el.closest(".map-wrap.full")) return;
    const vh = window.visualViewport?.height || window.innerHeight;
    const top = el.getBoundingClientRect().top + window.scrollY;
    const h = Math.round(vh - top - 16);
    el.style.setProperty("--map-h", `${Math.max(280, Math.min(h, 900))}px`);
  }
  const onResize = () => { if (tab === "map") { sizeMap(); if (map && map !== "loading") map.resize?.(); } };

  // Full screen map that stays inside the page, so closing it can't leave
  // the screen shifted.
  let fullY = 0;
  function setMapFull(on) {
    const wrap = root.querySelector(".map-wrap");
    if (!wrap) return;
    const btn = wrap.querySelector(".map-expand");
    if (on === wrap.classList.contains("full")) return;
    if (on) {
      fullY = window.scrollY;
      wrap.classList.add("full");
      document.documentElement.classList.add("map-open");
      btn.innerHTML = icon("shrink");
      btn.setAttribute("aria-label", "Close full screen map");
    } else {
      wrap.classList.remove("full");
      document.documentElement.classList.remove("map-open");
      btn.innerHTML = icon("expand");
      btn.setAttribute("aria-label", "Full screen map");
      sizeMap();
      window.scrollTo(0, fullY);
    }
    if (map && map !== "loading") setTimeout(() => map.resize?.(), 60);
  }
  window.addEventListener("resize", onResize);

  function paintMap(body) {
    if (!map) {
      const sharing = watchId !== null;
      const dir = directions(st.incident);
      body.innerHTML = `
        <div class="map-tools">
          <div class="grow muted small">Positions update while people have this incident open. Accuracy drops inside buildings.</div>
          ${active() && hasAccess() ? `<button class="btn sm ${sharing ? "danger" : "primary"}" data-act="share-loc">${icon("pin", "sm")} ${sharing ? "Stop sharing" : "Share my location"}</button>` : ""}
        </div>
        ${dir ? `<div class="btn-row map-dir"><a class="btn sm" href="${esc(dir.apple)}" target="_blank" rel="noopener noreferrer">${icon("pin", "sm")} Apple Maps</a><a class="btn sm" href="${esc(dir.google)}" target="_blank" rel="noopener noreferrer">${icon("pin", "sm")} Google Maps</a></div>` : ""}
        <div class="map-wrap">
          <div id="map" role="application" aria-label="Map of crew positions"></div>
          <button type="button" class="map-expand" data-act="map-full" aria-label="Full screen map">${icon("expand")}</button>
        </div>
        <div id="map-list" class="section"></div>`;
      const el = body.querySelector("#map");
      sizeMap();
      map = "loading";
      geoTried = "";
      createMap(el).then((m) => {
        // The person may have left the map tab while it loaded.
        if (!alive || map !== "loading" || !document.body.contains(el)) { m.destroy(); return; }
        map = m;
        updateMarkers(true);
        placeIncident(true);
      }).catch(() => {
        if (map === "loading") map = null;
        el.innerHTML = `<p class="muted" style="padding:20px">${t("Map could not load.")}</p>`;
      });
      updateMarkers(false);
    } else {
      updateMarkers(false);
      placeIncident(false);
      const btn = body.querySelector('[data-act="share-loc"]');
      if (btn) {
        const sharing = watchId !== null;
        btn.className = `btn sm ${sharing ? "danger" : "primary"}`;
        btn.innerHTML = `${icon("pin", "sm")} ${sharing ? "Stop sharing" : "Share my location"}`;
      }
    }
  }

  const mapReady = () => map && map !== "loading";

  /** Red pin where the incident is: from dispatch coordinates, or found from the address. */
  async function placeIncident(fit) {
    if (!mapReady()) return;
    const inc = st.incident;
    let pt = typeof inc.lat === "number" && typeof inc.lng === "number" ? [inc.lat, inc.lng] : null;
    if (!pt && inc.address && geoTried !== inc.address) {
      geoTried = inc.address;
      pt = await geocode(inc.address);
      if (pt) {
        st.incident.lat = pt[0];
        st.incident.lng = pt[1];
        // Save it so nobody else has to look it up. Only officers can.
        if (officer()) S.api.updateIncident(incidentId, { lat: pt[0], lng: pt[1] }).catch(() => {});
      }
    }
    if (!mapReady()) return;
    if (!pt) { map.remove("__incident"); return; }
    map.upsert("__incident", { pt, kind: "incident", popup: `<b>${esc(inc.name)}</b>${inc.address ? `<br>${esc(inc.address)}` : ""}` });
    if (fit) map.fit([pt, ...st.locations.map((l) => [l.lat, l.lng])]);
  }

  function updateMarkers(fit) {
    const seen = new Set(["__incident"]);
    if (mapReady()) {
      for (const loc of st.locations) {
        const p = st.personnel.find((x) => x.user_id === loc.user_id);
        seen.add(loc.user_id);
        map.upsert(loc.user_id, {
          pt: [loc.lat, loc.lng],
          kind: "person",
          color: p ? `var(${STATUS_VAR[p.status]})` : "#9aa3b0",
          label: initials(loc.name),
          popup: `<b>${esc(loc.name)}</b><br>${esc(t(p?.status || "Not on board"))}<br><span style="color:#667">${esc(ago(loc.updated_at))}${loc.accuracy ? `, ±${Math.round(loc.accuracy)} m` : ""}</span>`,
        });
      }
      map.ids().forEach((k) => { if (!seen.has(k)) map.remove(k); });
      if (fit && st.locations.length && !(typeof st.incident.lat === "number")) map.fit(st.locations.map((l) => [l.lat, l.lng]));
    }
    const list = root.querySelector("#map-list");
    if (list) {
      const sharing = st.locations.map((l) => l.user_id);
      const notSharing = st.personnel.filter((p) => !p.user_id || !sharing.includes(p.user_id));
      list.innerHTML = `
        ${st.locations.length ? `<div class="list">${st.locations.map((l) => {
          const p = st.personnel.find((x) => x.user_id === l.user_id);
          return `<button class="row" data-act="fly" data-uid="${esc(l.user_id)}">
            <div class="avatar" style="background:${p ? `var(${STATUS_VAR[p.status]})` : "#9aa3b0"}">${esc(initials(l.name))}</div>
            <div class="grow"><div class="title">${esc(l.name)}</div><div class="meta">${esc(p?.status || "Not on board")}, ${ago(l.updated_at)}</div></div>
            ${icon("pin", "sm")}</button>`;
        }).join("")}</div>` : '<p class="muted">Nobody is sharing their location yet.</p>'}
        ${notSharing.length ? `<p class="hint" style="margin-top:10px">Not sharing: ${notSharing.map((p) => esc(p.name)).join(", ")}</p>` : ""}`;
    }
  }

  function toggleLocation(auto = false) {
    if (watchId !== null) {
      if (etaAuto) { try { localStorage.setItem(ETA_KEY, "off"); } catch { /* private mode */ } }
      stopSharing();
      paint();
      return;
    }
    if (auto !== true) etaAuto = false;
    if (!navigator.geolocation) return toast("This device can't share location.", true);
    let first = true;
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude: lat, longitude: lng, accuracy } = pos.coords;
        S.api.shareLocation(incidentId, { lat, lng, accuracy }).catch((e) => toast(friendlyError(e), true));
        if (first && mapReady()) { map.setView([lat, lng], 17); first = false; }
      },
      (err) => {
        if (watchId !== null) navigator.geolocation.clearWatch(watchId);
        watchId = null;
        toast(err.code === 1 ? "Location permission is off. Turn it on in your phone's settings." : "Couldn't get your location.", true);
        paint();
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
    );
    paint();
  }

  // ---------------- chat ----------------
  function unread() {
    const seen = lastSeen(st.incident.dept_id, incidentId);
    return st.messages.filter((m) => !m.deleted_at && new Date(m.created_at).getTime() > seen && m.user_id !== S.user.id).length;
  }

  function paintFab() {
    const el = document.getElementById("b-fab");
    if (!el) return;
    if (!active()) { el.innerHTML = ""; return; }
    const n = unread();
    el.innerHTML = chatOpen ? "" : `<button class="fab no-print" data-fab aria-label="Open chat${n ? `, ${n} unread` : ""}">${icon("chat")}${n ? `<span class="badge">${n > 9 ? "9+" : n}</span>` : ""}</button>`;
  }

  let chatUi = null;
  function openChat() {
    chatOpen = true;
    const d = document.createElement("div");
    d.className = "drawer";
    d.id = "chat-drawer";
    d.setAttribute("role", "dialog");
    d.setAttribute("aria-label", "Incident chat");
    d.innerHTML = `
      <div class="drawer-head"><div class="h3">Chat</div><span class="muted small">Everyone on this incident</span><button class="iconbtn ghost" data-close-chat aria-label="Close chat">${icon("close")}</button></div>
      <div class="drawer-body"></div>`;
    document.body.appendChild(d);
    d.querySelector("[data-close-chat]").addEventListener("click", closeChat);
    chatUi = mountChat(d.querySelector(".drawer-body"), { deptId: st.incident.dept_id, incidentId });
    paintFab();
  }

  function closeChat() {
    chatOpen = false;
    chatUi?.destroy();
    chatUi = null;
    document.getElementById("chat-drawer")?.remove();
    paintFab();
  }

  // ---------------- sheets ----------------
  function personSheet(p) {
    const self = p.user_id === S.user.id || p.member_id === S.me.id;
    const canEdit = active() && (officer() || (self && hasAccess()));
    const parOn = !!st.incident.par_started_at;
    if (!canEdit) {
      const { el, close } = openSheet({
        title: p.name,
        body: `<dl class="kv"><dt>Status</dt><dd class="c-${p.status}">${esc(p.status)}</dd><dt>Since</dt><dd>${clock(p.status_changed_at)}</dd>
          <dt>Rank</dt><dd>${esc(p.rank || "")}</dd><dt>Crew</dt><dd>${esc(p.crew || "")}</dd></dl>
          ${p.member_id && isOfficer() ? `<button class="btn block" style="margin-top:16px" data-profile>Profile and medical</button>` : ""}`,
      });
      el.querySelector("[data-profile]")?.addEventListener("click", () => { close(); openMemberProfile(p.member_id); });
      return;
    }
    const appOpts = [["", "No apparatus"], ...st.apparatus.map((a) => [a.id, a.name])];
    const { el, close } = openSheet({
      title: self ? "Your status" : p.name,
      body: `
        <div role="radiogroup" aria-label="Status">${STATUSES.map((s) => `
          <button type="button" class="option ${p.status === s ? "on" : ""}" data-status="${s}" role="radio" aria-checked="${p.status === s}">
            <span class="sw st-${s}" style="animation:none"></span>${esc(s === "IN" ? "In" : s === "OUT" ? "Out" : s === "MISSING" ? "Missing" : s)}<small>${esc(STATUS_HELP[s])}</small>
          </button>`).join("")}</div>
        ${st.apparatus.length ? `<div class="section" style="margin-top:18px">${field("Apparatus", select("apparatus_id", appOpts, p.apparatus_id || "", 'data-app'))}</div>` : ""}
        ${officer() ? `<label class="check" style="margin-top:8px"><input type="checkbox" data-noradio ${p.no_radio ? "checked" : ""}> No radio</label>` : ""}
        <div class="stack" style="margin-top:14px">
          ${parOn && !p.par_ack_at && p.status !== "OUT" ? `<button type="button" class="btn hivis block" data-ack>${self ? "I'm accounted for" : `Confirm PAR for ${esc(p.name)}`}</button>` : ""}
          ${p.member_id && isOfficer() && !self ? `<button type="button" class="btn block" data-profile>Profile and medical</button>` : ""}
          <button type="button" class="btn quiet block" data-remove>${self ? "Leave this board" : "Remove from board"}</button>
        </div>`,
    });
    const run = async (fn) => { try { await fn(); } catch (e) { toast(friendlyError(e), true); } };
    el.addEventListener("click", async (e) => {
      const s = e.target.closest("[data-status]")?.dataset.status;
      if (s) {
        if (s === "MISSING" && p.status !== "MISSING") {
          close();
          if (!(await confirmSheet({ title: `Mark ${p.name} missing?`, message: "Every device on this incident will alarm.", confirmLabel: "Mark missing", danger: true }))) return;
        } else close();
        return run(async () => {
          const r = await sendOrQueue({ kind: "status", incidentId, personnelId: p.id, status: s });
          if (r === "queued") { toast("No signal. Saved on this phone, it sends when you're back online."); load().catch(() => {}); return; }
          if (s === "MISSING") S.api.notify("missing", incidentId, p.id);
        });
      }
      if (e.target.closest("[data-ack]")) {
        close();
        return run(async () => {
          if (await sendOrQueue({ kind: "ack", incidentId, personnelId: p.id }) === "queued") { toast("No signal. Your PAR is saved on this phone and sends when you're back online."); load().catch(() => {}); }
        });
      }
      if (e.target.closest("[data-profile]")) { close(); return openMemberProfile(p.member_id); }
      if (e.target.closest("[data-remove]")) {
        close();
        if (!(await confirmSheet({ title: self ? "Leave this board?" : `Remove ${p.name}?`, message: self ? "Command will no longer see you on this incident." : "They come off the accountability board for this incident.", confirmLabel: self ? "Leave board" : "Remove", danger: true }))) return;
        return run(() => S.api.removePersonnel(p.id));
      }
    });
    el.querySelector("[data-app]")?.addEventListener("change", (e) => run(() => S.api.updatePersonnel(p.id, { apparatus_id: e.target.value || null })));
    el.querySelector("[data-noradio]")?.addEventListener("change", (e) => run(() => S.api.updatePersonnel(p.id, { no_radio: e.target.checked })));
  }

  async function addCrewSheet(maId = null) {
    if (!members.length) members = await S.api.listMembers(S.dept.id).catch(() => []);
    const onBoard = new Set(st.personnel.map((p) => p.member_id).filter(Boolean));
    const avail = members.filter((m) => !onBoard.has(m.id));
    const maOpts = [["", "Our department"], ...st.mutualAid.map((m) => [m.id, m.name])];
    const { el } = openSheet({
      title: maId ? "Add mutual aid crew" : "Add crew",
      body: `
        ${!maId && avail.length ? `
          <input class="input" placeholder="Search roster" data-search autocomplete="off" style="margin-bottom:10px">
          <div class="list" style="max-height:38dvh;overflow-y:auto" data-roster>${avail.map((m) => `
            <button type="button" class="row" data-add="${m.id}" data-name="${esc(m.name.toLowerCase())}">
              <div class="avatar" style="background:${colorFor(m.name)}">${esc(initials(m.name))}</div>
              <div class="grow"><div class="title">${esc(m.name)}</div><div class="meta">${esc([m.rank, m.crew].filter(Boolean).join(", "))}${m.user_id ? "" : ", no app"}${m.availability === "away" && (!m.away_until || m.away_until >= new Date().toISOString().slice(0, 10)) ? ` · <span class="away">${esc(m.away_until ? t("Away until {d}", { d: new Date(m.away_until + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" }) }) : t("Away"))}</span>` : ""}</div></div>
              ${icon("plus", "sm")}
            </button>`).join("")}</div>
          <p class="hint">Tap names to add them as Responding. Add as many as you need.</p>
          <div class="divider">or someone not on the roster</div>` : ""}
        <form data-manual novalidate>
          ${field("Name", input("name", "", 'placeholder="First and last name"'))}
          <div class="grid2">${field("Rank", select("rank", RANKS, "Firefighter"))}${field("Status", select("status", STATUSES.filter((s) => s !== "MISSING"), "Responding"))}</div>
          ${st.mutualAid.length ? field("Department", select("mutual_aid_id", maOpts, maId || "")) : ""}
          <label class="check"><input type="checkbox" name="no_radio"> No radio</label>
          <button class="btn primary block" style="margin-top:10px">Add to board</button>
        </form>`,
    });
    const run = async (fn, okMsg) => { try { await fn(); if (okMsg) toast(okMsg); } catch (e) { toast(friendlyError(e), true); } };
    el.querySelector("[data-search]")?.addEventListener("input", (e) => {
      const q = e.target.value.trim().toLowerCase();
      el.querySelectorAll("[data-add]").forEach((r) => { r.hidden = q && !r.dataset.name.includes(q); });
    });
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-add]");
      if (!b) return;
      b.remove();
      const m = members.find((x) => x.id === b.dataset.add);
      run(() => S.api.addPersonnel(incidentId, { member_id: m.id }), `${m.name} added.`);
    });
    el.querySelector("[data-manual]").addEventListener("submit", (e) => {
      e.preventDefault();
      const f = formData(e.target);
      if (!f.name) return toast("Enter a name.", true);
      run(() => S.api.addPersonnel(incidentId, { name: f.name, rank: f.rank, status: f.status, no_radio: f.no_radio, mutual_aid_id: f.mutual_aid_id || null }), `${f.name} added.`);
      e.target.reset();
    });
  }

  function apparatusSheet() {
    const onScene = new Set(st.apparatus.map((a) => a.name.toLowerCase()));
    const saved = (S.dept.settings?.apparatus || []).filter((u) => !onScene.has(u.name.toLowerCase()));
    const { el } = openSheet({
      title: "Add apparatus",
      body: `${saved.length ? `<div class="label">Your trucks</div>
          <div class="choice-grid" style="margin-bottom:6px">${saved.map((u, i) => `<button type="button" class="choice btn-choice" data-quick="${i}"><span>${icon("truck", "sm")} ${esc(u.name)}</span></button>`).join("")}</div>
          <p class="hint">Tap to add as Responding.</p>
          <div class="divider">or another unit</div>` : ""}
        ${field("Unit name", input("name", "", 'placeholder="e.g. Engine 1, Tanker 2"'))}
        <div class="grid2">${field("Type", select("kind", [["", "Not set"], ...APP_KINDS], ""))}${field("Status", select("status", APP_STATUSES, "Responding"))}</div>
        ${!saved.length && isOfficer() ? '<p class="hint">Save your trucks in Department and they show up here as one tap.</p>' : ""}`,
      submitLabel: "Add apparatus",
      errorText: friendlyError,
      onSubmit: async (form) => {
        const f = formData(form);
        if (!f.name) throw new Error("Give the unit a name.");
        await S.api.addApparatus(incidentId, f);
      },
    });
    el.addEventListener("click", (e) => {
      const q = e.target.closest("[data-quick]");
      if (!q) return;
      const u = saved[Number(q.dataset.quick)];
      q.remove();
      S.api.addApparatus(incidentId, { name: u.name, kind: u.kind, status: "Responding" })
        .then(() => toast(`${u.name} added.`)).catch((ex) => toast(friendlyError(ex), true));
    });
  }

  function mutualAidSheet(existing) {
    openSheet({
      title: existing ? `Edit ${existing.name}` : "Add mutual aid",
      body: `${field("Department", input("name", existing?.name || "", 'placeholder="e.g. Barry\'s Bay FD"'))}
        ${field("Status", select("status", MA_STATUSES, existing?.status || "Requested"))}
        ${field("Notes", input("notes", existing?.notes || "", 'placeholder="e.g. Tanker, ETA 15 min"'))}`,
      submitLabel: existing ? "Save" : "Add mutual aid",
      secondary: existing ? "Remove" : null,
      secondaryClass: "danger",
      onSecondary: async (close) => {
        close();
        if (!(await confirmSheet({ title: `Remove ${existing.name}?`, message: "Their personnel stay on the board.", confirmLabel: "Remove", danger: true }))) return;
        try { await S.api.removeMutualAid(existing.id); } catch (e) { toast(friendlyError(e), true); }
      },
      errorText: friendlyError,
      onSubmit: async (form) => {
        const f = formData(form);
        if (!f.name) throw new Error("Enter the department name.");
        if (existing) await S.api.updateMutualAid(existing.id, { name: f.name, status: f.status, notes: f.notes || null });
        else await S.api.addMutualAid(incidentId, f);
      },
    });
  }

  function iocancSheet() {
    const v = st.incident.iocanc || {};
    const opt = (name, opts) => select(name, ["", ...opts], v[name] || "");
    openSheet({
      title: "Arrival report (IOCANC)",
      body: `
        <p class="muted small" style="margin-bottom:14px">Fill in what you see on arrival. The radio script builds itself.</p>
        ${field("Identify", input("identify", v.identify || `${S.me.call_sign || S.me.name} on scene`, 'placeholder="e.g. Engine 1 on scene"'))}
        <div class="grid2">${field("Building", opt("building", ["Single storey residential", "Two storey residential", "Multi-unit residential", "Commercial", "Outbuilding / barn", "Vehicle", "Open area"]))}
        ${field("Conditions", opt("conditions", ["Nothing showing", "Light smoke showing", "Heavy smoke showing", "Fire showing", "Fully involved"]))}</div>
        ${field("Observations", input("observations", v.observations || "", 'placeholder="e.g. Fire on side A, second floor"'))}
        <div class="grid2">${field("Command", opt("command", ["Assuming command", "Passing command", "Transferring command"]))}
        ${field("Strategy", opt("strategy", ["Offensive", "Defensive", "Investigative", "Rescue"]))}</div>
        ${field("Command post", input("post", v.post || "", 'placeholder="e.g. Engine 1, side A"'))}
        ${field("Actions", textarea("actions", v.actions || "", 'placeholder="e.g. Interior attack, primary search"'))}
        ${field("Needs", input("needs", v.needs || "", 'placeholder="e.g. Second tanker, hydro"'))}
        <div class="mono" data-preview style="margin-top:16px;white-space:pre-wrap;font-family:var(--body);font-size:15px;color:var(--text)"></div>`,
      submitLabel: "Save and copy script",
      secondary: "Copy only",
      onSecondary: async () => { const ok = await copyText(iocancScript(formData(document.querySelector(".overlay form")))); if (ok) toast("Script copied."); },
      errorText: friendlyError,
      onOpen: (form) => {
        const prev = form.querySelector("[data-preview]");
        const upd = () => { prev.textContent = iocancScript(formData(form)) || "Your script appears here."; };
        form.addEventListener("input", upd);
        form.addEventListener("change", upd);
        upd();
      },
      onSubmit: async (form) => {
        const f = formData(form);
        await S.api.updateIncident(incidentId, { iocanc: f });
        await S.api.logNote(incidentId, `Arrival report: ${iocancScript(f)}`.slice(0, 1000)).catch(() => {});
        if (await copyText(iocancScript(f))) toast("Saved and copied.");
      },
    });
  }

  function menuSheet() {
    const inc = st.incident;
    const scanner = S.dept.scanner_url;
    const playing = scannerAudio && !scannerAudio.paused;
    const items = [];
    if (active()) items.push(["share", icon("share"), "Share this incident", "Send crew a link straight to this board"]);
    if (directions(inc)) items.push(["directions", icon("pin"), "Directions", "Apple Maps or Google Maps"]);
    if (scanner) items.push(["scanner", icon(playing ? "stop" : "radio"), playing ? "Stop scanner" : "Listen to scanner", S.dept.scanner_label || "Live audio feed"]);
    if (active() && officer()) items.push(["iocanc", icon("radio"), "Arrival report (IOCANC)", inc.iocanc ? "Saved, tap to edit" : "Build the radio script"]);
    if (active() && officer()) items.push(["edit", icon("log"), "Edit incident details", "Name, address, call type"]);
    if (isOfficer()) items.push(["eoc", icon("log"), "End-of-call report", inc.report?.status === "complete" ? "Complete" : "Times filled in from the board"]);
    items.push(["download", icon("download"), "Download report", "Text file with the full log"]);
    const sun = document.documentElement.dataset.theme === "sun";
    items.push(["theme", icon(sun ? "moon" : "sun"), sun ? "Night screen" : "Sunlight screen", sun ? "Dark, for night calls" : "High contrast, for daylight"]);
    if (active() && isOfficer()) items.push(["close-inc", icon("check"), "Close incident", "Ends the board for everyone"]);
    const { el, close } = openSheet({
      title: "Incident",
      body: `<div class="list">${items.map(([k, ic, t, m]) => `<button class="row" data-k="${k}">${ic}<div class="grow"><div class="title">${t}</div><div class="meta">${esc(m)}</div></div></button>`).join("")}</div>`,
    });
    el.addEventListener("click", (e) => {
      const k = e.target.closest("[data-k]")?.dataset.k;
      if (!k) return;
      close();
      handlers[k]?.();
    });
  }

  const handlers = {
    share: async () => {
      const url = `${CONFIG.APP_URL}/#/incident/${incidentId}`;
      const text = `${st.incident.name}${st.incident.address ? `, ${st.incident.address}` : ""}. Join the board: ${url}`;
      if (navigator.share) { try { await navigator.share({ title: st.incident.name, text, url }); return; } catch { /* cancelled */ } }
      if (await copyText(text)) toast("Link copied. Paste it in your group chat.");
    },
    scanner: () => {
      if (!scannerAudio) { scannerAudio = new Audio(); scannerAudio.preload = "none"; }
      if (!scannerAudio.paused) { scannerAudio.pause(); toast("Scanner stopped."); return; }
      scannerAudio.src = S.dept.scanner_url;
      scannerAudio.play().then(() => toast(`Playing ${S.dept.scanner_label || "scanner"}.`)).catch(() => toast("That stream couldn't be played. Check the address in Department.", true));
    },
    iocanc: iocancSheet,
    directions: () => {
      const d = directions(st.incident);
      if (!d) return;
      openSheet({
        title: "Directions",
        body: `<p class="muted small" style="margin-bottom:12px">${esc(st.incident.address || "")}</p>
          <div class="stack"><a class="btn block" href="${esc(d.apple)}" target="_blank" rel="noopener noreferrer">Apple Maps</a>
          <a class="btn block" href="${esc(d.google)}" target="_blank" rel="noopener noreferrer">Google Maps</a></div>`,
      });
    },
    theme: () => setTheme(document.documentElement.dataset.theme === "sun" ? "dark" : "sun"),
    edit: () => openSheet({
      title: "Edit incident",
      body: `${field("Incident name", input("name", st.incident.name))}${field("Address", input("address", st.incident.address || "", 'placeholder="Start typing an address" autocomplete="off"'))}<input type="hidden" name="lat"><input type="hidden" name="lng">${field("Call type", input("call_type", st.incident.call_type || ""))}`,
      errorText: friendlyError,
      onOpen: (form) => addressPicker(form.querySelector('[name="address"]'), { latEl: form.querySelector('[name="lat"]'), lngEl: form.querySelector('[name="lng"]') }),
      onSubmit: async (form) => {
        const f = formData(form);
        if (!f.name) throw new Error("Name can't be empty.");
        const moved = (f.address || null) !== (st.incident.address || null);
        const pt = f.lat && f.lng && Number.isFinite(Number(f.lat)) && Number.isFinite(Number(f.lng)) ? { lat: Number(f.lat), lng: Number(f.lng) } : null;
        await S.api.updateIncident(incidentId, { name: f.name, address: f.address || null, call_type: f.call_type || null, ...(pt ? pt : moved ? { lat: null, lng: null } : {}) });
        if (pt) { st.incident.lat = pt.lat; st.incident.lng = pt.lng; geoTried = ""; }
        else if (moved) { st.incident.lat = null; st.incident.lng = null; geoTried = ""; if (mapReady()) map.remove("__incident"); }
        reload();
      },
    }),
    download: () => download(`${slug(st.incident.name)}-${st.incident.started_at.slice(0, 10)}.txt`, reportText()),
    eoc: () => { location.hash = `#/incident/${incidentId}/report`; },
    "close-inc": async () => {
      const inN = st.personnel.filter((p) => ["IN", "MISSING"].includes(p.status)).length;
      if (!(await confirmSheet({
        title: "Close this incident?",
        message: inN ? `${inN} ${inN === 1 ? "person is" : "people are"} still In or Missing. Closing ends the board for everyone and saves the report.` : "This ends the board for everyone and saves the report to history.",
        confirmLabel: "Close incident", danger: !!inN,
      }))) return;
      try {
        await S.api.closeIncident(incidentId);
        S.api.notify("closed", incidentId);
        if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
        tab = "log";
        closeChat();
        await load();
        toast("Incident closed. Report saved.");
      } catch (e) { toast(friendlyError(e), true); }
    },
  };

  // ---------------- events ----------------
  const offClicks = bindActions(root, {
    tab: (b) => { setMapFull(false); tab = b.dataset.tab; sessionStorage.setItem("fgb_board_tab", tab); window.scrollTo(0, 0); paint(); },
    filter: (b) => { filter = filter === b.dataset.s ? null : b.dataset.s; tab = "crew"; paint(); },
    menu: menuSheet,
    person: (b) => { const p = st.personnel.find((x) => x.id === b.dataset.id); if (p) personSheet(p); },
    join: async () => { try { await S.api.joinIncident(incidentId); toast("You're on the board as Responding."); reload(); } catch (e) { toast(friendlyError(e), true); } },
    "ack-me": async () => {
      const me = myRow(); if (!me) return;
      try {
        if (await sendOrQueue({ kind: "ack", incidentId, personnelId: me.id }) === "queued") toast("No signal. Your PAR is saved on this phone and sends when you're back online.");
        else toast("You're accounted for.");
      } catch (e) { toast(friendlyError(e), true); }
      reload();
    },
    "start-par": async () => {
      if (!(await confirmSheet({ title: "Call PAR?", message: "Every phone on this incident gets the PAR banner. Crew confirm with one tap. Call it on the radio as usual.", confirmLabel: "Call PAR" }))) return;
      iCalledPar = true;
      try { await S.api.startPar(incidentId); S.api.notify("par", incidentId); } catch (e) { iCalledPar = false; toast(friendlyError(e), true); }
      reload();
    },
    "end-par": async () => {
      const pool = st.personnel.filter((p) => p.status !== "OUT");
      const missing = pool.filter((p) => !p.par_ack_at).map((p) => p.name);
      if (missing.length && !(await confirmSheet({ title: "Close PAR?", message: `Not confirmed: ${missing.join(", ")}. Make sure they're accounted for on the radio.`, confirmLabel: "Close PAR" }))) return;
      try { await S.api.endPar(incidentId); toast("PAR closed."); } catch (e) { toast(friendlyError(e), true); }
      reload();
    },
    "add-crew": (b) => addCrewSheet(b.dataset.ma || null),
    "add-app": apparatusSheet,
    "del-app": async (b) => {
      const a = st.apparatus.find((x) => x.id === b.dataset.id);
      if (!(await confirmSheet({ title: `Remove ${a.name}?`, message: "Crew assigned to it stay on the board, unassigned.", confirmLabel: "Remove", danger: true }))) return;
      try { await S.api.removeApparatus(a.id); } catch (e) { toast(friendlyError(e), true); }
    },
    "on-truck": async (b) => { const me = myRow(); if (!me) return toast("Join the board first.", true); try { await S.api.updatePersonnel(me.id, { apparatus_id: b.dataset.id }); } catch (e) { toast(friendlyError(e), true); } },
    "add-ma": () => mutualAidSheet(null),
    "edit-ma": (b) => mutualAidSheet(st.mutualAid.find((x) => x.id === b.dataset.id)),
    note: () => openSheet({
      title: "Add note to log",
      body: field("Note", textarea("message", "", 'maxlength="900" placeholder="e.g. Hydro called, ETA 30 min"')),
      submitLabel: "Add note",
      errorText: friendlyError,
      onSubmit: async (form) => { const { message } = formData(form); if (!message) throw new Error("Write something first."); await S.api.logNote(incidentId, message); },
    }),
    "share-loc": toggleLocation,
    "map-full": () => setMapFull(!root.querySelector(".map-wrap")?.classList.contains("full")),
    fly: (b) => { if (mapReady()) { map.focus(b.dataset.uid, 18); window.scrollTo({ top: 0, behavior: "smooth" }); } },
    download: () => handlers.download(),
    print: () => window.print(),
  });
  const onChange = (e) => {
    const t = e.target.closest("[data-change]");
    if (!t) return;
    const fn = t.dataset.change === "app-status" ? S.api.updateApparatus : S.api.updateMutualAid;
    fn(t.dataset.id, { status: t.value }).catch((ex) => { toast(friendlyError(ex), true); reload(); });
  };
  root.addEventListener("change", onChange);
  const fabEl = document.getElementById("b-fab");
  const onFab = (e) => { if (e.target.closest("[data-fab]")) openChat(); };
  window.addEventListener("fgb:chat-seen", paintFab);

  fabEl.addEventListener("click", onFab);

  // Live clocks, refreshed in place.
  const tick = setInterval(() => {
    root.querySelectorAll("[data-since]").forEach((el) => { el.textContent = elapsed(el.dataset.since); });
    root.querySelectorAll("[data-stopwatch]").forEach((el) => { el.textContent = stopwatch(el.dataset.stopwatch); });
    const c = root.querySelector("[data-clock]");
    if (c) c.firstChild.textContent = elapsed(c.dataset.clock);
  }, 1000);

  // Live updates, with a safety net: if the live connection isn't up, check every 5 seconds instead.
  let live = false;
  const unsub = S.api.subscribeIncident(incidentId, (table, payload) => {
    if (table === "_status") { live = payload === "SUBSCRIBED"; if (live && st) reload(); return; }
    reload();
  });
  const poll = setInterval(() => { if (!live && !S.api.isDemo && document.visibilityState === "visible") reload(); }, 5000);
  const onVis = () => { if (document.visibilityState === "visible") reload(); };
  document.addEventListener("visibilitychange", onVis);
  const onOnline = () => reload();
  window.addEventListener("online", onOnline);
  window.addEventListener("fgb:changed", reload);

  load().catch((e) => {
    root.querySelector("#b-body").innerHTML = `<div class="empty"><div class="h3">Couldn't open this incident</div><p>${esc(friendlyError(e))}</p><a class="btn" href="#/">Back to incidents</a></div>`;
  });

  // ---------------- report text ----------------
  function reportText() {
    const inc = st.incident;
    const lines = [];
    lines.push(`${S.dept.name.toUpperCase()}`, "INCIDENT REPORT", "".padEnd(48, "="), "");
    lines.push(`Incident:  ${inc.name}`);
    if (inc.address) lines.push(`Address:   ${inc.address}`);
    if (inc.call_type) lines.push(`Call type: ${inc.call_type}`);
    lines.push(`Started:   ${dateTime(inc.started_at)}`);
    lines.push(`Closed:    ${inc.closed_at ? dateTime(inc.closed_at) : "Still active"}`);
    lines.push(`Duration:  ${elapsed(inc.started_at, inc.closed_at || Date.now())}`, "");
    if (inc.iocanc) lines.push("ARRIVAL REPORT", iocancScript(inc.iocanc), "");
    lines.push("PERSONNEL", "".padEnd(48, "-"));
    st.personnel.forEach((p) => lines.push(`${p.name.padEnd(26)} ${String(p.status).padEnd(11)} ${[p.rank, p.crew].filter(Boolean).join(", ")}${p.no_radio ? " (no radio)" : ""}`));
    lines.push("", "APPARATUS", "".padEnd(48, "-"));
    st.apparatus.forEach((a) => lines.push(`${a.name.padEnd(26)} ${a.status}  Crew: ${st.personnel.filter((p) => p.apparatus_id === a.id).map((p) => p.name).join(", ") || "none"}`));
    if (!st.apparatus.length) lines.push("None");
    lines.push("", "MUTUAL AID", "".padEnd(48, "-"));
    st.mutualAid.forEach((m) => lines.push(`${m.name.padEnd(26)} ${m.status}${m.notes ? `  ${m.notes}` : ""}`));
    if (!st.mutualAid.length) lines.push("None");
    lines.push("", "ACTIVITY LOG", "".padEnd(48, "-"));
    [...st.events].reverse().forEach((e) => lines.push(`${clock(e.at)}  ${e.message}${e.actor && !e.message.includes(e.actor) ? `  (${e.actor})` : ""}`));
    if (st.messages.length) {
      lines.push("", "CHAT", "".padEnd(48, "-"));
      st.messages.forEach((m) => lines.push(`${clock(m.created_at)}  ${m.sender}: ${m.body}`));
    }
    lines.push("", `Generated ${dateTime(Date.now())} by Fire Ground Board`);
    return lines.join("\n");
  }

  return () => {
    alive = false;
    document.documentElement.classList.remove("map-open");
    window.removeEventListener("resize", onResize);
    releaseScreen();
    offClicks();
    root.removeEventListener("change", onChange);
    fabEl?.removeEventListener("click", onFab);
    clearInterval(tick);
    clearInterval(poll);
    unsub();
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("fgb:changed", reload);
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); S.api.stopLocation(incidentId, S.user.id).catch(() => {}); }
    if (mapReady()) map.destroy();
    map = null;
    chatUi?.destroy();
    document.getElementById("chat-drawer")?.remove();
    document.getElementById("b-fab")?.remove();
    window.removeEventListener("fgb:chat-seen", paintFab);
  };
}

export function iocancScript(v) {
  if (!v) return "";
  const parts = [];
  if (v.identify) parts.push(v.identify);
  if (v.building) parts.push(t(v.building));
  if (v.conditions) parts.push(t(v.conditions));
  if (v.observations) parts.push(v.observations);
  if (v.command) parts.push(`${t(v.command)}${v.post ? t(", command post {x}", { x: v.post }) : ""}`);
  else if (v.post) parts.push(t("Command post {x}", { x: v.post }));
  if (v.strategy) parts.push(t("{s} strategy", { s: t(v.strategy) }));
  if (v.actions) parts.push(v.actions);
  if (v.needs) parts.push(t("Requesting {x}", { x: v.needs }));
  return parts.map((p) => p.trim().replace(/[.\s]+$/, "")).filter(Boolean).join(". ") + (parts.length ? "." : "");
}
