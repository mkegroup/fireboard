import { CONFIG, HAS_BACKEND, IS_NATIVE } from "./config.js";
import { startOutbox, pending as outboxPending, isNetError } from "./outbox.js";
import { createApi } from "./api.js";
import { createDemoApi } from "./demo.js";
import { initTrack, track, firstTouch } from "./track.js";
import { guideView } from "./guide.js";
import { setupView, setupDone } from "./setup.js";
import { startTour } from "./tour.js";
import { S, RANKS, CREWS, CALL_TYPES, APP_KINDS, SMS_CONSENT, isOfficer, isOwner, hasAccess, planLabel, go } from "./state.js";
import { esc, initials, colorFor, dateTime, dateLabel, elapsed, ago, daysUntil, download, csv, todayISO, formData, copyText, friendlyError, applyTheme, getTheme, setTheme, soundOn, setSound, alertTone } from "./util.js";
import { icon, toast, openSheet, confirmSheet, field, input, select, textarea } from "./ui.js";
import { boardView } from "./board.js";
import { startPush, stopPush, pushState, askForPush, settleViewport, webOk } from "./native.js";
import { recordsView, openMemberProfile } from "./records.js";
import { connectionsView } from "./connections.js";
import { mountChat, lastSeen } from "./chat.js";
import { adminView } from "./admin.js";
import { reportsView, reportView, myRecordHtml, referralHtml, isAway } from "./reports.js";
import { openImport } from "./importer.js";
import { bestDirections, addressPicker } from "./maps.js";
import { getLocale, getLang, setLang, LANGS, startTranslating, t } from "./i18n.js";

const root = document.getElementById("root");

// Never run inside someone else's page (clickjacking). GitHub Pages can't send
// a frame-ancestors header, so this is done here.
if (window.top !== window.self) {
  document.documentElement.innerHTML = "";
  try { window.top.location = window.self.location.href; } catch { /* blocked */ }
  throw new Error("framed");
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-reload]")) location.reload();
  if (e.target.closest("[data-global=switch]")) { e.preventDefault(); switchDeptSheet(); }
});

if ("serviceWorker" in navigator && location.protocol === "https:") {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  // Tapping a call alert when the board is already open.
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "open" && typeof e.data.url === "string") {
      const u = new URL(e.data.url, location.href);
      if (u.origin === location.origin) location.hash = u.hash || "#/";
    }
  });
}
let cleanup = null;
let pendingJoinCode = null;

// ============================================================
// Boot
// ============================================================
async function boot() {
  settleViewport();
  applyTheme();
  startTranslating();
  const params = new URLSearchParams(location.search);
  initTrack(params);
  const joinMatch = location.hash.match(/^#\/join\/([A-Za-z0-9]{4,10})/);
  if (joinMatch) pendingJoinCode = joinMatch[1].toUpperCase();
  if (params.get("join")) pendingJoinCode = params.get("join").toUpperCase();
  // A personal invite link texted by an officer (?invite=TOKEN). Kept until the person signs in.
  if (/^[a-z0-9]{8,32}$/.test(params.get("invite") || "")) { try { localStorage.setItem("fgb_invite", params.get("invite")); } catch { /* private mode */ } track("invite_link", "opened a text invite"); }
  // Referral links (?ref=CODE) are kept until a department is made with them.
  // Kept under its own key: fgb_ref belongs to email tracking (track.js).
  if (/^[A-Za-z0-9]{6,10}$/.test(params.get("ref") || "")) { try { localStorage.setItem("fgb_referral", params.get("ref").toUpperCase()); } catch { /* private mode */ } track("ref", params.get("ref")); }
  // Keep the invite code through the confirm-your-email step, which reloads the app.
  try {
    if (pendingJoinCode) localStorage.setItem("fgb_join", pendingJoinCode);
    else pendingJoinCode = localStorage.getItem("fgb_join");
  } catch { /* private mode */ }

  // ?video (from emails and posts) opens the full walkthrough over whatever screen loads.
  if (params.has("video")) setTimeout(() => { track("video_link", "opened the walkthrough from a link"); watchVideo(); }, 1200);
  const wantDemo = params.has("demo") || sessionStorage.getItem("fgb_demo") === "1";
  if (wantDemo || !HAS_BACKEND) {
    if (wantDemo) return startDemo();
    return renderAuth("email");
  }

  S.api = createApi();
  startOutbox();
  S.api.onAuth(async (event, session) => {
    if (event === "PASSWORD_RECOVERY") return renderNewPassword();
    if (event === "SIGNED_OUT") { stationOff?.(); stationOff = null; S.user = null; S.dept = null; S.me = null; return renderAuth("email"); }
    if (event === "SIGNED_IN") clearPending();
    if (event === "SIGNED_IN" && session && !S.user) { S.user = session.user; await afterSignIn(); }
  });
  const session = await S.api.getSession();
  if (!session) return renderAuth(pendingCode() ? "code" : "email");
  S.user = session.user;
  await afterSignIn();

  if (params.get("billing")) {
    const b = params.get("billing");
    if (b === "success") toast("You're all set. Your plan is saved.");
    if (b === "cancel") toast("Checkout closed. Nothing was charged.");
    history.replaceState(null, "", location.pathname + (IS_NATIVE ? location.hash : "#/plan"));
    route();
    // Stripe tells us about the new plan a few seconds later.
    [2500, 8000, 20000].forEach((ms) => setTimeout(refreshDept, ms));
  }
}

async function startDemo() {
  sessionStorage.setItem("fgb_demo", "1");
  document.documentElement.classList.add("is-demo");
  S.api = createDemoApi();
  track("demo", "opened the demo");
  for (const [m, ev, what] of [["startIncident", "demo_incident", "started an incident"], ["startPar", "demo_par", "ran a PAR"],
    ["sendChat", "demo_chat", "used incident chat"], ["addApparatus", "demo_apparatus", "added apparatus"], ["addRosterEntry", "demo_roster", "added someone to the roster"]]) {
    const f = S.api[m];
    if (f) S.api[m] = (...a) => { track(ev, what); return f.apply(S.api, a); };
  }
  const up = S.api.updatePersonnel;
  if (up) S.api.updatePersonnel = (pid, patch) => { if (String(patch?.status || "").toUpperCase() === "MISSING") track("demo_missing", "set off a Missing alarm"); return up.apply(S.api, [pid, patch]); };
  const session = await S.api.getSession();
  S.user = session.user;
  await afterSignIn();
  let seen = false;
  try { seen = sessionStorage.getItem("fgb_tour_seen") === "1"; } catch { /* private mode */ }
  if (!seen) setTimeout(runTour, 700);
}

function runTour() {
  try { sessionStorage.setItem("fgb_tour_seen", "1"); } catch { /* private mode */ }
  if (!/^#\/?$/.test(location.hash || "#/")) go("#/");
  startTour({
    onEvent: (e) => track(e, e === "tour_trial" ? "tapped Start my free trial in the tour" : e === "tour_done" ? "finished the demo tour" : e === "tour_skipped" ? "skipped the demo tour" : "demo tour step"),
    onFinish: (how) => { if (how === "trial") exitDemo(true); },
  });
}

// Chapter start times (seconds) per language. Names are already in each language.
const WALK_CHAPTERS = {"en": [["Start a call", 2.8], ["The board", 30.4], ["PAR and Missing", 63.8], ["Trucks and mutual aid", 101.0], ["Map", 116.6], ["Log and chat", 126.7], ["Close the call", 142.5], ["End-of-call report", 158.6], ["Station chat", 181.3], ["Records", 189.3], ["Reports", 213.8], ["Department", 236.3], ["Your page", 255.1]], "fr": [["Lancer un appel", 2.8], ["Le tableau", 33.6], ["PAR et Manquant", 67.3], ["Camions et entraide", 105.3], ["Carte", 122.2], ["Journal et clavardage", 133.2], ["Fermer l'appel", 149.7], ["Rapport de fin d'appel", 167.0], ["Clavardage de caserne", 190.3], ["Registres", 199.2], ["Rapports", 226.7], ["Service", 251.6], ["Votre page", 275.1]], "es": [["Iniciar una llamada", 2.8], ["El tablero", 31.9], ["PAR y Perdido", 67.7], ["Unidades y ayuda mutua", 108.0], ["Mapa", 126.5], ["Registro y chat", 136.9], ["Cerrar la llamada", 153.3], ["Informe de fin de llamada", 170.4], ["Chat de la estación", 194.1], ["Registros", 203.3], ["Informes", 231.5], ["Departamento", 257.1], ["Su página", 279.9]]};

function watchVideo() {
  // The iPhone app streams it from the site so the 60 MB file isn't bundled into the app.
  const base = IS_NATIVE ? "https://fire.mkegroup.ca/" : "";
  const lang = WALK_CHAPTERS[getLang()] ? getLang() : "en";
  openSheet({
    title: t("Full walkthrough"),
    body: `<video class="walkthrough" src="${base}assets/demo/fgb-walkthrough-${lang}.mp4" poster="${base}assets/demo/fgb-walkthrough-${lang}.jpg" controls autoplay playsinline preload="metadata"></video>
      <div class="label" style="margin-top:14px">${esc(t("Jump to a chapter"))}</div>
      <div class="choice-grid walk-chapters">${WALK_CHAPTERS[lang].map(([n, s], i) => `<button type="button" class="btn sm" data-seek="${s}" data-notr>${i + 1}. ${esc(n)}</button>`).join("")}</div>
      ${S.api?.isDemo || S.user ? "" : `<button class="btn hivis block" style="margin-top:14px" data-try>Try it yourself</button>`}`,
    onOpen: (el, close) => {
      const v = el.querySelector("video");
      el.querySelectorAll("[data-seek]").forEach((b) => b.addEventListener("click", () => { v.currentTime = Number(b.dataset.seek); v.play().catch(() => {}); v.scrollIntoView({ block: "nearest" }); }));
      el.querySelector("[data-try]")?.addEventListener("click", () => { close(); startDemo(); });
    },
  });
}

// start: they want to sign up, so the email box is ready when the sign-in page loads.
// A plan picked in the demo. Kept for a day so the person can set up their department and land back on checkout.
const BUY = "fgb_buy";
function saveBuy(plan, seats) { try { localStorage.setItem(BUY, JSON.stringify({ plan, seats, at: Date.now() })); } catch { /* private mode */ } }
function peekBuy() {
  try {
    const b = JSON.parse(localStorage.getItem(BUY) || "null");
    if (!b || Date.now() - b.at > 24 * 3600 * 1000) { localStorage.removeItem(BUY); return null; }
    return b;
  } catch { return null; }
}
function takeBuy() { const b = peekBuy(); try { localStorage.removeItem(BUY); } catch { /* private mode */ } return b; }

function exitDemo(start = false) {
  sessionStorage.removeItem("fgb_demo");
  if (start) { try { sessionStorage.setItem("fgb_start", "1"); } catch { /* private mode */ } }
  location.href = location.pathname;
}

async function afterSignIn() {
  root.innerHTML = '<div class="spinner"></div>';
  // Two-step sign-in: with it on, nothing loads until the app code is entered.
  if (!S.api.isDemo && S.api.mfaState) {
    const m = await S.api.mfaState().catch(() => null);
    if (m?.needed) return renderMfaCheck(m.factorId);
    S.mfaOn = !!m?.on;
  }
  try {
    S.memberships = await S.api.myDepartments(S.user.id);
    try { localStorage.setItem(`fgb_mships_${S.user.id}`, JSON.stringify(S.memberships)); } catch { /* full */ }
  } catch (e) {
    // No signal: open with the department as it was last time, so the board still works offline.
    const saved = (() => { try { return JSON.parse(localStorage.getItem(`fgb_mships_${S.user.id}`) || "null"); } catch { return null; } })();
    if (saved?.length && isNetError(e)) { S.memberships = saved; showOffline(); return afterSignInRest(); }
    root.innerHTML = `<div class="wrap empty" style="padding-top:80px"><div class="h3">Could not load your department</div><p>${esc(friendlyError(e))}</p><button class="btn" data-reload>Try again</button></div>`;
    return;
  }
  return afterSignInRest();
}
async function afterSignInRest() {
  const invite = (() => { try { return localStorage.getItem("fgb_invite"); } catch { return null; } })();
  if (invite && !S.api.isDemo) {
    try { localStorage.removeItem("fgb_invite"); } catch { /* private mode */ }
    const deptId = await S.api.claimInvite(invite).catch(() => null);
    if (deptId) {
      localStorage.setItem("fgb_dept", deptId);
      S.memberships = await S.api.myDepartments(S.user.id).catch(() => S.memberships);
      track("invite_joined", "joined from a text invite");
      if (!location.hash || location.hash === "#/") location.hash = "#/welcome";
    } else if (!S.memberships.length) {
      toast("That invite link has already been used. Ask your chief for the department code.", true);
    }
  }
  if (pendingJoinCode) {
    const already = S.memberships.find((m) => m.dept.invite_code === pendingJoinCode);
    if (!already) return renderOnboarding(pendingJoinCode);
    localStorage.setItem("fgb_dept", already.dept.id);
    clearJoinCode();
  }
  S.isAdmin = await S.api.isPlatformAdmin().catch(() => false);
  if (!S.api.isDemo) {
    S.api.sweepAlerts(); // sends any waiting owner's alerts (new sign-ups and the like)
    S.api.setLanguage(S.user.id, getLang()).catch(() => {});
    S.api.setBeforeSignOut(stopPush);
    startPush({
      save: (t) => S.api.registerPushDevice(t),
      remove: (t) => S.api.unregisterPushDevice(t),
      saveWeb: (sub) => S.api.registerWebPush(sub),
      removeWeb: (endpoint) => S.api.unregisterWebPush(endpoint),
      openIncident: (id) => go(`#/incident/${id}`),
      openChat: (incidentId) => go(incidentId ? `#/incident/${incidentId}?chat=1` : "#/chat"),
      openAdmin: () => go("#/admin"),
    });
  }
  if (!S.memberships.length) {
    if (S.isAdmin && location.hash.startsWith("#/admin")) { cleanup = adminView(root); return; }
    return renderOnboarding();
  }
  const saved = localStorage.getItem("fgb_dept");
  const pick = S.memberships.find((m) => m.dept.id === saved) || S.memberships[0];
  setDept(pick);
  if (/^#\/join\//.test(location.hash) || !location.hash) location.replace("#/");
  route();
  if (S.dept) S.api.touchActive(S.dept.id);
  checkActivated().catch(() => {});
}

// Phones keep the app open for days, so coming back to it counts as being active too (the server limits this to hourly).
let lastTouch = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !S.dept || S.api?.isDemo || Date.now() - lastTouch < 30 * 60 * 1000) return;
  lastTouch = Date.now();
  S.api.touchActive(S.dept.id);
});

// Save where the new department's owner first came from (ad, search, post) so Admin can show what works.
async function saveSource(extra = {}) {
  const src = firstTouch();
  if (!S.dept || S.api.isDemo || (!src && !extra.phone)) return;
  const profile = { ...(S.dept.settings?.profile || {}), ...(src ? { source: src } : {}), ...(extra.phone ? { phone: extra.phone.slice(0, 30) } : {}) };
  await S.api.updateDepartment(S.dept.id, { settings: { ...(S.dept.settings || {}), profile } }).catch(() => {});
  S.dept.settings = { ...(S.dept.settings || {}), profile };
}

// A department counts as active once 3 or more people use the app and a call has been on the board.
// Marked once, and sent to the ad pixel on the website so ads can aim for real users, not sign-ups.
async function checkActivated() {
  const d = S.dept;
  if (!d || S.api.isDemo || !isOfficer() || d.settings?.activated_at || (d.seat_count || 0) < 3) return;
  const calls = await S.api.listIncidents(d.id, { limit: 1 }).catch(() => []);
  if (!calls.length) return;
  const settings = { ...(d.settings || {}), activated_at: new Date().toISOString() };
  await S.api.updateDepartment(d.id, { settings });
  d.settings = settings;
  track("activated", d.name);
}

function clearJoinCode() {
  pendingJoinCode = null;
  try { localStorage.removeItem("fgb_join"); } catch { /* private mode */ }
}

function setDept(m) {
  const changed = S.dept?.id !== m.dept.id;
  S.dept = m.dept;
  S.me = m.member;
  localStorage.setItem("fgb_dept", m.dept.id);
  if (changed) watchStation();
}

// ---------------- station chat unread dot ----------------
let stationOff = null;
function watchStation() {
  stationOff?.();
  stationOff = null;
  S.stationLast = 0;
  if (!S.dept || !S.api?.subscribeStation) return;
  const deptId = S.dept.id;
  const saw = (m) => {
    if (!m || m.user_id === S.user?.id || S.dept?.id !== deptId) return;
    S.stationLast = Math.max(S.stationLast || 0, Date.parse(m.created_at));
    paintChatDot();
  };
  S.api.lastStationMessage(deptId).then(saw).catch(() => {});
  stationOff = S.api.subscribeStation(deptId, saw);
}
const chatUnread = () => !!S.dept && (S.stationLast || 0) > lastSeen(S.dept.id, null);
function paintChatDot() {
  const on = chatUnread() && !location.hash.startsWith("#/chat");
  document.querySelectorAll('[data-nav="chat"]').forEach((a) => {
    a.querySelector(".nav-dot")?.remove();
    if (on) a.insertAdjacentHTML("beforeend", '<i class="nav-dot" aria-label="New messages"></i>');
  });
}
window.addEventListener("fgb:chat-seen", paintChatDot);

export async function refreshDept() {
  if (!S.dept) return;
  try {
    const before = JSON.stringify([S.dept, S.me, S.memberships.length]);
    S.memberships = await S.api.myDepartments(S.user.id);
    const m = S.memberships.find((x) => x.dept.id === S.dept.id);
    if (m) setDept(m);
    else if (S.memberships[0]) setDept(S.memberships[0]);
    else return renderOnboarding();
    // Only redraw when something actually changed, so the page doesn't jump.
    if (JSON.stringify([S.dept, S.me, S.memberships.length]) !== before) S.rerender();
  } catch { /* keep current */ }
}

// ============================================================
// Router
// ============================================================
function route() {
  // A sheet left open shouldn't follow you to another screen.
  document.querySelectorAll(".overlay [data-close]").forEach((b) => b.click());
  if (S.user && S.isAdmin && (location.hash || "").startsWith("#/admin")) {
    if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
    window.scrollTo(0, 0);
    cleanup = adminView(root);
    return;
  }
  if (!S.user || !S.dept) return;
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  window.scrollTo(0, 0);
  const h = location.hash || "#/";
  if (h.startsWith("#/plan")) track("plan", "looked at plans and pricing");
  let m;
  if ((m = h.match(/^#\/incident\/([\w-]+)\/report/))) cleanup = reportView(root, m[1]);
  else if ((m = h.match(/^#\/incident\/([\w-]+)/))) cleanup = boardView(root, m[1]);
  else if (h.startsWith("#/reports")) cleanup = isOfficer() ? reportsView(root) : (go("#/"), null);
  else if ((m = h.match(/^#\/records(?:\/(\w+))?/))) cleanup = recordsView(root, m[1] || "roster");
  else if (h.startsWith("#/dept")) cleanup = deptView();
  else if (h.startsWith("#/me")) cleanup = meView();
  else if (h.startsWith("#/plan") && !IS_NATIVE) cleanup = planView();
  else if (h.startsWith("#/connections")) cleanup = connectionsView(root);
  else if (h.startsWith("#/chat")) cleanup = stationChatView();
  else if (h.startsWith("#/guide")) cleanup = guideView(root);
  else if (h.startsWith("#/setup")) cleanup = setupView(root, "chief");
  else if (h.startsWith("#/welcome")) cleanup = setupView(root, "crew");
  else if (!S.api.isDemo && !IS_NATIVE && isOwner() && peekBuy()) { location.replace("#/plan"); return; }
  else if (setupPending()) { location.replace("#/setup"); return; }
  else cleanup = homeView();
}
// A new department's owner lands back in guided setup each time they open the app, until the setup is
// finished or their crew starts joining. "I'll finish later" holds it off until the app is opened again.
function setupPending() {
  if (S.api.isDemo || !isOwner() || setupDone()) return false;
  if ((S.dept.seat_count || 0) > 1) return false;
  try { return sessionStorage.getItem(`fgb_setup_later_${S.dept.id}`) !== "1"; } catch { return false; }
}
S.rerender = route;
window.addEventListener("hashchange", route);
window.addEventListener("online", () => { S.online = true; document.querySelector(".offline-strip")?.remove(); });
window.addEventListener("offline", () => { S.online = false; showOffline(); });
function refreshOutboxStrip() {
  const el = document.querySelector(".offline-strip"), n = outboxPending();
  if (el && n) el.textContent = `No signal. ${n === 1 ? "1 change is" : `${n} changes are`} saved on this phone and will send when you're back online.`;
}
function showOffline() {
  if (document.querySelector(".offline-strip")) return;
  const d = document.createElement("div");
  d.className = "offline-strip";
  d.textContent = "No signal. Status changes and PAR taps save on this phone and send when you're back online.";
  document.body.prepend(d);
  refreshOutboxStrip();
}

// ============================================================
// Shared chrome
// ============================================================
export function logo(cls = "") {
  return `<span class="logo ${cls}" role="img" aria-label="Fire Ground Board"><img class="logo-on-dark" src="img/logo-dark.png" alt="" width="900" height="301"><img class="logo-on-light" src="img/logo.png" alt="" width="900" height="301"></span>`;
}

export function money(n) {
  const v = Math.round(Number(n) * 100) / 100;
  const cents = Math.round(v * 100) % 100 !== 0;
  const loc = getLocale();
  // Canadian dollars read "$9.99" in English and "9,99 $" in French.
  if (loc === "en-CA") return "$" + v.toLocaleString("en-CA", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 });
  return v.toLocaleString(loc, { style: "currency", currency: "CAD", currencyDisplay: "narrowSymbol", minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 });
}

/** The smallest department plan that fits this many people (the largest past 100). */
export function planForPeople(people) {
  const plans = CONFIG.PRICING.plans;
  return plans.find((p) => (people || 0) <= p.max) || plans[plans.length - 1];
}
/** A plan from its size (25, 50, 100), or null. */
export function planBySize(size) {
  return CONFIG.PRICING.plans.find((p) => p.max === Number(size)) || null;
}

export function helpSheet() {
  const q = (t, a) => `<details class="faq"><summary>${t}</summary><p>${a}</p></details>`;
  openSheet({
    title: "Help",
    body: `
      ${q("I didn't get the sign-in code", "Check your junk or spam folder and search for Fire Ground Board. It can take a minute. Codes work for 10 minutes. You can ask for a new one after 60 seconds.")}
      ${q("I got a new phone", "Open the app and sign in with the same email. Everything is saved to your account, not the phone.")}
      ${IS_NATIVE ? "" : q("Get the iPhone app", "Search Fire Ground Board in the App Store and sign in with the same email. On Android or a computer, use this website. Everything stays in sync.")}
      ${q("My phone didn't sound for PAR", IS_NATIVE ? "Check that call alerts are on in Me, On a call, and that Fire Ground is allowed notifications in your iPhone Settings. Keep your ringer on." : "The alarm plays while the app is open. Keep your ringer on and test it in Me, On a call.")}
      ${q("Make someone else the owner", "Department, Members, tap the person, Make owner. Do this before the old owner leaves.")}
      ${q("I removed someone by mistake", "Department, Members, Removed people, Allow back. Then they can rejoin with the invite code.")}
      ${q("Someone shouldn't have the invite code", "Department, Make a new code. The old code and link stop working. People already in stay in.")}
      ${IS_NATIVE ? "" : q("Receipts, card or cancelling", "The department owner opens Plan, then Open billing. Card, receipts, switching monthly or yearly, and cancelling are all there.")}
      ${q("Getting our records out", "Records has a download button on each tab. Incident reports download from the incident menu.")}
      <p class="muted small" style="margin-top:16px">Still stuck? Email <a href="mailto:${CONFIG.SUPPORT_EMAIL}">${CONFIG.SUPPORT_EMAIL}</a> with your department name.</p>`,
  });
}

/** On the website, point iPhone people to the App Store app. Nothing in the app itself. */
export function appStoreCard(dismissed) {
  if (IS_NATIVE || dismissed || !CONFIG.APP_STORE_URL) return "";
  if (!/iphone|ipad|ipod/i.test(navigator.userAgent)) return "";
  return `<div class="banner">${icon("download")}<div class="grow"><b>Get the iPhone app</b><br><span class="muted">Call alerts with sound, even when your phone is locked.</span></div>
    <a class="btn sm primary" href="${CONFIG.APP_STORE_URL}" target="_blank" rel="noopener">App Store</a><button class="iconbtn ghost" data-act="dismiss" data-k="appstore" aria-label="Hide">${icon("close", "sm")}</button></div>`;
}

export function demoStrip() {
  if (!S.api?.isDemo) return "";
  return `<div class="demo-strip">Demo. Nothing here is saved. <button data-act="tour">Guided tour</button> <button data-act="start-free" class="demo-start">Start free</button> <button data-act="exit-demo">Exit demo</button></div>`;
}

/** Does the plan need the owner's attention? Shows a dot on the Plan tab. */
function planNeedsAttention(d = S.dept) {
  if (!d || IS_NATIVE) return false;
  if (d.subscription_status === "past_due" || !hasAccess(d)) return true;
  const paid = ["active", "trialing"].includes(d.subscription_status);
  return !paid && isOwner();
}

/** Main navigation: tabs along the bottom on phones, a side menu on computers. */
export function bottomNav(active) {
  // Plan is for the owner, on the website only. Everyone else sees the plan summary in Department.
  const items = [
    ["#/", "home", "flame", "Incidents"],
    ["#/chat", "chat", "chat", "Chat"],
    ["#/records", "records", "book", "Records"],
    ["#/dept", "dept", "shield", "Department"],
    ...(IS_NATIVE || !isOwner() ? [] : [["#/plan", "plan", "card", "Plan"]]),
    ["#/me", "me", "user", "Me"],
  ];
  const dot = planNeedsAttention();
  const chatDot = active !== "chat" && chatUnread();
  // Admin (MKE Group only) shows in the side menu on a computer, and under Me on a phone.
  // Reports: officers, in the side menu on a computer. On a phone it's a tab in Records.
  const withReports = isOfficer() ? [...items.slice(0, 3), ["#/reports", "reports", "chart", "Reports"], ...items.slice(3)] : items;
  const side = S.isAdmin ? [...withReports, ["#/admin", "admin", "wrench", "Admin"]] : withReports;
  const item = ([href, key, ic, label]) => `<a href="${href}" data-nav="${key}" class="${active === key ? "on" : ""}" ${active === key ? 'aria-current="page"' : ""}>${icon(ic)}<span>${label}</span>${(key === "plan" && dot) || (key === "chat" && chatDot) ? `<i class="nav-dot" aria-label="${key === "chat" ? "New messages" : "Needs attention"}"></i>` : ""}</a>`;
  const d = S.dept;
  const many = S.memberships.length > 1;
  return `<nav class="bottomnav no-print" aria-label="Main"><div class="bottomnav-in" style="--n:${items.length}">${items.map((x) => (active === "reports" && x[1] === "records" ? item(x).replace('class=""', 'class="on"') : item(x))).join("")}</div></nav>
  <aside class="sidenav no-print" aria-label="Main">
    <a href="#/" class="sidenav-logo" aria-label="Fire Ground Board home">${logo()}</a>
    ${d ? `<${many ? 'button data-global="switch"' : "div"} class="sidenav-dept"><span class="grow"><b>${esc(d.name)}</b><small>${esc(S.me?.rank || "")}${S.me?.role && S.me.role !== "member" ? `, ${S.me.role === "owner" ? "owner" : "officer"}` : ""}</small></span>${many ? icon("chev", "sm") : ""}</${many ? "button" : "div"}>` : ""}
    <nav class="sidenav-links">${side.map(item).join("")}</nav>
    <div class="sidenav-foot">${S.api?.isDemo ? '<button class="btn sm primary block" data-act="start-free">Start my free trial</button><button class="btn sm quiet block" style="margin-top:6px" data-act="exit-demo">Exit demo</button>' : `<span class="faint small">Signed in as ${esc(S.user?.email || "")}</span>`}</div>
  </aside>`;
}

export function accessBanner() {
  const d = S.dept;
  if (!d) return "";
  // Inside the iOS app we never point people at buying. Owners manage the plan on the web.
  const canBuy = isOwner() && !IS_NATIVE;
  if (!hasAccess(d)) {
    const title = IS_NATIVE ? "New incidents are paused for this department." : d.subscription_status && d.subscription_status !== "incomplete" ? "This department's plan has ended." : "Your free trial has ended.";
    const msg = canBuy ? "Choose a plan to start new incidents again." : IS_NATIVE ? "Your department owner can sort this out." : "Ask your department owner to choose a plan.";
    return `<div class="banner bad">${icon("alert")}<div class="grow"><b>${title}</b><br>${msg} Your records are safe and still readable.</div>
      ${canBuy ? '<a class="btn sm primary" href="#/plan">Choose a plan</a>' : ""}</div>`;
  }
  if (d.subscription_status === "past_due") {
    if (IS_NATIVE) return `<div class="banner warn">${icon("alert")}<div class="grow"><b>There's a billing problem with this department.</b> Let your chief know.</div></div>`;
    return `<div class="banner warn">${icon("alert")}<div class="grow"><b>Payment overdue.</b> ${isOwner() ? "Pay the open invoice or update your card to keep the board running." : "Let your chief know the department's payment is overdue."}</div>${isOwner() ? '<a class="btn sm primary" href="#/plan">Fix billing</a>' : ""}</div>`;
  }
  const paid = ["active", "trialing"].includes(d.subscription_status);
  const left = daysUntil(d.trial_ends_at);
  if (!paid && left <= (isOwner() ? 7 : 2) && !IS_NATIVE) {
    return `<div class="banner warn">${icon("alert")}<div class="grow"><b>${left} day${left === 1 ? "" : "s"} left in your free trial.</b> ${isOwner() ? "Pick a plan so the board keeps working." : "Your department owner picks the plan."}</div>${isOwner() ? '<a class="btn sm primary" href="#/plan">Choose a plan</a>' : ""}</div>`;
  }
  return "";
}

function bindActions(el, handlers) {
  const onClick = (e) => {
    const t = e.target.closest("[data-act]");
    if (!t || !el.contains(t)) return;
    const fn = handlers[t.dataset.act] || (t.dataset.act === "exit-demo" ? () => exitDemo() : t.dataset.act === "start-free" ? () => { track("demo_start", "tapped Start free in the demo"); exitDemo(true); } : t.dataset.act === "tour" ? () => { S.api.reset?.(); go("#/"); setTimeout(runTour, 300); } : null);
    if (fn) { e.preventDefault(); fn(t, e); }
  };
  el.addEventListener("click", onClick);
  return () => el.removeEventListener("click", onClick);
}
export { bindActions };

// ============================================================
// Auth
// ============================================================
// Sign in with an emailed 6-digit code. No passwords to forget, no separate sign-up.
// "password" mode is kept for App Store review and test accounts only.
let authEmail = "";
let resendAt = 0;
let sentAt = 0;
// Remember the email for 10 minutes, so switching to the mail app and back (which can reload the page) lands on the code box.
const PENDING = "fgb_pending_code";
function savePending(email) { try { localStorage.setItem(PENDING, JSON.stringify({ email, at: Date.now() })); } catch { /* private mode */ } }
function clearPending() { try { localStorage.removeItem(PENDING); } catch { /* private mode */ } }
function pendingCode() {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING) || "null");
    if (!p?.email || Date.now() - p.at > 10 * 60 * 1000) { clearPending(); return null; }
    if (!authEmail) { authEmail = p.email; sentAt = p.at; resendAt = p.at + 60000; }
    return p;
  } catch { return null; }
}
// Common slips in the part after the @. Catching these saves a code going nowhere.
const DOMAIN_FIX = { "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gmal.com": "gmail.com", "gmail.co": "gmail.com", "gmail.cm": "gmail.com",
  "gmail.ca": "gmail.com", "gmaill.com": "gmail.com", "gnail.com": "gmail.com", "gamil.com": "gmail.com", "gmail.con": "gmail.com",
  "hotmial.com": "hotmail.com", "hotmai.com": "hotmail.com", "hotmail.co": "hotmail.com", "hotmail.con": "hotmail.com", "homail.com": "hotmail.com",
  "yahoo.co": "yahoo.com", "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yahoo.con": "yahoo.com", "yahoo.ga": "yahoo.ca",
  "outlok.com": "outlook.com", "outlook.co": "outlook.com", "outlook.con": "outlook.com", "iclod.com": "icloud.com", "icloud.co": "icloud.com",
  "live.co": "live.com", "live.con": "live.com", "sympatico.com": "sympatico.ca", "bell.net.ca": "bell.net" };
function emailTypo(email) {
  const at = email.lastIndexOf("@");
  const dom = email.slice(at + 1);
  const fix = DOMAIN_FIX[dom] || (/\.(con|cmo|ocm|c0m)$/.test(dom) ? dom.replace(/\.[a-z0-9]+$/, ".com") : null);
  return fix && fix !== dom ? email.slice(0, at + 1) + fix : null;
}
function renderAuth(mode = "email") {
  if (cleanup) { cleanup(); cleanup = null; }
  const P = CONFIG.PRICING;
  const code = mode === "code";
  const pw = mode === "password";
  // Came from Start free in the demo: go straight to the email box.
  let starting = false;
  if (!code && !pw) { try { starting = sessionStorage.getItem("fgb_start") === "1"; sessionStorage.removeItem("fgb_start"); } catch { /* private mode */ } }
  const priceLine = IS_NATIVE ? "" : `<p class="auth-price-line">${t("One flat price for your whole department, from {y} a year, in {c}. Everyone is included. Free for {d} days, no card needed.", {
    y: `<b>${money(P.plans[0].year)}</b>`, c: esc(P.currency), d: P.trialDays })}</p>`;
  const invited = (() => { try { return localStorage.getItem("fgb_invite"); } catch { return null; } })();
  const joining = pendingJoinCode || invited;
  const intro = !code && !joining;
  root.innerHTML = `
  <div class="auth">
    <div class="auth-hero">
      <div class="auth-hero-in">
      ${logo("auth-logo")}
      <h1>${code ? "Check your email." : joining ? `<span id="invite-h1">You're invited.</span>` : "Know where every firefighter is."}</h1>
      <p>${code ? `We sent a 6-digit code to <b class="text">${esc(authEmail)}</b>. It comes from Fire Ground Board and works for 10 minutes.`
        : joining ? "Enter your email to join your department's board. No password needed."
        : "Live PAR accountability for volunteer and career fire departments."}</p>
      ${intro ? `<div class="auth-demo-cta">
        <button class="btn hivis" id="hero-demo">${icon("play", "sm")} See it on a real call</button>
        <button class="btn ghost" id="hero-video">Watch the full walkthrough</button>
        <span class="auth-demo-fine">No sign-up. Try it right in your browser.</span>
      </div>` : ""}
      ${intro ? `<ul class="auth-points">
        <li><i>${icon("user", "sm")}</i><div><b>Every firefighter, live</b><span>Responding, staged, inside and out, on every phone and screen.</span></div></li>
        <li><i>${icon("radio", "sm")}</i><div><b>PAR in seconds</b><span>Call a PAR and watch each confirmation come in. Missing sounds the alarm.</span></div></li>
        <li><i>${icon("mail", "sm")}</i><div><b>Starts from dispatch</b><span>Pages and dispatch emails open the call and alert the crew.</span></div></li>
        <li><i>${icon("book", "sm")}</i><div><b>Records built in</b><span>Roster, training hours and equipment checks in one place.</span></div></li>
      </ul>` : ""}
      </div>
    </div>
    <div class="auth-body"><div class="auth-body-in">
      ${code ? "" : `<div class="h2 auth-form-title">${pw ? "Sign in with a password" : joining ? "Join your department" : starting ? "Start your free trial" : "Sign in or start free"}</div>`}
      ${!HAS_BACKEND ? `<div class="banner warn" style="margin-bottom:18px">${icon("alert")}<div class="grow">This copy of the app isn't connected to a server yet. Try the demo to look around.</div></div>` : ""}
      <form id="auth-form" novalidate>
        ${code
          ? field("Sign-in code", input("token", "", 'inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="10" class="input code-input" placeholder="123456"'))
          : field("Email", input("email", authEmail, 'type="email" autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false" placeholder="you@yourdepartment.ca" required'))}
        ${pw ? field("Password", input("password", "", 'type="password" autocomplete="current-password" required')) : ""}
        <div class="error-text" id="auth-err" hidden></div>
        <button class="btn primary block" style="margin-top:14px" ${!HAS_BACKEND ? "disabled" : ""}>${code ? "Sign in" : pw ? "Sign in" : "Email me a sign-in code"}</button>
      </form>
      ${code ? `<div class="auth-switch"><button data-act="resend" id="resend">Send a new code</button> &nbsp; <button data-mode="email">Use a different email</button></div>
        <div class="code-help" id="code-help" hidden>
          <b>${t("No email yet?")}</b>
          <p>${t("Check Spam, Junk or Promotions and search for Fire Ground Board. Work emails sometimes hold it for a few minutes, so a personal email like Gmail can be quicker.")}</p>
          <p>${t("Still stuck? Email {e} and we'll get you in.", { e: `<a href="mailto:${esc(CONFIG.SUPPORT_EMAIL)}?subject=${encodeURIComponent("Sign-in code")}&body=${encodeURIComponent("My email is " + authEmail)}">${esc(CONFIG.SUPPORT_EMAIL)}</a>` })}</p>
        </div>`
        : pw ? "" : `<p class="auth-new">New here? Same button. No password needed.</p>${peekBuy() ? `<p class="auth-new"><b class="text">${esc(t("Once your department is set up, we'll take you to checkout for the plan you picked."))}</b></p>` : ""}`}
      ${code ? "" : `<button class="btn block auth-demo" id="try-demo">Try the demo department</button>`}
      <div class="auth-fine">
        ${intro ? priceLine : ""}
        ${!IS_NATIVE && CONFIG.APP_STORE_URL ? `<p class="auth-price-line"><a href="${CONFIG.APP_STORE_URL}" target="_blank" rel="noopener">${t("Crew on iPhone? Get the free app on the App Store.")}</a></p>` : ""}
        <p><button data-act="help">Trouble signing in?</button><span class="sep">|</span>${pw ? '<button data-mode="email">Use an email code</button>' : '<button data-mode="password">Password sign-in</button>'}</p>
        <p><a href="privacy.html">Privacy</a><span class="sep">|</span><a href="terms.html">Terms</a><span class="sep">|</span><a href="support.html">Support</a></p>
        <div class="lang-pick" role="group" aria-label="Language" data-notr>${LANGS.map(([k, l]) => `<button data-lang="${k}" class="${getLang() === k ? "on" : ""}" lang="${k}">${l}</button>`).join("")}</div>
      </div>
    </div></div>
  </div>`;
  root.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { if (b.dataset.mode === "email") clearPending(); renderAuth(b.dataset.mode); }));
  root.querySelector("#try-demo")?.addEventListener("click", startDemo);
  root.querySelector("#hero-demo")?.addEventListener("click", () => { track("hero_demo", "tapped See it on a real call"); startDemo(); });
  root.querySelector("#hero-video")?.addEventListener("click", () => { track("hero_video", "watched the walkthrough video"); watchVideo(); });
  // Came from another department's referral link: say who, and what they get.
  const refCode = (() => { try { return localStorage.getItem("fgb_ref"); } catch { return null; } })();
  if (refCode && !IS_NATIVE && S.api?.referralPreview) {
    S.api.referralPreview(refCode).then((name) => {
      const host = root.querySelector(".auth-body-in");
      if (!name || !host || host.querySelector(".ref-banner")) return;
      host.insertAdjacentHTML("afterbegin", `<div class="banner ref-banner">${icon("shield")}<div class="grow"><b>${esc(t("Invited by {name}", { name }))}</b><br><span class="muted">${esc(t("Set up your department and your first month is free once you choose a plan."))}</span></div></div>`);
    }).catch(() => {});
  }
  root.querySelectorAll("[data-lang]").forEach((b) => b.addEventListener("click", () => setLang(b.dataset.lang)));
  root.querySelector('[data-act="help"]').addEventListener("click", () => helpSheet());
  const err = root.querySelector("#auth-err");
  const showErr = (m) => { err.textContent = m; err.hidden = false; };
  const form = root.querySelector("#auth-form");
  // Name the department on a text invite, so people know it's real.
  if (invited && !code) S.api?.invitePreview?.(invited).then((p) => {
    const h = root.querySelector("#invite-h1");
    if (p?.dept && h) h.textContent = t("{name}, you're invited to {dept}.", { name: String(p.name || "").split(" ")[0], dept: p.dept });
  }).catch(() => {});
  if (starting) { form.scrollIntoView({ block: "center" }); form.querySelector('[name="email"]')?.focus(); }
  const resend = root.querySelector("#resend");
  const helpBox = root.querySelector("#code-help");
  let timer = null;
  const tickResend = () => {
    if (!resend) return;
    if (helpBox && Date.now() - sentAt > 30000) helpBox.hidden = false;
    const left = Math.ceil((resendAt - Date.now()) / 1000);
    resend.disabled = left > 0;
    resend.textContent = left > 0 ? `Send a new code (${left}s)` : "Send a new code";
    if (left <= 0 && (!helpBox || !helpBox.hidden)) clearInterval(timer);
  };
  if (resend) {
    timer = setInterval(tickResend, 1000);
    tickResend();
    cleanup = () => clearInterval(timer);
    resend.addEventListener("click", async () => {
      try { await S.api.sendCode(authEmail); resendAt = Date.now() + 60000; savePending(authEmail); track("code_resend", authEmail); clearInterval(timer); timer = setInterval(tickResend, 1000); tickResend(); toast("New code sent. Use the newest one."); }
      catch (e) { showErr(friendlyError(e)); }
    });
  }

  const submit = async () => {
    const f = formData(form);
    const btn = form.querySelector("button");
    err.hidden = true;
    if (code) {
      const t = (f.token || "").replace(/\D/g, "");
      if (t.length < 6) return showErr("Enter the 6-digit code from the email.");
      btn.disabled = true;
      try { await S.api.verifyCode(authEmail, t); clearPending(); } // onAuth SIGNED_IN takes it from here
      catch (e) { showErr(friendlyError(e)); btn.disabled = false; }
      return;
    }
    const email = (f.email || "").toLowerCase().trim().replace(/\s+/g, "");
    if (!/^\S+@\S+\.\S+$/.test(email)) return showErr("Enter a valid email.");
    const typo = !pw && emailTypo(email);
    if (typo && form.dataset.typo !== email) {
      form.dataset.typo = email;
      form.querySelector('[name="email"]').value = typo;
      return showErr(t("Did you mean {e}? We fixed it. Tap the button again to send.", { e: typo }));
    }
    btn.disabled = true;
    try {
      if (pw) await S.api.signIn(email, f.password);
      else {
        await S.api.sendCode(email);
        track("email", email);
        authEmail = email;
        sentAt = Date.now();
        resendAt = sentAt + 60000;
        savePending(email);
        renderAuth("code");
        return;
      }
    } catch (e) { showErr(friendlyError(e)); }
    btn.disabled = false;
  };
  form.addEventListener("submit", (e) => { e.preventDefault(); submit(); });
  // Auto-submit once all 6 digits are in (pasted or typed).
  form.querySelector('[name="token"]')?.addEventListener("input", (e) => {
    const v = e.target.value.replace(/\D/g, "");
    if (v !== e.target.value) e.target.value = v;
    if (v.length === 6) submit();
  });
  if (code) form.querySelector('[name="token"]').focus();
}

// ---------------- two-step sign-in ----------------
function renderMfaCheck(factorId) {
  root.innerHTML = `
  <div class="auth"><div class="auth-body" style="margin:0 auto"><div class="auth-body-in">
    ${logo("auth-logo")}
    <div class="h2 auth-form-title">Two-step sign-in</div>
    <p class="muted" style="margin-bottom:14px">Open your authenticator app and enter the 6-digit code for Fire Ground Board.</p>
    <form id="mfa-form" novalidate>
      <input class="input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" aria-label="Code from your app">
      <div class="error-text" id="mfa-err" hidden></div>
      <button class="btn primary block" style="margin-top:12px">Continue</button>
    </form>
    <div class="code-help" style="margin-top:18px"><b>Lost the phone with the app?</b>
      <p>Your department's owner can reset it from the Department page, under Members. Owners, email <a href="mailto:${esc(CONFIG.SUPPORT_EMAIL)}">${esc(CONFIG.SUPPORT_EMAIL)}</a> from your account email.</p></div>
    <div class="auth-switch"><button data-act="mfa-signout">Sign out</button></div>
  </div></div></div>`;
  const form = root.querySelector("#mfa-form");
  const err = root.querySelector("#mfa-err");
  form.querySelector("input").focus();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = form.code.value.replace(/\D/g, "");
    if (code.length !== 6) { err.textContent = "Enter the 6 digits from your app."; err.hidden = false; return; }
    const btn = form.querySelector("button"); btn.disabled = true;
    try { await S.api.mfaVerify(factorId, code); S.mfaOn = true; afterSignIn(); }
    catch (ex) { err.textContent = friendlyError(ex); err.hidden = false; btn.disabled = false; form.code.select(); }
  });
  root.querySelector('[data-act="mfa-signout"]').addEventListener("click", () => S.api.signOut());
}

async function mfaSetupSheet(done) {
  let enr;
  try { enr = await S.api.mfaEnroll(); } catch (e) { return toast(friendlyError(e), true); }
  const qrSrc = enr.qr.startsWith("data:") ? enr.qr : `data:image/svg+xml;utf8,${encodeURIComponent(enr.qr)}`;
  openSheet({
    title: "Turn on two-step sign-in",
    body: `<ol class="small" style="padding-left:18px;margin-bottom:12px">
        <li>Open an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, or your iPhone's Passwords app).</li>
        <li>Scan this code with the app. Setting it up on this same phone? Tap Open in my authenticator app, or copy the key.</li>
        <li>Enter the 6-digit code it shows.</li></ol>
      <div style="background:#fff;border-radius:12px;padding:12px;width:220px;margin:0 auto 10px"><img src="${esc(qrSrc)}" alt="QR code for your authenticator app" width="196" height="196" style="display:block;width:196px;height:196px"></div>
      <p class="small" style="text-align:center;word-break:break-all;margin-bottom:12px">Key: <b class="text" style="user-select:all">${esc(enr.secret)}</b></p>
      ${enr.uri ? `<a class="btn block" style="margin-bottom:12px" href="${esc(enr.uri)}">Open in my authenticator app</a>` : ""}
      ${field("Code from the app", input("code", "", 'inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"'))}
      <p class="hint">Keep the app on your phone. If you ever lose it, your department's owner can reset this for you.</p>`,
    submitLabel: "Turn it on",
    errorText: friendlyError,
    onSubmit: async (form) => {
      const code = form.querySelector('[name="code"]').value.replace(/\D/g, "");
      if (code.length !== 6) throw new Error("Enter the 6 digits from your app.");
      await S.api.mfaVerify(enr.id, code);
      S.mfaOn = true;
      toast("Two-step sign-in is on.");
      done?.();
    },
  });
}

function renderNewPassword() {
  openSheet({
    title: "Set a new password",
    body: field("New password", input("password", "", 'type="password" autocomplete="new-password" minlength="10"')) + `<p class="hint">${t("Use at least 10 characters with an uppercase letter, a lowercase letter, a number and a symbol.")}</p>`,
    submitLabel: "Save password",
    errorText: friendlyError,
    onSubmit: async (form) => {
      const { password } = formData(form);
      if (password.length < 10 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) throw new Error("Use at least 10 characters with an uppercase letter, a lowercase letter, a number and a symbol.");
      await S.api.updatePassword(password);
      toast("Password updated.");
    },
  });
}

// ============================================================
// Onboarding: join or create a department
// ============================================================
// One short screen: join with an invite (name only), or set up a department (two fields).
async function renderOnboarding(code = "") {
  if (cleanup) { cleanup(); cleanup = null; }
  const hasDepts = S.memberships.length > 0;
  const P = CONFIG.PRICING;
  let deptName = null;
  if (code) deptName = await S.api.invitePreview(code).catch(() => null);
  // Waiting on an officer to approve a join request?
  const waiting = S.api.isDemo ? [] : await S.api.myJoinRequests().catch(() => []);
  const waitingCards = waiting.map((w) => `<div class="banner warn section">${icon("user")}<div class="grow"><b>${esc(t("Waiting for {dept} to approve you", { dept: w.dept_name }))}</b><br><span class="muted">An officer needs to approve new people. You'll get in as soon as they do. Ask your chief if it's taking a while.</span>
      <div class="btn-row" style="margin-top:10px"><button class="btn sm primary" data-act="check-again">Check again</button><button class="btn sm quiet" data-act="cancel-request" data-id="${w.dept_id}">Cancel request</button></div></div></div>`).join("");
  // On the website, someone without an invite is almost always a chief who came to start a trial.
  const chiefFirst = !IS_NATIVE && !code;
  const optional = (rankDefault) => `<details class="more"><summary class="muted small">Rank and crew (optional)</summary>
      <div class="grid2" style="margin-top:10px">${field("Rank", select("rank", RANKS, rankDefault))}${field("Crew", select("crew", ["", ...CREWS], ""))}</div></details>`;
  root.innerHTML = `
  ${demoStrip()}
  <div class="screen">
    <div class="wrap" style="padding-top:calc(28px + env(safe-area-inset-top));max-width:520px">
      ${hasDepts ? `<button class="btn quiet" data-act="cancel">${icon("back")} Back</button>` : `<div style="width:200px;margin-bottom:8px">${logo()}</div>`}
      ${waitingCards}
      ${deptName ? `
      <div class="h2" style="font-size:32px;margin-top:10px">Join ${esc(deptName)}</div>
      <p class="muted" style="margin-top:6px">Last step. Your name is what command sees on the board.</p>
      <form class="panel section" id="join-form" novalidate>
        <input type="hidden" name="code" value="${esc(code)}">
        ${field("Your name", input("name", "", 'autocomplete="name" autocapitalize="words" placeholder="First and last name"'))}
        ${optional("Firefighter")}
        <div class="error-text" data-err hidden></div>
        <button class="btn primary block" style="margin-top:16px">Join ${esc(deptName)}</button>
      </form>
      <div style="text-align:center;margin-top:14px"><button class="btn quiet sm" data-act="no-invite">That's not my department</button></div>` : `
      ${chiefFirst ? `
      <div class="h2" style="font-size:32px;margin-top:10px">Set up your department</div>
      <p class="muted" style="margin-top:6px">${t("A few minutes. Free for {d} days, no card needed.", { d: P.trialDays })}</p>
      <form class="panel section" id="create-form" novalidate>
        ${field("Department name", input("dept", "", 'placeholder="e.g. Pine Ridge Fire" autocapitalize="words"'))}
        ${field("Your name", input("name", "", 'autocomplete="name" autocapitalize="words"'))}
        <details class="more"><summary class="muted small">Your rank (optional)</summary><div style="margin-top:10px">${field("Rank", select("rank", RANKS, "Chief"))}</div></details>
        ${field("Mobile number", input("mobile", "", 'type="tel" inputmode="tel" autocomplete="tel" placeholder="Optional"'))}
        <label class="check sms-check"><input type="checkbox" name="sms"><span class="small">${esc(t(SMS_CONSENT))}</span></label>
        <div class="error-text" data-err hidden></div>
        <button class="btn primary block" style="margin-top:16px">${IS_NATIVE ? "Create department" : "Start free trial"}</button>
      </form>
      <details class="more panel section" style="margin-bottom:24px"><summary><b>Joining your department?</b> <span class="muted">Enter the invite code from your chief</span></summary>
      <form id="join-form" novalidate style="margin-top:12px">
        ${field("Invite code", input("code", "", 'autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="6" placeholder="6 letters and numbers" class="input code-input"'))}
        <p class="hint" data-preview></p>
        ${field("Your name", input("name", "", 'autocomplete="name" autocapitalize="words" placeholder="First and last name"'))}
        ${optional("Firefighter")}
        <div class="error-text" data-err hidden></div>
        <button class="btn primary block" style="margin-top:16px">Join department</button>
      </form>

      </details>` : `
      <div class="h2" style="font-size:32px;margin-top:10px">${code ? "That invite has expired" : "Get on your department's board"}</div>
      <p class="muted" style="margin-top:6px">${code ? "The code may have been changed. Ask your chief for the new one." : "Most people join with a code from their chief."}</p>

      <form class="panel section" id="join-form" novalidate>
        <div class="h3" style="margin-bottom:12px">I have an invite code</div>
        ${field("Invite code", input("code", "", 'autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="6" placeholder="6 letters and numbers" class="input code-input"'))}
        <p class="hint" data-preview></p>
        ${field("Your name", input("name", "", 'autocomplete="name" autocapitalize="words" placeholder="First and last name"'))}
        ${optional("Firefighter")}
        <div class="error-text" data-err hidden></div>
        <button class="btn primary block" style="margin-top:16px">Join department</button>
      </form>

      <form class="panel section" id="create-form" novalidate style="margin-bottom:24px">
        <div class="h3">I'm setting up my department</div>
        <p class="muted small" style="margin:4px 0 12px">For chiefs and officers.${IS_NATIVE ? " You'll get an invite code for your crew." : ` Free for ${P.trialDays} days, no card needed. Then one flat price for your whole department, from ${money(P.plans[0].year)} a year.`}</p>
        ${field("Department name", input("dept", "", 'placeholder="e.g. Pine Ridge Fire" autocapitalize="words"'))}
        ${field("Your name", input("name", "", 'autocomplete="name" autocapitalize="words"'))}
        <details class="more"><summary class="muted small">Your rank (optional)</summary><div style="margin-top:10px">${field("Rank", select("rank", RANKS, "Chief"))}</div></details>
        ${field("Mobile number", input("mobile", "", 'type="tel" inputmode="tel" autocomplete="tel" placeholder="Optional"'))}
        <label class="check sms-check"><input type="checkbox" name="sms"><span class="small">${esc(t(SMS_CONSENT))}</span></label>
        <div class="error-text" data-err hidden></div>
        <button class="btn block" style="margin-top:16px">${IS_NATIVE ? "Create department" : "Start free trial"}</button>
      </form>`}`}
      <div style="text-align:center;margin:10px 0 40px"><button class="btn quiet" data-act="help">Help</button><button class="btn quiet" data-act="signout">Sign out</button></div>
    </div>
  </div>`;
  const off = bindActions(root, {
    cancel: () => { clearJoinCode(); location.hash = "#/"; afterSignIn(); },
    "no-invite": () => { clearJoinCode(); renderOnboarding(); },
    "check-again": async () => { await afterSignIn(); if (!S.memberships.length) toast("Still waiting for approval."); },
    "cancel-request": async (b) => {
      try { await S.api.cancelJoinRequest(b.dataset.id); toast("Request cancelled."); renderOnboarding(); }
      catch (e) { toast(friendlyError(e), true); }
    },
    help: () => helpSheet(),
    signout: () => S.api.signOut().then(() => S.api.isDemo ? exitDemo() : renderAuth("email")),
  });
  cleanup = off;

  // Show the department name once a full code is typed.
  const codeIn = root.querySelector('#join-form [name="code"]:not([type=hidden])');
  codeIn?.addEventListener("input", async () => {
    const v = codeIn.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
    if (v !== codeIn.value) codeIn.value = v;
    const out = root.querySelector("[data-preview]");
    out.textContent = "";
    if (v.length !== 6) return;
    const n = await S.api.invitePreview(v).catch((e) => { out.textContent = friendlyError(e); return undefined; });
    if (n === undefined || codeIn.value !== v) return;
    out.innerHTML = n ? `${icon("check", "sm")} <b class="text">${esc(n)}</b>` : "That code wasn't found. Check it with your chief.";
    out.classList.toggle("ok", !!n);
  });

  const handle = (id, fn) => root.querySelector(id)?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    const err = e.target.querySelector("[data-err]");
    const btn = e.target.querySelector("button:not([type=button])");
    err.hidden = true;
    btn.disabled = true;
    try {
      await fn(f);
    } catch (ex) {
      err.textContent = friendlyError(ex);
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  handle("#join-form", async (f) => {
    const c = (f.code || "").toUpperCase().trim();
    if (c.length < 6) throw new Error("Enter the 6-character invite code from your chief.");
    if (!f.name) throw new Error("Enter your name.");
    const deptId = await S.api.joinDepartment(c, f.name, f.rank, f.crew);
    clearJoinCode();
    const pend = await S.api.myJoinRequests().catch(() => []);
    if (pend.some((p) => p.dept_id === deptId)) {
      location.hash = "#/";
      await afterSignIn();
      toast("Request sent. An officer needs to approve you.");
      return;
    }
    localStorage.setItem("fgb_dept", deptId);
    location.hash = "#/";
    await afterSignIn();
    go("#/welcome");
  });
  handle("#create-form", async (f) => {
    if (!f.dept || f.dept.length < 2) throw new Error("Enter your department name.");
    if (!f.name) throw new Error("Enter your name.");
    const digits = (f.mobile || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
    if (f.sms && !/^[2-9]\d{9}$/.test(digits)) throw new Error("Add a 10 digit mobile number to get texts, or untick the box.");
    if (f.mobile && !/^[2-9]\d{9}$/.test(digits)) throw new Error("That mobile number doesn't look right. Use 10 digits.");
    const deptId = await S.api.createDepartment(f.dept, f.name, f.rank || "Chief");
    track("dept", f.dept);
    const ref = (() => { try { return localStorage.getItem("fgb_referral"); } catch { return null; } })();
    if (ref) { await S.api.claimReferral(deptId, ref).catch(() => false); try { localStorage.removeItem("fgb_referral"); } catch { /* private mode */ } }
    localStorage.setItem("fgb_dept", deptId);
    location.hash = "#/";
    await afterSignIn();
    await saveSource({ phone: f.mobile || undefined });
    if (f.sms) { await S.api.setSmsOptin(deptId, digits, true, SMS_CONSENT, "signup").catch(() => {}); track("sms_optin", "ticked texting at sign-up"); }
    go(!IS_NATIVE && peekBuy() ? "#/plan" : "#/setup");
  });
}

// ============================================================
// Home: incidents
// ============================================================
// Settings pages (Department, Me) on a computer: one tidy column of sections with a sticky
// section menu on the left. On a phone it's the same single column without the menu.
function settingsLayout(scope, order = []) {
  const cols = scope.querySelector("[data-settings]");
  if (!cols) return;
  const secs = [...cols.querySelectorAll(":scope > .col > section.section, :scope > .col > .section, :scope > section.section, :scope > .section")];
  const label = (sec) => sec.dataset.nav || sec.querySelector(".section-head .h2")?.textContent.trim() || "";
  const rank = (sec) => { const i = order.indexOf(label(sec)); return i < 0 ? order.length + secs.indexOf(sec) : i; };
  secs.sort((a, b) => rank(a) - rank(b));
  const body = document.createElement("div");
  body.className = "settings-body";
  const links = [];
  secs.forEach((sec, i) => {
    const l = label(sec);
    sec.classList.remove("first-desk");
    if (l && !sec.dataset.navSkip) {
      sec.id = sec.id || `s-${l.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${i}`;
      links.push(`<a href="#" data-sec="${sec.id}">${esc(l)}</a>`);
    }
    body.appendChild(sec);
  });
  const nav = document.createElement("nav");
  nav.className = "settings-nav";
  nav.setAttribute("aria-label", "Sections");
  nav.innerHTML = links.join("");
  const shell = document.createElement("div");
  shell.className = "settings";
  shell.append(nav, body);
  cols.replaceWith(shell);
  nav.addEventListener("click", (e) => {
    const a = e.target.closest("[data-sec]");
    if (!a) return;
    e.preventDefault();
    clickedAt = Date.now();
    mark(a.dataset.sec);
    document.getElementById(a.dataset.sec)?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  const mark = (id) => nav.querySelectorAll("a").forEach((a) => a.classList.toggle("on", a.dataset.sec === id));
  const ids = [...nav.querySelectorAll("a")].map((a) => a.dataset.sec);
  let clickedAt = 0;
  // The section whose top has passed the upper third of the screen. At the very bottom of the page,
  // the last sections can't scroll that far, so the last one lights up.
  const spy = () => {
    if (!nav.isConnected) { removeEventListener("scroll", spy); return; }
    if (Date.now() - clickedAt < 900) return;
    const bottom = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
    let cur = ids[0];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el && el.getBoundingClientRect().top <= innerHeight * 0.33) cur = id;
    }
    mark(bottom ? ids[ids.length - 1] : cur);
  };
  if (ids.length) { mark(ids[0]); addEventListener("scroll", spy, { passive: true }); }
}

function homeView() {
  let alive = true;
  let memberCount = 0;
  const dismissKey = (k) => `fgb_${k}_${S.dept.id}`;
  const dismissed = (k) => { try { return localStorage.getItem(dismissKey(k)) === "1"; } catch { return false; } };

  const paint = async () => {
    const [active, recent, training, attendance, members] = await Promise.all([
      S.api.listIncidents(S.dept.id, { status: "active" }),
      S.api.listIncidents(S.dept.id, { status: "closed", limit: 25 }),
      S.api.listTraining(S.dept.id).catch(() => []),
      S.api.listAttendance(S.dept.id).catch(() => []),
      isOfficer() ? S.api.listMembers(S.dept.id).catch(() => []) : Promise.resolve([]),
    ]);
    const states = await Promise.all(active.map((i) => S.api.incidentState(i.id).catch(() => null)));
    const push = await pushState();
    if (!alive) return;
    memberCount = members.length;
    const openTraining = training.filter((t) => t.attendance_open && !attendance.some((a) => a.session_id === t.id && a.member_id === S.me.id));
    const canStart = isOfficer() && hasAccess();

    const side = [
      ...openTraining.map((t) => `<div class="banner"><div class="grow"><b>${esc(t.title)}</b><br><span class="muted">Attendance is open. Mark yourself present.</span></div><button class="btn sm primary" data-act="attend" data-id="${t.id}">I was there</button></div>`),
      isOfficer() ? setupCard(recent.length + active.length) : howItWorks(),
      S.api.isDemo ? "" : alertsCard(push),
      appStoreCard(dismissed("appstore")),
    ].filter(Boolean).join("");

    root.innerHTML = `
    ${demoStrip()}
    <div class="screen with-nav">
      <div class="wrap dept-head">
        <div style="display:flex;align-items:center;gap:10px">
          <div style="flex:1;min-width:0">
            <div class="dept-name">${esc(S.dept.name)}</div>
            ${IS_NATIVE ? "" : `<a class="plan-link small" href="#/plan">${icon("card", "sm")}${esc(planLabel())}</a>`}
          </div>
          ${S.memberships.length > 1 ? `<button class="iconbtn hide-desk" data-act="switch" aria-label="Switch department">${icon("shield")}</button>` : ""}
          ${canStart ? `<button class="btn primary show-desk" data-act="start">${icon("plus", "sm")} Start incident</button>` : ""}
        </div>
      </div>
      ${accessBanner() ? `<div class="wrap" style="margin-top:12px">${accessBanner()}</div>` : ""}
      ${!S.api.isDemo && isOwner() && S.mfaOn === false && !sessionStorage.getItem("fgb_mfa_later") ? `<div class="wrap" style="margin-top:12px"><div class="banner"><div class="grow"><b>Protect your department.</b> <span class="muted">Turn on two-step sign-in so getting into your email isn't enough to get into your department.</span></div><a class="btn sm primary" href="#/me">Turn on</a><button class="btn sm quiet" data-act="mfa-later">Later</button></div></div>` : ""}
      <div class="wrap home-grid ${side ? "has-side" : ""}">
        ${side ? `<aside class="home-side stack">${side}</aside>` : ""}
        <div class="home-main">
          <div class="section">
            <div class="section-head">
              <div class="h2">Active</div>
              ${canStart && active.length ? `<button class="btn sm primary hide-desk" data-act="start">${icon("plus", "sm")} Start incident</button>` : ""}
            </div>
            ${active.length ? `<div class="active-list">${active.map((inc, i) => activeCard(inc, states[i])).join("")}</div>` : canStart ? `
              <button class="start-big" data-act="start">${icon("flame")}<span><b>Start incident</b><small>Paged out? Tap here. Your crew joins from their phones.</small></span></button>` : `
              <div class="panel empty" style="padding:28px 20px">
                <div class="h3">No active incidents</div>
                <p>When an officer starts an incident it shows up here. Tap I'm responding and you're on the board.</p>
              </div>`}
          </div>

          <div class="section" style="margin-bottom:24px">
            <div class="section-head"><div class="h2">Recent</div>${recent.length && isOfficer() ? `<button class="btn sm quiet" data-act="export-incidents">${icon("download", "sm")} Download all</button>` : ""}</div>
            ${recent.length ? `<div class="list">${recent.map((inc) => `
              <a class="row" href="#/incident/${inc.id}">
                <div class="grow">
                  <div class="title">${esc(inc.name)}</div>
                  <div class="meta">${esc(inc.address || t("No address"))}, ${dateTime(inc.started_at)}${inc.closed_at ? `, ${elapsed(inc.started_at, inc.closed_at)}` : ""}</div>
                </div>
                <span class="chev">${icon("chev", "sm")}</span>
              </a>`).join("")}</div>` : `<p class="muted">Closed incidents and their reports will appear here.</p>`}
          </div>
        </div>
      </div>
    </div>
    ${bottomNav("home")}`;
  };

  // First-run checklist for officers. Hides itself once everything is done or dismissed.
  function setupCard(incidentCount) {
    if (dismissed("setup") || S.api.isDemo) return "";
    const apparatus = S.dept.settings?.apparatus || [];
    const steps = [
      ["Invite your crew", "Share the code or print the station poster.", S.dept.seat_count > 1, "#/dept"],
      ["Add people without the app", "Paste your roster so everyone can go on the board.", memberCount > S.dept.seat_count, "#/records/roster"],
      ["Add your trucks", "They show up as one-tap choices on every call.", apparatus.length > 0, "#/dept"],
      ["Run a practice incident", "Start one at training. Close it when you're done.", incidentCount > 0, null],
      ...(isOwner() && !IS_NATIVE ? [["Choose a plan", "Monthly or yearly. Billing starts when the trial ends.", ["active", "trialing"].includes(S.dept.subscription_status), "#/plan"]] : []),
    ];
    const done = steps.filter((x) => x[2]).length;
    if (done === steps.length) return "";
    return `<div class="panel setup">
      <div style="display:flex;align-items:center;gap:10px"><div class="h3" style="flex:1">Get your department ready</div><span class="muted small">${done} of ${steps.length}</span></div>
      ${setupDone() ? "" : `<a class="btn primary block" href="#/setup" style="margin:10px 0 4px">${icon("chev", "sm")} Continue guided setup</a>`}
      <div class="setup-steps">${steps.map(([t, m, ok, href]) => `
        <${href && !ok ? `a href="${href}"` : "div"} class="setup-step ${ok ? "ok" : ""}">
          <span class="tick">${ok ? icon("check", "sm") : ""}</span>
          <span class="grow"><b>${t}</b><small>${m}</small></span>
          ${href && !ok ? `<span class="chev">${icon("chev", "sm")}</span>` : ""}
        </${href && !ok ? "a" : "div"}>`).join("")}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><a class="btn sm" href="#/guide">${icon("book", "sm")} Full getting started guide</a><button class="btn quiet sm" data-act="dismiss" data-k="setup">Hide this</button></div>
    </div>`;
  }

  // Ask for alerts in context, with a reason, instead of on launch.
  // iPhone app, Android phones and computers. iPhone Safari can't, so nothing shows there.
  function alertsCard(state) {
    if (state === "ask") {
      return `<div class="banner warn">${icon("alert")}<div class="grow"><b>Turn on call alerts</b><br><span class="muted">${IS_NATIVE ? "Get buzzed for new calls, PAR checks and Missing firefighters, even with the app closed." : "Get buzzed on this device for new calls, PAR checks and Missing firefighters, even with this page closed."}</span></div><button class="btn sm primary" data-act="alerts-on">Turn on</button></div>`;
    }
    if (state === "off" && !IS_NATIVE && !dismissed("alerts")) {
      return `<div class="banner warn">${icon("alert")}<div class="grow"><b>Call alerts are blocked</b><br><span class="muted">This browser is blocking notifications from this site. Allow them in the browser's site settings, then reload.</span></div><button class="iconbtn ghost" data-act="dismiss" data-k="alerts" aria-label="Hide">${icon("close", "sm")}</button></div>`;
    }
    if (state === "off" && IS_NATIVE && !dismissed("alerts")) {
      return `<div class="banner warn">${icon("alert")}<div class="grow"><b>Call alerts are off</b><br><span class="muted">Turn them on in iPhone Settings, Fire Ground, Notifications.</span></div><button class="btn sm" data-act="alerts-on">Settings</button><button class="iconbtn ghost" data-act="dismiss" data-k="alerts" aria-label="Hide">${icon("close", "sm")}</button></div>`;
    }
    return "";
  }

  // Three lines for regular members on how the board works.
  function howItWorks() {
    if (dismissed("howto")) return "";
    return `<div class="panel setup">
      <div class="h3">How it works</div>
      <div class="setup-steps">
        <div class="setup-step"><span class="tick num">1</span><span class="grow"><b>Paged?</b><small>Open the app and tap I'm responding on the incident.</small></span></div>
        <div class="setup-step"><span class="tick num">2</span><span class="grow"><b>On scene</b><small>Tap your name to change your status. Command sees it right away.</small></span></div>
        <div class="setup-step"><span class="tick num">3</span><span class="grow"><b>PAR called</b><small>Your phone sounds. Tap I'm accounted for.</small></span></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><a class="btn sm" href="#/guide">${icon("book", "sm")} Full guide</a><button class="btn quiet sm" data-act="dismiss" data-k="howto">Got it</button></div>
    </div>`;
  }

  const offClicks = bindActions(root, {
    "mfa-later": (b) => { try { sessionStorage.setItem("fgb_mfa_later", "1"); } catch { /* private mode */ } b.closest(".wrap")?.remove(); },
    start: () => startIncidentSheet(),
    switch: () => switchDeptSheet(),
    "alerts-on": async () => {
      const ok = await askForPush();
      if (ok && !IS_NATIVE) toast("Call alerts are on for this device.");
      else if (!ok && !IS_NATIVE) toast("Alerts weren't turned on. If you blocked them, allow notifications for this site in your browser settings.", true);
      paint().catch(() => {});
    },
    dismiss: (b) => { try { localStorage.setItem(dismissKey(b.dataset.k), "1"); } catch { /* private mode */ } paint().catch(() => {}); },
    respond: async (b) => {
      b.disabled = true;
      try { await S.api.joinIncident(b.dataset.id); go(`#/incident/${b.dataset.id}`); }
      catch (e) { toast(friendlyError(e), true); b.disabled = false; }
    },
    "export-incidents": async (b) => {
      b.disabled = true;
      try { await exportIncidents(); } catch (e) { toast(friendlyError(e), true); }
      b.disabled = false;
    },
    attend: async (b) => {
      try { await S.api.selfMarkAttendance(b.dataset.id); toast("Attendance recorded."); paint(); }
      catch (e) { toast(friendlyError(e), true); }
    },
  });
  root.innerHTML = '<div class="spinner"></div>';
  paint().catch((e) => { root.innerHTML = `<div class="wrap empty" style="padding-top:80px"><div class="h3">Could not load incidents</div><p>${esc(friendlyError(e))}</p><button class="btn" data-reload>Try again</button></div>${bottomNav("home")}`; });
  const unsub = S.api.subscribeDepartment(S.dept.id, () => paint().catch(() => {}));
  const tick = setInterval(() => root.querySelectorAll("[data-since]").forEach((el) => { el.textContent = elapsed(el.dataset.since); }), 15000);
  // Phones drop the live connection when locked. Catch up when the app comes back.
  const onVis = () => { if (document.visibilityState === "visible") paint().catch(() => {}); };
  document.addEventListener("visibilitychange", onVis);
  return () => { alive = false; offClicks(); unsub(); clearInterval(tick); document.removeEventListener("visibilitychange", onVis); };
}

/** Every incident as a spreadsheet, for fire reports and the year-end summary. */
async function exportIncidents() {
  const list = await S.api.listIncidents(S.dept.id, { limit: 2000 });
  const states = await Promise.all(list.map((i) => S.api.incidentState(i.id).catch(() => null)));
  const rows = [["Started", "Closed", "Duration (minutes)", "Name", "Call type", "Address", "Source", "Personnel", "Apparatus", "Mutual aid"]];
  list.forEach((inc, i) => {
    const st = states[i];
    const mins = inc.closed_at ? Math.round((new Date(inc.closed_at) - new Date(inc.started_at)) / 60000) : "";
    rows.push([
      new Date(inc.started_at).toISOString(), inc.closed_at ? new Date(inc.closed_at).toISOString() : "", mins,
      inc.name, inc.call_type || "", inc.address || "", inc.source,
      (st?.personnel || []).map((p) => p.name).join("; "), (st?.apparatus || []).map((a) => a.name).join("; "), (st?.mutualAid || []).map((m) => m.name).join("; "),
    ]);
  });
  download(`${S.dept.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-incidents-${todayISO()}.csv`, csv(rows), "text/csv");
  toast("Exported. Opens in Excel or Google Sheets.");
}

function activeCard(inc, st) {
  const p = st?.personnel || [];
  const n = (s) => p.filter((x) => x.status === s).length;
  const onScene = p.filter((x) => !["Responding", "OUT"].includes(x.status)).length;
  const meOn = p.some((x) => x.member_id === S.me.id);
  const missing = n("MISSING");
  return `<div class="active-wrap">
    <a class="active-card" href="#/incident/${inc.id}">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <span class="pill live">Live</span>
        <span class="pill" data-since="${inc.started_at}">${elapsed(inc.started_at)}</span>
        ${inc.par_started_at ? '<span class="pill par-pill">PAR in progress</span>' : ""}
        ${missing ? `<span class="pill bad">${missing} missing</span>` : ""}
        ${meOn ? '<span class="pill good">You\'re on the board</span>' : ""}
      </div>
      <div class="name">${esc(inc.name)}</div>
      <div class="muted">${esc(inc.address || t("No address"))}${inc.call_type && inc.call_type !== inc.name ? `, ${esc(inc.call_type)}` : ""}</div>
      <div class="counts">
        <span class="count"><b class="c-IN">${n("IN")}</b>In</span>
        <span class="count"><b>${onScene}</b>On scene</span>
        <span class="count"><b>${n("Responding")}</b>Responding</span>
        <span class="count"><b>${p.length}</b>Total</span>
      </div>
    </a>
    ${!meOn && hasAccess() ? `<button class="btn primary block respond" data-act="respond" data-id="${inc.id}">I'm responding</button>` : ""}
    ${bestDirections(inc) ? `<a class="btn block dir-btn" href="${esc(bestDirections(inc))}" target="_blank" rel="noopener noreferrer">${icon("pin", "sm")} Directions</a>` : ""}
  </div>`;
}

function startIncidentSheet() {
  const units = S.dept.settings?.apparatus || [];
  openSheet({
    title: "Start incident",
    body: `
      <div class="label">Call type</div>
      <div class="choice-grid" role="radiogroup" aria-label="Call type">${CALL_TYPES.map((c) => `
        <label class="choice"><input type="radio" name="call_type" value="${esc(c)}"><span>${esc(c)}</span></label>`).join("")}</div>
      <div style="margin-top:14px">${field("Address or location", input("address", "", 'placeholder="Start typing an address" autocomplete="off"'))}<input type="hidden" name="lat"><input type="hidden" name="lng"></div>
      ${units.length ? `<div class="label" style="margin-top:14px">Trucks responding</div>
        <div class="choice-grid">${units.map((u, i) => `<label class="choice"><input type="checkbox" name="unit_${i}"><span>${esc(u.name)}</span></label>`).join("")}</div>` : ""}
      <details style="margin-top:14px"><summary class="muted small">Give it a custom name</summary>
        <div style="margin-top:10px">${field("Incident name", input("name", "", 'placeholder="Defaults to the call type"'))}</div></details>
      <p class="hint">You go on the board as Staged. Your crew sees it on their phones right away.</p>`,
    submitLabel: "Start incident",
    errorText: friendlyError,
    onOpen: (el) => {
      const form = el.querySelector("form") || el;
      addressPicker(form.querySelector('[name="address"]'), { latEl: form.querySelector('[name="lat"]'), lngEl: form.querySelector('[name="lng"]') });
    },
    onSubmit: async (form) => {
      const f = formData(form);
      const name = f.name || f.call_type || "";
      if (!name) throw new Error("Pick a call type or give the incident a name.");
      const id = await S.api.startIncident(S.dept.id, { name, address: f.address, call_type: f.call_type });
      const lat = Number(f.lat), lng = Number(f.lng);
      if (f.lat && f.lng && Number.isFinite(lat) && Number.isFinite(lng)) await S.api.updateIncident(id, { lat, lng }).catch(() => {});
      S.api.notify("incident", id);
      const picked = units.filter((_, i) => f[`unit_${i}`]);
      await Promise.all(picked.map((u) => S.api.addApparatus(id, { name: u.name, kind: u.kind, status: "Responding" }).catch(() => {})));
      go(`#/incident/${id}`);
    },
  });
}

function switchDeptSheet() {
  const { el, close } = openSheet({
    title: "Switch department",
    body: `<div class="list">${S.memberships.map((m) => `
      <button class="row" data-id="${m.dept.id}">
        <div class="grow"><div class="title">${esc(m.dept.name)}</div><div class="meta">${esc(m.member.rank)}</div></div>
        ${m.dept.id === S.dept.id ? icon("check") : ""}
      </button>`).join("")}</div>
      <button class="btn block" style="margin-top:14px" data-join>Join another department</button>`,
  });
  el.addEventListener("click", (e) => {
    const r = e.target.closest("[data-id]");
    if (r) { setDept(S.memberships.find((m) => m.dept.id === r.dataset.id)); close(); go("#/"); }
    if (e.target.closest("[data-join]")) { close(); renderOnboarding(); }
  });
}

// ============================================================
// Department: members, invite, plan, integrations
// ============================================================
function deptView() {
  let alive = true;
  let members = [];
  let removed = [];
  let requests = [];

  const paint = async () => {
    [members, removed, requests] = await Promise.all([
      S.api.listMembers(S.dept.id),
      isOfficer() ? S.api.listRemoved(S.dept.id).catch(() => []) : Promise.resolve([]),
      isOfficer() && !S.api.isDemo ? S.api.listJoinRequests(S.dept.id).catch(() => []) : Promise.resolve([]),
    ]);
    if (!alive) return;
    const withAccount = members.filter((m) => m.user_id);
    const inviteLink = `${CONFIG.APP_URL}/#/join/${S.dept.invite_code}`;
    const d = S.dept;
    const paid = ["active", "trialing", "past_due"].includes(d.subscription_status);
    const locations = d.settings?.equipment_locations || ["Station"];
    const apparatus = d.settings?.apparatus || [];

    root.innerHTML = `
    ${demoStrip()}
    <div class="screen with-nav">
      <header class="topbar"><div class="wrap topbar-in"><h1>Department</h1></div></header>
      <div class="wrap" style="padding-top:16px">
        ${accessBanner()}
        <div class="cols" data-settings>
        <div class="col">
        ${requests.length ? `<section class="section">
          <div class="section-head"><div class="h2">Waiting for approval</div><span class="pill">${requests.length}</span></div>
          <div class="list">${requests.map((r) => `<div class="row">
            <div class="avatar" style="background:${colorFor(r.name)}">${esc(initials(r.name))}</div>
            <div class="grow"><div class="title">${esc(r.name)}</div><div class="meta">${esc(r.email || "")}${r.email ? ", " : ""}${esc(t("asked {x}", { x: ago(r.requested_at) }))}</div></div>
            <button class="btn sm primary" data-act="join-ok" data-id="${r.id}">Approve</button>
            <button class="btn sm" data-act="join-no" data-id="${r.id}" data-name="${esc(r.name)}">Decline</button>
          </div>`).join("")}</div>
          <p class="hint">Don't know someone? Decline them, then make a new invite code.</p>
        </section>` : ""}
        <section class="section">
          <div class="section-head"><div class="h2">Invite your crew</div></div>
          <div class="panel">
            <p class="muted small" style="margin-bottom:12px">Crew download the app or open the link, create an account, and enter this code.</p>
            <div class="code-box">${esc(d.invite_code)}</div>
            <div class="btn-row" style="margin-top:12px">
              <button class="btn" data-act="share-invite">${icon("share", "sm")} Share link</button>
              <button class="btn" data-act="qr">Show QR code</button>
            </div>
            <button class="btn block" style="margin-top:10px" data-act="poster">${icon("print", "sm")} Print a poster for the station</button>
            ${isOfficer() ? `<button class="btn quiet sm" style="margin-top:8px" data-act="new-code">Make a new code (old one stops working)</button>
            <label class="check" style="margin-top:12px"><input type="checkbox" data-join-approval ${d.join_approval ? "checked" : ""}> New people need approval</label>
            <p class="hint" style="margin-top:2px">When this is on, people who use the code wait until an officer approves them. They don't see anything until then.</p>` : ""}
          </div>
          <input type="hidden" id="invite-link" value="${esc(inviteLink)}">
        </section>
        <section class="section">
          <div class="section-head"><div class="h2">Respond without the app</div></div>
          <p class="muted" style="margin:-4px 0 10px">${t("Anyone on the roster with their cell number saved can respond to a call without the app.")}</p>
          <div class="panel set-list">
            <div class="set-row"><div class="set-txt"><div class="set-t">${t("Respond")}</div><div class="set-m">${t("Text R to go on the board as responding")}</div></div><div class="set-ctl"><span class="key-chip">R</span></div></div>
            <div class="set-row"><div class="set-txt"><div class="set-t">${t("Confirm a PAR")}</div><div class="set-m">${t("Text PAR when a PAR check is called")}</div></div><div class="set-ctl"><span class="key-chip">PAR</span></div></div>
            <div class="set-row"><div class="set-txt"><div class="set-t">${t("No texting?")}</div><div class="set-m">${t("Call and press 1 to respond, or 2 to confirm a PAR")}</div></div><div class="set-ctl"><span class="key-chip">${t("Call")}</span></div></div>
            <div class="set-row"><div class="set-txt"><div class="set-t">${t("The number")}</div><div class="set-m">${t("Save it in everyone's phone as Fire Ground Board")}</div></div>
              <div class="set-ctl"><a class="btn sm" href="sms:${esc(CONFIG.RESPOND_TEL)}">${esc(CONFIG.RESPOND_PHONE)}</a></div></div>
          </div>
          <p class="hint" style="margin-top:8px">${t("It matches their number to the roster, so the cell on their profile has to be right. Good for members with flip phones or no data.")}</p>
        </section>

        <section class="section">
          <div class="section-head"><div class="h2">Members</div><span class="muted small">${withAccount.length} with the app</span></div>
          <div class="list">${withAccount.map((m) => `
            <button class="row" data-act="member" data-id="${m.id}">
              <div class="avatar" style="background:${colorFor(m.name)}">${esc(initials(m.name))}</div>
              <div class="grow"><div class="title">${esc(m.name)}${m.user_id === S.user.id ? ' <span class="faint" style="font-weight:600">(you)</span>' : ""}</div>
              <div class="meta">${esc(m.rank)}${m.crew ? `, ${esc(m.crew)}` : ""}${isAway(m) ? ` · <span class="away">${esc(m.away_until ? t("Away until {d}", { d: dateLabel(m.away_until + "T12:00:00") }) : t("Away"))}</span>` : ""}</div></div>
              ${m.role !== "member" ? `<span class="pill">${m.role === "owner" ? "Owner" : "Officer"}</span>` : ""}
            </button>`).join("")}</div>
          <p class="hint">Owners manage billing and roles. Officers run incidents and records. Members join boards and update their own status. People without the app live in Records, Roster.</p>
          ${isOfficer() && removed.length ? `<details class="more" style="margin-top:12px"><summary class="muted small">Removed people (${removed.length})</summary>
            <div class="list" style="margin-top:10px">${removed.map((r) => `<div class="row"><div class="grow"><div class="title">${esc(r.name)}</div><div class="meta">Removed ${esc(ago(r.removed_at))}. They can't rejoin with the code.</div></div><button class="btn sm" data-act="allow-back" data-id="${r.id}">Allow back</button></div>`).join("")}</div></details>` : ""}
        </section>

        </div>
        <div class="col">
        ${IS_NATIVE ? "" : `<section class="section">
          <div class="section-head"><div class="h2">Plan</div></div>
          <a class="panel plan-summary" href="#/plan">
            <span class="grow"><b>${esc(planLabel())}</b>
            <small>${d.seat_count} member${d.seat_count === 1 ? "" : "s"} with the app${d.current_period_end && paid ? `, renews ${dateLabel(d.current_period_end)}` : ""}</small></span>
            <span class="btn sm ${paid ? "" : "primary"}">${paid ? "View plan" : isOwner() ? "Choose a plan" : "View plan"}</span>
          </a>
        </section>`}

        ${(isOwner() || S.api.isDemo) && !IS_NATIVE ? `<section class="section">
          <div class="section-head"><div class="h2">${esc(t("Refer a department"))}</div></div>
          <div data-referral><div class="spinner"></div></div>
        </section>` : ""}

        ${isOfficer() ? `
        <section class="section">
          <div class="section-head"><div class="h2">Scanner feed</div></div>
          <form class="panel" id="scanner-form" novalidate>
            <p class="muted small" style="margin-bottom:12px">Paste a live audio stream (Broadcastify, your county's stream) and crew can listen from the incident screen.</p>
            ${field("Stream URL", input("scanner_url", d.scanner_url || "", 'type="url" placeholder="https://..." autocapitalize="off"'))}
            ${field("Label", input("scanner_label", d.scanner_label || "", 'placeholder="e.g. County fire dispatch"'))}
            <button class="btn block" style="margin-top:14px">Save scanner feed</button>
          </form>
        </section>` : ""}

        ${isOwner() ? `
        <section class="section">
          <div class="section-head"><div class="h2">Connections</div></div>
          <a class="panel plan-summary" href="#/connections">
            <span class="grow"><b>Dispatch, group chat and calendar</b>
            <small>Start calls from dispatch pages and emails, post alerts to your group chat, and share the training calendar.</small></span>
            <span class="btn sm">Set up</span>
          </a>
        </section>` : ""}

        ${isOfficer() ? `
        <section class="section">
          <div class="section-head"><div class="h2">Trucks</div><button class="btn sm" data-act="trucks-import">${icon("upload", "sm")} Import</button></div>
          <div class="panel">
            <p class="muted small" style="margin-bottom:12px">Your department's apparatus. They show up as one-tap choices when you start an incident.</p>
            ${apparatus.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px">${apparatus.map((a, i) => `<span class="chip">${icon("truck", "sm")}${esc(a.name)} <button data-act="app-del" data-i="${i}" aria-label="Remove ${esc(a.name)}" class="faint">${icon("close", "sm")}</button></span>`).join("")}</div>` : ""}
            <form id="app-form" class="grid2" style="margin-top:12px;grid-template-columns:1fr auto auto" novalidate>
              <input class="input" name="name" placeholder="e.g. Engine 1" maxlength="40">
              ${select("kind", APP_KINDS, "Engine", 'aria-label="Type"')}
              <button class="btn">Add</button>
            </form>
          </div>
        </section>

        <section class="section">
          <div class="section-head"><div class="h2">Equipment locations</div></div>
          <div class="panel">
            <div style="display:flex;flex-wrap:wrap;gap:6px">${locations.map((l, i) => `<span class="chip">${esc(l)}${i ? ` <button data-act="loc-del" data-i="${i}" aria-label="Remove ${esc(l)}" class="faint">${icon("close", "sm")}</button>` : ""}</span>`).join("")}</div>
            <form id="loc-form" style="display:flex;gap:8px;margin-top:12px" novalidate>
              <input class="input" name="loc" placeholder="e.g. Engine 1, Bay 2">
              <button class="btn">Add</button>
            </form>
          </div>
        </section>

        <section class="section">
          <div class="section-head"><div class="h2">Department name</div></div>
          <form class="panel" id="name-form" novalidate style="display:flex;gap:8px">
            <input class="input" name="name" value="${esc(d.name)}">
            <button class="btn">Save</button>
          </form>
        </section>` : ""}

        <section class="section" style="margin-bottom:40px" data-nav-skip="1">
          <button class="btn danger block" data-act="leave">Leave ${esc(d.name)}</button>
        </section>
        </div>
        </div>
      </div>
    </div>
    ${bottomNav("dept")}`;
    settingsLayout(root, ["Plan", "Refer a department", "Waiting for approval", "Invite your crew", "Members", "Trucks", "Equipment locations", "Connections", "Scanner feed", "Department name"]);
    const refEl = root.querySelector("[data-referral]");
    if (refEl) referralHtml().then((h) => { if (refEl.isConnected) refEl.innerHTML = h || `<p class="muted">${esc(t("Your referral link isn't ready yet. Check back in a minute."))}</p>`; });
    bindForms();
  };

  function printPoster() {
    const link = `${CONFIG.APP_URL}/#/join/${S.dept.invite_code}`;
    const qr = window.qrcode(0, "M");
    qr.addData(link);
    qr.make();
    const w = window.open("", "_blank");
    if (!w) return toast("Allow pop-ups to print the poster.", true);
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(t("Join {dept} on Fire Ground Board", { dept: S.dept.name }))}</title>
      <style>
        @page { size: letter; margin: 0.6in; }
        body { font-family: "Arial Narrow", Arial, sans-serif; color: #111; text-align: center; margin: 0; }
        img.logo { width: 70%; margin: 10px auto 26px; display: block; }
        h1 { font-size: 40px; margin: 0 0 6px; }
        p { font-size: 20px; margin: 6px 0; }
        .qr { width: 3.6in; margin: 26px auto 18px; }
        .qr svg { width: 100%; height: auto; }
        .code { font-size: 54px; font-weight: 800; letter-spacing: 10px; border: 3px dashed #111; display: inline-block; padding: 10px 26px; margin: 8px 0 20px; }
        ol { text-align: left; font-size: 19px; max-width: 5.6in; margin: 0 auto; line-height: 1.5; }
      </style></head><body>
      <img class="logo" src="${location.origin}${location.pathname.replace(/[^/]*$/, "")}img/logo.png" alt="Fire Ground Board">
      <h1>${esc(S.dept.name)}</h1>
      <p>${t("Get on the accountability board")}</p>
      <div class="qr">${qr.createSvgTag({ cellSize: 8, margin: 0, scalable: true })}</div>
      <div class="code">${esc(S.dept.invite_code)}</div>
      <ol>
        <li>${esc(t("Scan the code with your phone camera, or go to {url}", { url: CONFIG.APP_URL.replace(/^https?:\/\//, "") }))}</li>
        <li>${t("Create an account with your email")}</li>
        <li>${t("Enter the code above if it isn't filled in")}</li>
        <li>${t("Add the app to your home screen so it's one tap away on a call")}</li>
      </ol>
      </body></html>`);
    w.document.close();
    const img = w.document.querySelector("img.logo");
    const ready = img && !img.complete ? new Promise((r) => { img.onload = r; img.onerror = r; }) : Promise.resolve();
    ready.then(() => setTimeout(() => { w.focus(); w.print(); }, 200));
  }

  function bindForms() {
    root.querySelector("#scanner-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = formData(e.target);
      if (f.scanner_url && !/^https:\/\//i.test(f.scanner_url)) return toast("Stream URL must start with https://", true);
      try {
        await S.api.updateDepartment(S.dept.id, { scanner_url: f.scanner_url || null, scanner_label: f.scanner_label || null });
        await refreshDept();
        toast("Scanner feed saved.");
      } catch (ex) { toast(friendlyError(ex), true); }
    });
    root.querySelector("#loc-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const v = formData(e.target).loc;
      if (!v) return;
      const locs = [...(S.dept.settings?.equipment_locations || ["Station"])];
      if (locs.includes(v)) return toast("That location already exists.", true);
      locs.push(v.slice(0, 40));
      await saveSettings({ ...S.dept.settings, equipment_locations: locs });
    });
    root.querySelector("#app-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = formData(e.target);
      if (!f.name) return toast("Enter the truck's name, like Engine 1.", true);
      const list = [...(S.dept.settings?.apparatus || [])];
      if (list.some((a) => a.name.toLowerCase() === f.name.toLowerCase())) return toast("That truck is already on the list.", true);
      if (list.length >= 30) return toast("That's the limit of 30 trucks.", true);
      list.push({ name: f.name.slice(0, 40), kind: f.kind });
      await saveSettings({ ...S.dept.settings, apparatus: list });
    });
    root.querySelector("[data-join-approval]")?.addEventListener("change", async (e) => {
      const on = e.target.checked;
      try {
        if (S.api.isDemo) throw new Error("Not available in the demo.");
        await S.api.setJoinApproval(S.dept.id, on);
        await refreshDept();
        toast(on ? "New people now wait for approval." : "Anyone with the code joins right away.");
      } catch (ex) { e.target.checked = !on; toast(friendlyError(ex), true); }
    });
    root.querySelector("#name-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const { name } = formData(e.target);
      if (name.length < 2) return toast("Name is too short.", true);
      try { await S.api.updateDepartment(S.dept.id, { name }); await refreshDept(); toast("Name saved."); }
      catch (ex) { toast(friendlyError(ex), true); }
    });
  }

  async function saveSettings(settings) {
    try { await S.api.updateDepartment(S.dept.id, { settings }); await refreshDept(); }
    catch (ex) { toast(friendlyError(ex), true); }
  }

  const off = bindActions(root, {
    "ref-copy": async () => { const v = root.querySelector("[data-ref-link]")?.value; if (v) { await copyText(v); toast(t("Link copied.")); } },
    "ref-share": async () => {
      const link = root.querySelector("[data-ref-link]")?.value;
      if (!link) return;
      const text = t("We use Fire Ground Board for accountability on calls and our training records. Sign up with this link and your first month is free:");
      if (navigator.share) { try { await navigator.share({ title: "Fire Ground Board", text, url: link }); return; } catch { /* cancelled */ } }
      await copyText(`${text}\n${link}`); toast(t("Link copied."));
    },
    "share-invite": async () => {
      const link = root.querySelector("#invite-link").value;
      const text = `${t("Join {dept} on Fire Ground Board. Invite code: {code}", { dept: S.dept.name, code: S.dept.invite_code })}\n${link}`;
      if (navigator.share) { try { await navigator.share({ title: t("Fire Ground Board invite"), text }); return; } catch { /* cancelled */ } }
      if (await copyText(text)) toast("Invite copied. Paste it in your group chat.");
    },
    qr: () => {
      const link = root.querySelector("#invite-link").value;
      const qr = window.qrcode(0, "M");
      qr.addData(link);
      qr.make();
      openSheet({ title: "Scan to join", body: `<div class="qr">${qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true })}</div><div class="code-box" style="margin-top:14px">${esc(S.dept.invite_code)}</div>` });
    },
    "new-code": async () => {
      if (!(await confirmSheet({ title: "Make a new invite code?", message: "The current code and link stop working. People already in the department are not affected.", confirmLabel: "Make new code" }))) return;
      try { await S.api.regenerateInvite(S.dept.id); await refreshDept(); toast("New invite code ready."); }
      catch (e) { toast(friendlyError(e), true); }
    },
    member: (b) => memberSheet(members.find((m) => m.id === b.dataset.id)),
    "join-ok": async (b) => {
      b.disabled = true;
      try { await S.api.approveJoin(b.dataset.id, S.dept.id); toast("Approved. They're in."); await refreshDept(); paint().catch(() => {}); }
      catch (e) { toast(friendlyError(e), true); b.disabled = false; }
    },
    "join-no": async (b) => {
      if (!(await confirmSheet({ title: t("Decline {name}?", { name: b.dataset.name }), message: "They won't be able to ask again with the code unless you allow them back. If you don't know them, make a new invite code too.", confirmLabel: "Decline", danger: true }))) return;
      try { await S.api.declineJoin(b.dataset.id); toast("Declined."); paint().catch(() => {}); }
      catch (e) { toast(friendlyError(e), true); }
    },
    "allow-back": async (b) => {
      try { await S.api.allowBack(b.dataset.id); toast("They can rejoin with the invite code now."); paint(); }
      catch (e) { toast(friendlyError(e), true); }
    },
    poster: () => printPoster(),
    "trucks-import": () => openImport("trucks", async () => { await refreshDept(); paint().catch(() => {}); }),
    "app-del": async (b) => {
      const list = [...(S.dept.settings?.apparatus || [])];
      list.splice(Number(b.dataset.i), 1);
      await saveSettings({ ...S.dept.settings, apparatus: list });
    },
    "loc-del": async (b) => {
      const locs = [...(S.dept.settings?.equipment_locations || [])];
      locs.splice(Number(b.dataset.i), 1);
      await saveSettings({ ...S.dept.settings, equipment_locations: locs });
    },
    leave: async () => {
      if (!(await confirmSheet({ title: `Leave ${S.dept.name}?`, message: "You'll lose access to its incidents and records. An officer can invite you back.", confirmLabel: "Leave department", danger: true }))) return;
      try {
        await S.api.leaveDepartment(S.dept.id);
        localStorage.removeItem("fgb_dept");
        location.hash = "#/";
        await afterSignIn();
      } catch (e) { toast(friendlyError(e), true); }
    },
  });

  function memberSheet(m) {
    if (!m) return;
    const self = m.user_id === S.user.id;
    const actions = [];
    actions.push(`<button class="option" data-a="profile">View profile</button>`);
    if (isOwner() && !self) {
      if (m.role !== "owner") actions.push(`<button class="option" data-a="owner">Make owner</button>`);
      if (m.role !== "officer") actions.push(`<button class="option" data-a="officer">Make officer</button>`);
      if (m.role !== "member") actions.push(`<button class="option" data-a="member">Make member</button>`);
    }
    if (isOfficer() && !self && m.role !== "owner" && (m.role !== "officer" || isOwner())) {
      actions.push(`<button class="option c-bad" data-a="remove">Remove from department</button>`);
    }
    if (isOwner() && !self && m.user_id && !S.api.isDemo) actions.push(`<button class="option" data-a="mfa-reset">Reset two-step sign-in (lost phone)</button>`);
    const { el, close } = openSheet({ title: m.name, body: actions.join("") });
    el.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (!a) return;
      close();
      try {
        if (a === "profile") return openMemberProfile(m.id, () => paint());
        if (a === "mfa-reset") {
          if (!(await confirmSheet({ title: `Reset ${m.name}'s two-step sign-in?`, message: "Only do this if they lost the phone with their authenticator app and you've talked to them. They'll sign in with just their email code and can turn it back on.", confirmLabel: "Reset" }))) return;
          const r = await S.api.mfaReset({ dept_id: S.dept.id, member_id: m.id });
          return toast(r.removed ? `${m.name} can sign in with their email code now.` : `${m.name} didn't have two-step sign-in on.`);
        }
        if (a === "remove") {
          if (!(await confirmSheet({ title: `Remove ${m.name}?`, message: "They lose access right away, stop counting as a paid member, and can't rejoin with the invite code unless you allow it.", confirmLabel: "Remove", danger: true }))) return;
          await S.api.removeMember(m.id, S.dept.id);
          toast(`${m.name} removed.`);
        } else {
          await S.api.setRole(m.id, a);
          toast(`${m.name} is now ${a === "owner" ? "an owner" : a === "officer" ? "an officer" : "a member"}.`);
        }
        await refreshDept();
        if (alive) paint().catch(() => {});
      } catch (ex) { toast(friendlyError(ex), true); }
    });
  }

  root.innerHTML = '<div class="spinner"></div>';
  paint().catch((e) => toast(friendlyError(e), true));
  return () => { alive = false; off(); };
}

// ============================================================
// Plan: pick monthly or yearly, pay, or manage billing. Web only.
// Apple doesn't allow paying outside the App Store inside an iPhone app,
// so the iPhone app never shows this screen.
// ============================================================
function planView() {
  let alive = true;
  let owner = null;
  let pick = null; // plan size chosen before checkout (25, 50 or 100)

  const paint = async () => {
    const d = S.dept;
    const P = CONFIG.PRICING;
    if (!owner) {
      const members = await S.api.listMembers(d.id).catch(() => []);
      owner = members.find((m) => m.role === "owner") || null;
    }
    if (!alive) return;
    const status = d.subscription_status || "none";
    const subscribed = ["active", "trialing", "past_due"].includes(status);
    const used = Math.max(1, d.seat_count || 0);
    const fits = planForPeople(used);
    if (pick === null) pick = Math.max(fits.max, planBySize(d.seats_paid)?.max || 0);
    if (pick < fits.max) pick = fits.max;
    const chosen = planBySize(pick) || fits;
    const left = daysUntil(d.trial_ends_at);
    const inTrial = left > 0;
    const yearly = d.plan_interval === "year";
    const current = planBySize(d.seats_billed) || planForPeople(d.seat_count || 1);
    const planName = d.plan_custom ? t("Custom plan") : t("{plan} plan", { plan: t(current.name) });
    const amount = d.plan_amount != null ? Number(d.plan_amount) : (yearly ? current.year : current.month);
    const cost = d.plan_interval ? t(yearly ? "{x} a year" : "{x} a month", { x: money(amount) }) : "";
    const whoLine = d.plan_custom ? t("Custom plan, {cost} plus tax.", { cost })
      : t("Up to {n} people, {cost} plus tax.", { n: current.max, cost });
    const ownerName = owner ? (owner.user_id === S.user.id ? t("you") : owner.name) : t("the department owner");

    // ---- where things stand ----
    let tone = "";
    let title = "";
    let line = "";
    let bar = "";
    if (status === "past_due") {
      tone = "warn";
      title = "Payment overdue";
      const until = d.past_due_since ? new Date(new Date(d.past_due_since).getTime() + 14 * 86400000) : null;
      line = [
        t(d.plan_invoice ? "The invoice hasn't been paid yet." : "Your last card payment didn't go through."),
        until && until > new Date() ? t("The board keeps working until {d}.", { d: dateLabel(until) }) : t("New incidents are paused until it's paid."),
        isOwner() ? t("Open billing to pay or update your card.") : esc(t("Let {name} know.", { name: ownerName })),
      ].join(" ");
    } else if (status === "active") {
      tone = "good";
      title = planName;
      line = [
        whoLine,
        t(d.plan_invoice ? "Paid by invoice." : "Paid by card."),
        d.plan_cancel_at ? `<b class="text">${t("Ends {d}.", { d: dateLabel(d.plan_cancel_at) })}</b>` : d.current_period_end ? t("Renews {d}.", { d: dateLabel(d.current_period_end) }) : "",
      ].join(" ");
    } else if (status === "trialing") {
      tone = "good";
      title = t("{plan} is set up", { plan: planName });
      line = [
        inTrial ? t("Billing starts when your free trial ends on {d}.", { d: dateLabel(d.trial_ends_at) }) : t("Billing starts now."),
        cost ? whoLine : "",
        d.plan_cancel_at ? `<b class="text">${t("Set to end {d}.", { d: dateLabel(d.plan_cancel_at) })}</b>` : "",
      ].join(" ");
    } else if (inTrial) {
      title = `Free trial: ${left} day${left === 1 ? "" : "s"} left`;
      line = `Ends ${dateLabel(d.trial_ends_at)}. No card on file and nothing is charged until you choose a plan.`;
      const usedDays = Math.min(P.trialDays, Math.max(0, P.trialDays - left));
      bar = `<div class="trial-bar" role="img" aria-label="${usedDays} of ${P.trialDays} trial days used"><i style="width:${Math.round((usedDays / P.trialDays) * 100)}%"></i></div>`;
    } else {
      tone = "bad";
      title = status === "canceled" ? "Your plan has ended" : "Your free trial has ended";
      line = `${t("New incidents are paused. Your records are safe and still readable.")} ${isOwner() ? t("Choose a plan below to turn everything back on.") : esc(t("Ask {name} to choose a plan.", { name: ownerName }))}`;
    }

    const sizeCard = (p) => {
      const tooSmall = p.max < fits.max;
      const on = p.max === chosen.max;
      return `<button type="button" class="plan-card size ${on ? "best on" : ""}" data-act="size-set" data-n="${p.max}" ${tooSmall ? "disabled" : ""} aria-pressed="${on}">
        <div class="plan-top"><span class="plan-name">${esc(t(p.name))}</span><span class="pill">${esc(t("Up to {n} people", { n: p.max }))}</span></div>
        <div class="plan-price"><b>${money(p.year)}</b><span>${t("a year")}<br>${t("or {x} a month", { x: money(p.month) })}</span></div>
        ${tooSmall ? `<div class="faint small">${t("You have {n} people signed in", { n: used })}</div>` : `<div class="muted small">${t("Works out to {x} a month on yearly", { x: money(Math.round(p.year / 12)) })}</div>`}
      </button>`;
    };
    const founding = P.foundingUntil && new Date() < new Date(P.foundingUntil + "T23:59:59");
    const included = ["Every feature, for everyone on your crew", "Roster, training and equipment records", "Free iPhone app, works on any phone's browser too", "Pay by card, or by invoice for your treasurer"];

    const choose = !subscribed || status === "canceled";
    const bigDept = (d.seat_count || 0) >= P.quoteFrom && !d.plan_custom;
    root.innerHTML = `
    ${demoStrip()}
    <div class="screen with-nav">
      <header class="topbar"><div class="wrap topbar-in"><h1>Plan</h1></div></header>
      <div class="wrap plan-page" style="padding-top:16px">
        <section class="plan-status panel ${tone}">
          <div class="h2">${title}</div>
          ${bar}
          <p>${line}</p>
        </section>

        ${choose ? `
        <section class="section">
          <div class="section-head"><div class="h2">Choose a plan</div></div>
          <p class="muted" style="margin:4px 0 14px">${t("One flat price for your whole department. Everyone who signs in to the app is included, and roster names for people without the app are free.")}</p>
          ${bigDept ? `<div class="quote panel" style="border-left-color:var(--gold)">
            <div class="grow">
              <div class="h3">${t("{n} people signed in. You get a custom plan.", { n: d.seat_count })}</div>
              <p class="muted small">${t("Departments with more than {n} people get pricing set up with us, with one invoice for every station. The board keeps working while we sort it out.", { n: P.quoteFrom - 1 })}</p>
            </div>
            ${isOwner() ? `<button class="btn primary" data-act="quote">${icon("mail", "sm")} Get a quote</button>` : ""}
          </div>` : `
          <div class="plans sizes">${P.plans.map(sizeCard).join("")}</div>
          <ul class="plan-list included">${included.map((x) => `<li>${icon("check", "sm")}${esc(t(x))}</li>`).join("")}</ul>
          ${founding ? `<div class="banner founding">${icon("shield")}<div class="grow"><b>${t("Founding price")}</b> ${esc(t("Sign up before {d} and your price is locked for 3 years.", { d: dateLabel(P.foundingUntil + "T12:00:00") }))}</div></div>` : ""}
          ${isOwner() ? `<div class="stack plan-buy">
            <button class="btn primary block" data-act="checkout" data-plan="annual">${esc(t("Choose yearly: {x} a year", { x: money(chosen.year) }))}</button>
            <button class="btn block" data-act="checkout" data-plan="monthly">${esc(t("Choose monthly: {x} a month", { x: money(chosen.month) }))}</button>
            <button class="btn quiet block sm" data-act="invoice">Pay by invoice instead (cheque or EFT)</button>
          </div>` : ""}`}
          ${bigDept ? "" : isOwner() ? `<p class="secure">${icon("lock", "sm")}<span>Secure checkout by Stripe. ${esc(P.currency)}, ${esc(P.taxNote)}. ${inTrial ? `Nothing is charged until your trial ends on ${dateLabel(d.trial_ends_at)}.` : "You're charged today."} Cancel any time.</span></p>`
            : `<div class="banner" style="margin-top:14px">${icon("user")}<div class="grow">Only ${esc(ownerName)} can choose the plan. Send them this page.</div></div>`}
        </section>` : `
        <section class="section">
          <div class="cols">
            <div class="col">
              <div class="panel">
                <div class="h3">Billing</div>
                <p class="muted small" style="margin:6px 0 14px">Update your card, pay an invoice, download receipts, switch between monthly and yearly, or cancel.</p>
                ${isOwner() ? `<button class="btn primary block" data-act="portal">${icon("card", "sm")} Open billing</button>` : `<p class="muted small">Only ${esc(ownerName)} can change billing.</p>`}
              </div>
            </div>
            <div class="col">
              ${sizePanel()}
            </div>
          </div>
        </section>`}

        ${bigDept && choose ? "" : `<section class="section">
          <div class="quote panel">
            <div class="grow">
              <div class="h3">${t("County, regional service or more than {n} people?", { n: P.quoteFrom - 1 })}</div>
              <p class="muted small">We set up one plan for every station, with one invoice and pricing that fits your budget. Tell us about your service and we'll send a quote.</p>
            </div>
            <button class="btn" data-act="quote">${icon("mail", "sm")} Get a quote</button>
          </div>
        </section>`}

        <section class="section" style="margin-bottom:40px">
          <div class="section-head"><div class="h2">Questions</div></div>
          <div class="panel faq-list">
            ${faq("Who counts toward our plan size?", "People who sign in to the app. Names you add to the roster for people without the app are free and don't count.")}
            ${faq("What if we grow past our plan size?", "Nobody is ever locked out of the board. Your plan moves up a size at your next renewal, and we let you know first. Nothing extra is charged before then.")}
            ${faq("Is there a limit on what we pay?", t("Yes. A department with up to {p} people never pays more than {y} a year or {m} a month, plus tax. Bigger departments and counties get a quote.", { p: P.plans[P.plans.length - 1].max, y: money(P.plans[P.plans.length - 1].year), m: money(P.plans[P.plans.length - 1].month) }))}
            ${faq("Can we change our plan size?", "Yes, any time in Plan. The new size applies from your next renewal. You can't pick a size smaller than the people signed in. Remove people who've left in Department first.")}
            ${founding ? faq("Is the price locked in?", t("Departments that sign up before {d} keep their price for 3 years.", { d: dateLabel(P.foundingUntil + "T12:00:00") })) : ""}
            ${faq("Can we pay by cheque or EFT?", `Yes. Choose Pay by invoice. We email a yearly invoice your treasurer can pay within 30 days.`)}
            ${faq("Is tax included?", `Prices are in ${esc(P.currency)}, plus tax where it applies.`)}
            ${faq("Can we switch or cancel?", "Any time, in Open billing. If you cancel, the board keeps working until the end of what you've paid for.")}
            ${faq("What if we stop paying?", "The board goes read-only. Nothing is deleted and you can still close active incidents. Pick a plan again and everything turns back on.")}
            <p class="muted small" style="padding-top:12px">Something else? Email <a href="mailto:${CONFIG.SUPPORT_EMAIL}">${CONFIG.SUPPORT_EMAIL}</a>.</p>
          </div>
        </section>
      </div>
    </div>
    ${bottomNav("plan")}`;
  };

  const faq = (q, a) => `<details class="faq"><summary>${q}</summary><p>${a}</p></details>`;

  // ---- plan size on an active plan ----
  function sizePanel() {
    const d = S.dept;
    const used = d.seat_count || 0;
    const size = planBySize(d.seats_billed) || planForPeople(used || 1);
    const pct = Math.min(100, Math.round((Math.min(used, size.max) / size.max) * 100));
    return `<div class="panel">
      <div class="h3">Plan size</div>
      ${d.plan_custom ? `<p class="muted small" style="margin:6px 0 14px">${t("Custom plan. {u} people signed in. Email us to change it.", { u: used })}</p>
        <a class="btn block" href="mailto:${CONFIG.SUPPORT_EMAIL}?subject=${encodeURIComponent(`Fire Ground plan: ${d.name}`)}">${icon("mail", "sm")} Email us</a>` : `
      <div class="seat-meter" role="img" aria-label="${used} of ${size.max}"><i style="width:${pct}%"></i></div>
      <p class="small" style="margin:8px 0 2px"><b>${t("{u} people signed in. Your plan covers up to {b}.", { u: used, b: size.max })}</b></p>
      <p class="muted small" style="margin:0 0 14px">${used > size.max ? t("You've grown past your plan size. It moves up at your next renewal.") : t("If you grow past that, nobody is locked out. Your plan moves up a size at renewal.")}</p>
      ${isOwner() ? `<button class="btn block" data-act="seats">${icon("user", "sm")} Change plan size</button>` : ""}`}
      <a class="btn quiet block sm" href="#/dept" style="margin-top:8px">Manage people in Department</a>
    </div>`;
  }

  function seatsSheet() {
    const P = CONFIG.PRICING;
    const d = S.dept;
    const fits = planForPeople(Math.max(1, d.seat_count || 0));
    const current = planBySize(d.seats_billed) || fits;
    let v = Math.max(fits.max, current.max);
    const yearly = d.plan_interval === "year";
    const { el, close } = openSheet({
      title: "Change plan size",
      body: `<p class="muted small" style="margin-bottom:14px">${t("{u} people are signed in. The new size applies from your next renewal.", { u: d.seat_count || 0 })}</p>
        <div class="stack" role="radiogroup" aria-label="Plan size">${P.plans.map((p) => `
          <button type="button" class="option" data-n="${p.max}" role="radio" ${p.max < fits.max ? "disabled" : ""}>
            <span class="grow"><b>${esc(t(p.name))}</b> · ${esc(t("Up to {n} people", { n: p.max }))}</span>
            <small>${yearly ? t("{x} a year", { x: money(p.year) }) : t("{x} a month", { x: money(p.month) })}</small>
          </button>`).join("")}</div>`,
      submitLabel: "Save plan size",
      errorText: friendlyError,
      onSubmit: async () => {
        if (S.api.isDemo) { toast("Payments are turned off in the demo."); return; }
        await S.api.billing("seats", d.id, { seats: v });
        await refreshDept();
        toast(t("Saved. From your next renewal, your plan covers up to {n} people.", { n: v }));
        paint().catch(() => {});
      },
    });
    const opts = el.querySelectorAll("[data-n]");
    const show = () => opts.forEach((o) => { const on = Number(o.dataset.n) === v; o.classList.toggle("on", on); o.setAttribute("aria-checked", String(on)); });
    opts.forEach((o) => o.addEventListener("click", () => { v = Number(o.dataset.n); show(); }));
    show();
    return { close };
  }

  function invoiceSheet() {
    const PROV = ["ON", "QC", "NS", "NB", "MB", "SK", "AB", "BC", "PE", "NL", "YT", "NT", "NU"];
    openSheet({
      title: "Pay by invoice",
      body: `<p class="muted small" style="margin-bottom:14px">We email a yearly invoice (${money((planBySize(pick) || planForPeople(S.dept.seat_count || 1)).year)} for your department) your treasurer or municipality can pay by cheque or EFT. Due in 30 days.${daysUntil(S.dept.trial_ends_at) > 2 ? " <span>The first one is sent when your free trial ends.</span>" : ""}</p>
        ${field("Bill to", input("org", S.dept.name, 'placeholder="Department or municipality name"'))}
        ${field("Invoice email", input("email", S.user.email || "", 'type="email" inputmode="email" placeholder="treasurer@township.ca"'), "Usually your treasurer or clerk")}
        ${field("Street address", input("line1", "", 'autocomplete="address-line1"'))}
        <div class="grid2">${field("Town", input("city", "", 'autocomplete="address-level2"'))}${field("Province", select("province", PROV, "ON"))}</div>
        <div class="grid2">${field("Postal code", input("postal", "", 'autocomplete="postal-code" autocapitalize="characters" maxlength="7"'))}${field("PO number", input("po", "", 'placeholder="Optional"'))}</div>`,
      submitLabel: "Send invoices to this address",
      errorText: friendlyError,
      onSubmit: async (form) => {
        const f = formData(form);
        if (!/^\S+@\S+\.\S+$/.test(f.email)) throw new Error("Enter the email where invoices should go.");
        if (!f.line1 || !f.city || !f.postal) throw new Error("Enter the full billing address.");
        await S.api.billing("invoice", S.dept.id, { ...f, seats: pick });
        await refreshDept();
        toast(`Done. Invoices go to ${f.email}.`);
      },
    });
  }

  function quoteSheet() {
    const PROV = ["ON", "QC", "NS", "NB", "MB", "SK", "AB", "BC", "PE", "NL", "YT", "NT", "NU", "Outside Canada"];
    openSheet({
      title: "Get a quote",
      body: `<p class="muted small" style="margin-bottom:14px">For counties, regional services and big departments. Tell us about your service and we reply within one business day.</p>
        ${field("Service or department", input("org", S.dept.name))}
        <div class="grid2">${field("Stations", input("stations", "", 'inputmode="numeric" placeholder="e.g. 6"'))}${field("People", input("people", String(S.dept.seat_count || ""), 'inputmode="numeric"'))}</div>
        <div class="grid2">${field("Your name", input("name", S.me?.name || ""))}${field("Province", select("province", PROV, "ON"))}</div>
        ${field("Phone", input("phone", S.me?.phone || "", 'type="tel" inputmode="tel" placeholder="Optional"'))}
        ${field("Anything else", textarea("notes", "", 'placeholder="Budget timing, how you pay, what you use now"'))}`,
      submitLabel: "Send request",
      errorText: friendlyError,
      onSubmit: async (form) => {
        const f = formData(form);
        if (!f.org) throw new Error("Enter your service or department.");
        const lines = [
          `Service: ${f.org}`, `Stations: ${f.stations || "-"}`, `People: ${f.people || "-"}`, `Province: ${f.province}`,
          `Contact: ${f.name || "-"}, ${f.phone || "no phone"}, ${S.user.email || ""}`, f.notes ? `Notes: ${f.notes}` : "",
        ].filter(Boolean);
        if (S.api.isDemo) { toast("Quote requests are turned off in the demo."); return; }
        try {
          await S.api.requestQuote(S.dept.id, lines.join("\n"));
          toast("Sent. We'll get back to you within one business day.");
        } catch {
          // If it can't be sent from here, fall back to the email app.
          location.href = `mailto:${CONFIG.SUPPORT_EMAIL}?subject=${encodeURIComponent(`Fire Ground quote: ${f.org}`)}&body=${encodeURIComponent(lines.join("\n"))}`;
        }
      },
    });
  }

  // In the demo there's no real department to bill, so buying starts their own department and comes back here.
  function demoBuySheet(plan) {
    const P = CONFIG.PRICING;
    const size = planBySize(pick) || planForPeople(1);
    const what = plan === "invoice" ? t("yearly, paid by invoice") : plan === "annual" ? t("{x} a year", { x: money(size.year) }) : t("{x} a month", { x: money(size.month) });
    openSheet({
      title: "Get this plan for your department",
      body: `<p class="muted" style="margin-bottom:10px">${esc(t("This is the demo, so there's no department to bill yet. Set up yours in about 2 minutes and we'll bring you straight back to checkout."))}</p>
        <div class="panel" style="margin-bottom:10px"><b>${esc(t(size.name))}</b> · ${esc(t("Up to {n} people", { n: size.max }))}<br><span class="muted small">${esc(what)}</span></div>
        <p class="muted small">${esc(t("Your {n}-day free trial still applies. Nothing is charged until it ends.", { n: P.trialDays }))}</p>`,
      submitLabel: "Set up my department",
      onSubmit: async () => {
        saveBuy(plan, size.max);
        track("demo_buy", `picked ${plan}, up to ${size.max} people, in the demo`);
        exitDemo(true);
      },
    });
  }

  // Came back from the demo with a plan picked: go straight to it.
  const buy = !S.api.isDemo && isOwner() ? takeBuy() : null;
  if (buy) {
    pick = buy.seats;
    setTimeout(() => {
      if (!alive) return;
      if (buy.plan === "invoice") { invoiceSheet(); return; }
      const btn = root.querySelector(`[data-act="checkout"][data-plan="${buy.plan}"]`);
      if (btn) { toast(t("Taking you to secure checkout for the plan you picked.")); btn.click(); }
    }, 900);
  }

  const off = bindActions(root, {
    quote: () => quoteSheet(),
    checkout: async (b) => {
      if (S.api.isDemo) return demoBuySheet(b.dataset.plan);
      b.disabled = true;
      const label = b.textContent;
      b.textContent = "Opening secure checkout...";
      try { const { url } = await S.api.billing("checkout", S.dept.id, { plan: b.dataset.plan, seats: pick }); location.href = url; }
      catch (e) { toast(friendlyError(e), true); b.disabled = false; b.textContent = label; }
    },
    invoice: () => (S.api.isDemo ? demoBuySheet("invoice") : invoiceSheet()),
    "size-set": (b) => { pick = Number(b.dataset.n); paint().catch(() => {}); },
    seats: () => seatsSheet(),
    portal: async (b) => {
      if (S.api.isDemo) return toast("Payments are turned off in the demo.");
      b.disabled = true;
      try { const { url } = await S.api.billing("portal", S.dept.id); location.href = url; }
      catch (e) { toast(friendlyError(e), true); b.disabled = false; }
    },
  });

  root.innerHTML = '<div class="spinner"></div>';
  paint().catch((e) => toast(friendlyError(e), true));
  return () => { alive = false; off(); };
}

// ============================================================
// Station chat
// ============================================================
function stationChatView() {
  root.innerHTML = `
  ${demoStrip()}
  <div class="screen with-nav chat-screen">
    <header class="topbar"><div class="wrap topbar-in"><h1>Station chat</h1><span class="sub show-wide">${esc(t("Everyone in {dept}", { dept: S.dept.name }))}</span></div></header>
    <div class="wrap chat-wrap"></div>
  </div>
  ${bottomNav("chat")}`;
  const ui = mountChat(root.querySelector(".chat-wrap"), { deptId: S.dept.id, incidentId: null });
  return () => ui.destroy();
}

// ============================================================
// Me
// ============================================================
function availHtml() {
  const m = S.me;
  const away = isAway(m);
  return `<div class="segment avail-seg" role="radiogroup" aria-label="${esc(t("Availability"))}">
      <button data-act="avail" data-k="available" role="radio" aria-checked="${!away}" class="${away ? "" : "on"}">${esc(t("Available for calls"))}</button>
      <button data-act="avail" data-k="away" role="radio" aria-checked="${away}" class="${away ? "on" : ""}">${esc(t("Away"))}</button>
    </div>
    ${away ? `<div class="grid2" style="margin-top:12px">${field(t("Away until"), input("away_until", m.away_until || "", 'type="date"'))}${field(t("Note for officers (optional)"), input("away_note", m.away_note || "", 'maxlength="120" placeholder="' + esc(t("e.g. Working nights this week")) + '"'))}</div>
      <button class="btn block" data-act="avail-save" style="margin-top:4px">${esc(t("Save"))}</button>
      ${m.away_until ? `<p class="hint">${esc(t("You'll show as available again after {d}.", { d: dateLabel(m.away_until + "T12:00:00") }))}</p>` : ""}` : ""}`;
}

function meView() {
  const m = S.me;
  root.innerHTML = `
  ${demoStrip()}
  <div class="screen with-nav">
    <header class="topbar"><div class="wrap topbar-in"><h1>Me</h1></div></header>
    <div class="wrap" style="padding-top:16px">
      <div class="cols" data-settings>
      <div class="col">
      <section class="section first-desk">
        <div class="section-head"><div class="h2">Your profile</div></div>
        <div class="panel" style="display:flex;align-items:center;gap:14px">
          <div class="avatar" style="width:54px;height:54px;font-size:20px;background:${colorFor(m.name)}">${esc(initials(m.name))}</div>
          <div style="min-width:0"><div class="h3" style="font-size:22px">${esc(m.name)}</div><div class="muted small">${esc(t("{rank} at {dept}", { rank: t(m.rank), dept: S.dept.name }))}</div><div class="faint small">${esc(S.user.email || "")}</div></div>
        </div>
        <form class="panel" id="me-form" novalidate style="margin-top:12px">
          ${field("Name", input("name", m.name))}
          <div class="grid2">${field("Rank", select("rank", RANKS.includes(m.rank) ? RANKS : [m.rank, ...RANKS], m.rank))}${field("Crew", select("crew", ["", ...CREWS], m.crew || ""))}</div>
          <div class="grid2">${field("Call sign", input("call_sign", m.call_sign || ""))}${field("Radio number", input("radio", m.radio || ""))}</div>
          ${field("Phone", input("phone", m.phone || "", 'type="tel" autocomplete="tel"'))}
          <button class="btn block" style="margin-top:16px">Save my details</button>
        </form>
        <div class="list" style="margin-top:12px">
          <button class="row" data-act="profile"><div class="grow"><div class="title">Certifications, medical, emergency contact</div><div class="meta">Officers can see these on a call</div></div><span class="chev">${icon("chev", "sm")}</span></button>
        </div>
      </section>

      <section class="section">
        <div class="section-head"><div class="h2">${esc(t("Availability"))}</div></div>
        <div class="panel" data-avail>${availHtml()}</div>
        <p class="hint">${esc(t("Officers see this on the roster, so they know who to expect on a call."))}</p>
      </section>

      <section class="section">
        <div class="section-head"><div class="h2">${esc(t("My record"))}</div><span class="muted small">${esc(t("This year"))}</span></div>
        <div data-my-record><div class="spinner"></div></div>
      </section>
      </div>
      <div class="col">

      <section class="section first-desk">
        <div class="section-head"><div class="h2">Alerts and sound</div></div>
        <div class="panel set-list">
          ${IS_NATIVE || (webOk() && !S.api.isDemo) ? `<div class="set-row"><div class="set-txt"><div class="set-t">Call alerts${IS_NATIVE ? "" : " on this device"}</div><div class="set-m">New calls, PAR checks and Missing</div></div><div class="set-ctl" id="push-row"><span class="muted small">Checking...</span></div></div>
          <label class="set-row"><div class="set-txt"><div class="set-t">Chat alerts</div><div class="set-m">Station chat and your incidents. @mentions always alert you.</div></div><div class="set-ctl"><input type="checkbox" class="switch" data-chat-alerts ${S.me?.chat_alerts !== false ? "checked" : ""}></div></label>` : ""}
          <label class="set-row"><div class="set-txt"><div class="set-t">PAR and Missing alarm</div><div class="set-m">${IS_NATIVE ? "Plays while the app is open." : "Plays while the app is open. Keep your ringer on."}</div></div><div class="set-ctl"><input type="checkbox" class="switch" data-sound ${soundOn() ? "checked" : ""}></div></label>
          <div class="set-row"><div class="set-txt"><div class="set-t">Test the alarm</div><div class="set-m">Plays it once so you know what it sounds like</div></div><div class="set-ctl"><button class="btn sm" data-act="test-sound">Test</button></div></div>
        </div>
      </section>

      <section class="section">
        <div class="section-head"><div class="h2">Screen and language</div></div>
        <div class="panel set-list">
          <div class="set-row"><div class="set-txt"><div class="set-t">Screen</div><div class="set-m">Sunlight is easier to read outside</div></div>
            <div class="set-ctl"><div class="segment" role="radiogroup" aria-label="Screen">
            ${[["dark", "Night"], ["sun", "Sunlight"], ["auto", "Match phone"]].map(([k, l]) => `<button data-act="theme" data-k="${k}" role="radio" aria-checked="${getTheme() === k}" class="${getTheme() === k ? "on" : ""}">${l}</button>`).join("")}
            </div></div></div>
          <div class="set-row"><div class="set-txt"><div class="set-t">Language</div><div class="set-m">Call alerts use it too</div></div>
            <div class="set-ctl"><div class="segment" role="radiogroup" aria-label="Language" data-notr>
            ${LANGS.map(([k, l]) => `<button data-act="lang" data-k="${k}" role="radio" lang="${k}" aria-checked="${getLang() === k}" class="${getLang() === k ? "on" : ""}">${l}</button>`).join("")}
            </div></div></div>
        </div>
      </section>

      ${S.api.isDemo ? "" : `<section class="section">
        <div class="section-head"><div class="h2">Sign-in and security</div></div>
        <div class="panel set-list">
          <div class="set-row"><div class="set-txt"><div class="set-t">Two-step sign-in ${S.mfaOn ? '<span class="pill ok">On</span>' : '<span class="pill">Off</span>'}</div><div class="set-m">${S.mfaOn ? "Signing in takes your email code and a code from your authenticator app." : "Adds a code from an authenticator app. Recommended for chiefs and officers."}</div></div>
            <div class="set-ctl"><button class="btn sm ${S.mfaOn ? "" : "primary"}" data-act="${S.mfaOn ? "mfa-off" : "mfa-on"}">${S.mfaOn ? "Turn off" : "Turn on"}</button></div></div>
          <div class="set-row"><div class="set-txt"><div class="set-t">Sign out everywhere</div><div class="set-m">Lost a phone or signed in somewhere shared</div></div>
            <div class="set-ctl"><button class="btn sm" data-act="signout-all">Sign out all</button></div></div>
        </div>
      </section>`}

      ${S.isAdmin ? `<a class="list section row admin-link" data-nav="Admin" href="#/admin">${icon("wrench")}<div class="grow"><div class="title">Admin</div><div class="meta">Money, sign-ups, departments and alerts. Only you see this.</div></div><span class="chev">${icon("chev", "sm")}</span></a>` : ""}

      <section class="section">
        <div class="section-head"><div class="h2">Departments</div></div>
        <div class="list">
          ${S.memberships.length > 1 ? `<button class="row" data-act="switch"><div class="grow"><div class="title">Switch department</div></div><span class="chev">${icon("chev", "sm")}</span></button>` : ""}
          <button class="row" data-act="join"><div class="grow"><div class="title">Join another department</div><div class="meta">Use the invite code from that department's chief</div></div><span class="chev">${icon("chev", "sm")}</span></button>
        </div>
      </section>

      <section class="section">
        <div class="section-head"><div class="h2">Help</div></div>
        <div class="list">
          <a class="row" href="#/guide"><div class="grow"><div class="title">Getting started guide</div><div class="meta">What to do first, step by step</div></div><span class="chev">${icon("chev", "sm")}</span></a>
          <button class="row" data-act="help"><div class="grow"><div class="title">Help and questions</div><div class="meta">Sign-in codes, new phones, alarms, billing</div></div><span class="chev">${icon("chev", "sm")}</span></button>
          <button class="row" data-act="watch-video"><div class="grow"><div class="title">Watch the walkthrough</div><div class="meta">4 minutes, every feature</div></div><span class="chev">${icon("chev", "sm")}</span></button>
          ${S.api.isDemo ? "" : `<button class="row" data-act="see-demo"><div class="grow"><div class="title">Try a practice call</div><div class="meta">One minute in a demo department. Nothing touches your real one</div></div><span class="chev">${icon("chev", "sm")}</span></button>`}
        </div>
      </section>

      <section class="section" style="margin-bottom:12px">
        <div class="section-head"><div class="h2">Account</div></div>
        <div class="panel set-list">
          <div class="set-row"><div class="set-txt"><div class="set-t">${S.api.isDemo ? "Leave the demo" : "Sign out"}</div><div class="set-m">${S.api.isDemo ? "Nothing here is saved" : esc(S.user.email || "")}</div></div>
            <div class="set-ctl"><button class="btn sm" data-act="signout">${S.api.isDemo ? "Exit demo" : "Sign out"}</button></div></div>
          ${S.api.isDemo ? "" : `<div class="set-row"><div class="set-txt"><div class="set-t">Delete my account</div><div class="set-m">Removes you from every department. Can't be undone.</div></div>
            <div class="set-ctl"><button class="btn sm danger" data-act="delete">Delete</button></div></div>`}
        </div>
      </section>
      </div>
      </div>
      <footer class="me-foot">
        <div style="max-width:180px;margin:0 auto 8px;opacity:.85">${logo()}</div>
        <p class="faint small">Version ${CONFIG.VERSION}. Made in Canada by MKE Group Inc.</p>
        <p class="faint small"><a href="privacy.html">Privacy</a> · <a href="terms.html">Terms</a></p>
      </footer>
    </div>
  </div>
  ${bottomNav("me")}`;
  settingsLayout(root, ["Your profile", "Availability", "My record", "Alerts and sound", "Screen and language", "Sign-in and security", "Admin", "Departments", "Help", "Account"]);
  let printRecord = null;
  myRecordHtml().then(({ html, print }) => {
    const el = root.querySelector("[data-my-record]");
    if (el) { el.innerHTML = html; printRecord = print; }
  }).catch(() => { const el = root.querySelector("[data-my-record]"); if (el) el.innerHTML = `<p class="muted">${esc(t("Couldn't load your record. Try again in a minute."))}</p>`; });
  const saveAvail = async (patch) => {
    try {
      await S.api.updateMember(S.me.id, patch);
      Object.assign(S.me, patch);
      root.querySelector("[data-avail]").innerHTML = availHtml();
      toast(patch.availability === "away" ? t("Saved. Officers will see you're away.") : t("Saved. You're showing as available."));
    } catch (e) { toast(friendlyError(e), true); }
  };

  root.querySelector("#me-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    if (!f.name) return toast("Name can't be empty.", true);
    try {
      await S.api.updateMember(S.me.id, { name: f.name, rank: f.rank, crew: f.crew || null, call_sign: f.call_sign || null, radio: f.radio || null, phone: f.phone || null });
      await refreshDept();
      toast("Saved.");
    } catch (ex) { toast(friendlyError(ex), true); }
  });

  const pushRow = root.querySelector("#push-row");
  if (pushRow) {
    const show = async () => {
      const st = await pushState();
      pushRow.innerHTML = st === "on" ? `<span class="pill ok">On</span>`
        : st === "ask" ? `<button class="btn sm primary" data-act="alerts-on">Turn on</button>`
        : st === "off" ? (IS_NATIVE ? `<button class="btn sm" data-act="alerts-on">Open Settings</button>` : `<span class="muted small" style="max-width:200px;text-align:right">Blocked. Allow notifications for this site in browser settings.</span>`)
        : `<span class="muted small">Not on this device</span>`;
    };
    show();
    pushRow.addEventListener("click", async (e) => {
      if (!e.target.closest('[data-act="alerts-on"]')) return;
      const ok = await askForPush();
      if (!ok && !IS_NATIVE) toast("Alerts weren't turned on. If you blocked them, allow notifications for this site in your browser settings.", true);
      show();
    });
  }
  root.querySelector("[data-sound]").addEventListener("change", (e) => { setSound(e.target.checked); toast(e.target.checked ? "Alarm sound on." : "Alarm sound off. You'll still see the banner."); });

  root.querySelector("[data-chat-alerts]")?.addEventListener("change", async (e) => {
    const on = e.target.checked;
    try { await S.api.setChatAlerts(S.me.id, on); S.me.chat_alerts = on; toast(on ? "Chat alerts on." : "Chat alerts off. Mentions still come through."); }
    catch (ex) { e.target.checked = !on; toast(friendlyError(ex), true); }
  });
  return bindActions(root, {
    "record-pdf": () => (printRecord ? printRecord() : toast(t("One moment, your record is still loading."))),
    avail: (b) => {
      if (S.api.isDemo && b.dataset.k === S.me.availability) return;
      if (b.dataset.k === "available") return saveAvail({ availability: "available", away_until: null, away_note: null });
      S.me.availability = "away";
      if (S.me.away_until && S.me.away_until < new Date().toISOString().slice(0, 10)) S.me.away_until = null;
      root.querySelector("[data-avail]").innerHTML = availHtml();
    },
    "avail-save": () => {
      const until = root.querySelector('[name="away_until"]')?.value || null;
      const note = (root.querySelector('[name="away_note"]')?.value || "").trim().slice(0, 120) || null;
      saveAvail({ availability: "away", away_until: until, away_note: note });
    },
    theme: (b) => {
      setTheme(b.dataset.k);
      root.querySelectorAll('[data-act="theme"]').forEach((x) => { const on = x.dataset.k === b.dataset.k; x.classList.toggle("on", on); x.setAttribute("aria-checked", on); });
    },
    lang: async (b) => {
      if (!S.api.isDemo) await S.api.setLanguage(S.user.id, b.dataset.k).catch(() => {});
      setLang(b.dataset.k);
    },
    "test-sound": () => {
      if (!soundOn()) return toast("Turn the alarm sound on first.", true);
      alertTone("test").then((ok) => toast(ok ? "Playing the PAR tone, then the Missing alarm." : "Couldn't play sound. Check your volume and that sound isn't blocked for this app.", !ok));
    },
    profile: () => openMemberProfile(S.me.id, () => refreshDept()),
    switch: () => switchDeptSheet(),
    join: () => renderOnboarding(),
    signout: async () => { if (S.api.isDemo) return exitDemo(); await S.api.signOut(); },
    "see-demo": () => { try { sessionStorage.removeItem("fgb_tour_seen"); } catch { /* private mode */ } startDemo(); },
    "watch-video": () => watchVideo(),
    help: () => helpSheet(),
    "mfa-on": () => mfaSetupSheet(() => route()),
    "mfa-off": async () => {
      if (!(await confirmSheet({ title: "Turn off two-step sign-in?", message: "Signing in goes back to just your email code.", confirmLabel: "Turn off" }))) return;
      try { const m = await S.api.mfaState(); if (m.factorId) await S.api.mfaOff(m.factorId); S.mfaOn = false; toast("Two-step sign-in is off."); route(); }
      catch (e) { toast(friendlyError(e), true); }
    },
    "signout-all": async () => {
      if (!(await confirmSheet({ title: "Sign out everywhere?", message: "Every phone and computer signed in to your account is signed out. Use this if a device was lost.", confirmLabel: "Sign out everywhere" }))) return;
      try { await S.api.signOut(true); } catch (e) { toast(friendlyError(e), true); }
    },
    delete: () => {
      openSheet({
        title: "Delete your account",
        body: `<p>This permanently deletes your login and removes you from your departments. If you're the only person in a department, that department and its records are deleted too.</p>
          <p class="muted" style="margin-top:10px">Type <b>DELETE</b> to confirm.</p>${input("confirm", "", 'autocomplete="off" autocapitalize="characters"')}`,
        submitLabel: "Delete account",
        danger: true,
        errorText: friendlyError,
        onSubmit: async (form) => {
          if (formData(form).confirm.toUpperCase() !== "DELETE") throw new Error("Type DELETE to confirm.");
          await S.api.deleteAccount();
          await S.api.signOut().catch(() => {});
          localStorage.clear();
          location.href = location.pathname;
        },
      });
    },
  });
}

// ============================================================
boot().catch((e) => {
  console.error(e);
  root.innerHTML = `<div class="wrap empty" style="padding-top:80px"><div class="h3">Fire Ground Board could not start</div><p>${esc(friendlyError(e))}</p><button class="btn" data-reload>Reload</button></div>`;
});

export { renderOnboarding };
