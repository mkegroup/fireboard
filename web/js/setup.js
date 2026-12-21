// Guided setup. A chief who just started a department is walked through it one screen at a time, and every step
// is done right there: no hunting through menus. Any step can be skipped and finished later from the home screen.
// Crew who join get a short version: how the board works and call alerts.
import { CONFIG, IS_NATIVE } from "./config.js";
import { S, RANKS, CREWS, APP_KINDS, SMS_CONSENT, isOfficer, isOwner, go } from "./state.js";
import { esc, copyText, friendlyError, parseRoster, ago } from "./util.js";
import { icon, toast, field, input, select, textarea } from "./ui.js";
import { askForPush, pushState } from "./native.js";
import { refreshDept, bindActions, logo, demoStrip } from "./app.js";
import { track } from "./track.js";
import { t } from "./i18n.js";

const PROVINCES = [["", "Choose one"], ["ON", "Ontario"], ["QC", "Quebec"], ["NS", "Nova Scotia"], ["NB", "New Brunswick"], ["MB", "Manitoba"],
  ["BC", "British Columbia"], ["PE", "Prince Edward Island"], ["SK", "Saskatchewan"], ["AB", "Alberta"], ["NL", "Newfoundland and Labrador"],
  ["YT", "Yukon"], ["NT", "Northwest Territories"], ["NU", "Nunavut"], ["US", "United States"]];
const SIZES = [["", "Choose one"], ["under20", "Under 20"], ["20to40", "20 to 40"], ["40to60", "40 to 60"], ["60plus", "More than 60"]];
const QUICK = ["Engine", "Pumper", "Tanker", "Rescue", "Brush", "Ladder", "Command"];

const CHIEF = ["dept", "dispatch", "trucks", "people", "invite", "alerts", "try"];

// How a department gets paged decides how calls reach the board.
const PAGING = [
  ["email", "Email or text from dispatch", "Our county or dispatch centre sends pages by email or text"],
  ["app", "Active911 or IamResponding", "We already get pages in one of those apps"],
  ["pager", "Radio pagers only", "Tones on our pagers or radios, nothing by email"],
  ["unsure", "Not sure", "We'll show you what to ask dispatch"],
];
const CREW = ["how", "alerts"];

const key = () => `fgb_setup_${S.dept?.id}`;
const stepOf = () => { try { return localStorage.getItem(key()) || ""; } catch { return ""; } };
const remember = (s) => { try { localStorage.setItem(key(), s); } catch { /* private mode */ } };

export function setupDone() {
  return !!S.dept?.settings?.setup_done;
}

async function saveSettings(patch) {
  await S.api.updateDepartment(S.dept.id, { settings: { ...(S.dept.settings || {}), ...patch } });
  await refreshDept();
}

export function setupView(root, mode) {
  const crew = mode === "crew" || !isOfficer();
  // Dispatch details belong to the owner, so other officers skip that step.
  const steps = crew ? CREW : CHIEF.filter((s) => s !== "dispatch" || isOwner());
  let sms; // the owner's texting opt-in, loaded on the first step
  let conn = null; // the department's dispatch address and key, loaded on the dispatch step
  let lastPage = null; // newest message in the dispatch inbox
  let testing = false;
  let i = Math.max(0, steps.indexOf(stepOf()));
  if (crew) i = 0;
  let poll = null;
  let alive = true;

  const bar = () => `<div style="display:flex;gap:4px;margin:14px 0 18px">${steps.map((_, n) => `<i style="flex:1;height:5px;border-radius:9px;background:${n <= i ? "var(--red,#e5332a)" : "var(--line,#2e2f33)"}"></i>`).join("")}</div>`;

  async function paint() {
    if (!alive) return;
    clearInterval(poll);
    const s = steps[i];
    if (!crew) { remember(s); track(`setup_${s}`, `setup step ${i + 1} of ${steps.length}: ${s}`); }
    const body = await (BODIES[s] || (() => ""))();
    if (!alive) return;
    const last = i === steps.length - 1;
    root.innerHTML = `
    ${demoStrip()}
    <div class="screen">
      <div class="wrap" style="padding-top:calc(20px + env(safe-area-inset-top));max-width:560px;padding-bottom:40px">
        <div style="display:flex;align-items:center;gap:10px"><div style="width:150px">${logo()}</div><div class="grow"></div>
          <span class="muted small">${t("Step {a} of {b}", { a: i + 1, b: steps.length })}</span></div>
        ${bar()}
        ${crew ? "" : `<div class="banner" style="margin-bottom:14px">${icon("flame")}<div class="grow"><b>Paged out right now?</b></div><button class="btn sm" data-act="later">Go to the board</button></div>`}
        <div data-step="${s}">${body}</div>
        <div style="display:flex;gap:8px;margin-top:22px;align-items:center">
          ${i > 0 ? `<button class="btn quiet" data-act="back">${icon("back", "sm")} Back</button>` : ""}
          <div class="grow"></div>
          ${crew || last ? "" : `<button class="btn quiet" data-act="skip">Skip for now</button>`}
          <button class="btn primary" data-act="next">${last ? (crew ? "Go to the board" : "Finish") : "Next"} ${last ? "" : icon("chev", "sm")}</button>
        </div>
        ${crew ? "" : `<div style="text-align:center;margin-top:18px"><button class="btn quiet sm" data-act="later">I'll finish later</button><p class="muted small" style="margin-top:4px">${t("We'll pick up here next time you open Fire Ground Board.")}</p></div>`}
      </div>
    </div>`;
    window.scrollTo(0, 0);
    WIRE[s]?.();
  }

  // ---------------------------------------------------------------- the steps
  const BODIES = {
    dept: async () => {
      const p = S.dept.settings?.profile || {};
      if (isOwner() && sms === undefined) sms = await S.api.getSmsOptin(S.dept.id).catch(() => null);
      return `<div class="h2" style="font-size:28px">${t("Let's get {dept} ready", { dept: S.dept.name })}</div>
      <p class="muted" style="margin:6px 0 16px">About 5 minutes. You can skip anything and come back to it.</p>
      <form class="panel" id="st-dept" novalidate>
        <div class="h3" style="margin-bottom:10px">Your department</div>
        <div class="grid2">${field("Province or state", select("province", PROVINCES, p.province || ""))}
        ${field("Town or area", input("town", p.town || "", 'autocapitalize="words" placeholder="e.g. Huntsville"'))}</div>
        ${field("How many members?", select("size", SIZES, p.size || ""))}
        ${field("Best phone number for you", input("phone", p.phone || "", 'type="tel" inputmode="tel" autocomplete="tel" placeholder="Optional"'),
          "Only used if you want a hand getting set up. Never shared.")}
        ${isOwner() ? `<label class="check sms-check"><input type="checkbox" name="sms" ${sms?.on ? "checked" : ""}><span class="small">${esc(t(SMS_CONSENT))}</span></label>` : ""}
      </form>`;
    },
    dispatch: async () => {
      const paging = S.dept.settings?.profile?.paging || "";
      if (!conn) conn = await S.api.getIntegrations(S.dept.id).catch(() => null);
      const email = inboxEmail();
      if (paging && paging !== "pager") lastPage = (await S.api.listDispatchInbox(S.dept.id).catch(() => [])).find((m) => m.channel === "email") || null;
      const choices = `<div class="list">${PAGING.map(([k, title, meta]) => `
        <button class="row" data-act="paging" data-k="${k}" aria-pressed="${paging === k}">
          <div class="grow"><div class="title">${esc(t(title))}</div><div class="meta">${esc(t(meta))}</div></div>
          <span class="tick" style="${paging === k ? "" : "visibility:hidden"}">${icon("check", "sm")}</span>
        </button>`).join("")}</div>`;
      const addr = email ? `<div class="copy-row" style="margin-top:10px"><div class="mono grow">${esc(email)}</div><button class="btn sm" data-act="copy-inbox">${icon("copy", "sm")} Copy</button></div>`
        : `<p class="banner" style="margin-top:10px">${icon("alert")}<span class="grow">Email paging is switching on soon. We'll email you your department's address as soon as it's ready.</span></p>`;
      const live = !email ? "" : lastPage?.outcome === "created"
        ? `<div class="banner" style="margin-top:14px">${icon("check")}<div class="grow"><b>It works.</b> ${t("Last page came in {when}.", { when: ago(lastPage.at) })}<br><span class="muted small">Every page sent here now starts a call and buzzes your crew.</span></div></div>`
        : lastPage?.outcome === "confirmation"
          ? `<div class="banner warn" style="margin-top:14px">${icon("alert")}<div class="grow"><b>Confirm forwarding</b><br><span class="muted small">Your email service sent a confirmation. Tap to finish.</span></div>${lastPage.confirm_url ? `<a class="btn sm primary" href="${esc(lastPage.confirm_url)}" target="_blank" rel="noopener noreferrer">Confirm</a>` : ""}</div>`
          : `<div class="banner" style="margin-top:14px">${icon("alert")}<div class="grow"><b>Waiting for your first page</b><br><span class="muted small">This updates by itself.</span></div></div>`;
      const test = email ? `<button class="btn" style="margin-top:10px" data-act="test-page" ${testing ? "disabled" : ""}>${icon("flame", "sm")} Send a test page</button>
        <p class="hint">Starts a call named Test page on your board, then closes it.</p>` : "";
      let how = "";
      if (paging === "email") how = `<div class="panel" style="margin-top:14px">
        <div class="h3">Send your pages here</div>
        <p class="muted small" style="margin-top:4px">Each page that lands at this address starts a call on the board, with the address and call type filled in.</p>
        ${addr}
        <details class="more" open><summary class="muted small">How to set it up</summary><ol class="steps small">
          <li><b>Pages come to your email:</b> in Gmail or Outlook, make a rule that forwards emails from dispatch to this address.</li>
          <li><b>Or ask dispatch</b> to add this address to your department's page list. That's the most reliable way.</li>
        </ol></details>
        ${email ? `<button class="btn sm" style="margin-top:8px" data-act="ask-dispatch">${icon("share", "sm")} Send dispatch a request</button>` : ""}
        ${test}${live}</div>`;
      else if (paging === "app") how = `<div class="panel" style="margin-top:14px">
        <div class="h3">Keep your app, add the board</div>
        <p class="muted small" style="margin-top:4px">In Active911 or IamResponding, add this address wherever they send copies of your pages. Or ask dispatch to add it to your page list. Each page starts a call here too.</p>
        ${addr}
        ${email ? `<button class="btn sm" style="margin-top:8px" data-act="ask-dispatch">${icon("share", "sm")} Send dispatch a request</button>` : ""}
        ${test}${live}</div>`;
      else if (paging === "unsure") how = `<div class="panel" style="margin-top:14px">
        <div class="h3">Ask dispatch one question</div>
        <p class="muted small" style="margin-top:4px">Ask your dispatch centre if they can email your pages. Most can. If they say yes, they add this address and calls start on the board by themselves.</p>
        ${addr}
        ${email ? `<button class="btn primary sm" style="margin-top:8px" data-act="ask-dispatch">${icon("share", "sm")} Send dispatch a request</button>` : ""}
        ${live}</div>`;
      else if (paging === "pager") how = `<div class="panel" style="margin-top:14px">
        <div class="h3">One tap starts the call</div>
        <p class="muted small" style="margin-top:4px">When the tones drop, any officer taps Start incident and every crew phone buzzes. Takes two seconds.</p>
        <details class="more"><summary class="muted small">Want tones to start calls on their own?</summary>
          <p class="small" style="margin-top:8px">A scanner or pager receiver plugged into a small computer, like a Raspberry Pi, can listen for your tones and email the page to your board. Tone-detect software does the listening. Get your dispatch centre's OK first.</p>
          ${addr}
          <button class="btn sm" style="margin-top:10px" data-act="pager-box" ${S.dept.settings?.profile?.pager_box ? "disabled" : ""}>${S.dept.settings?.profile?.pager_box ? `${icon("check", "sm")} Thanks, we'll be in touch` : "I'd want a plug-in pager box"}</button>
        </details></div>`;
      return `<div class="h2" style="font-size:28px">How do you get paged?</div>
      <p class="muted" style="margin:6px 0 16px">Connect your pages and every call starts on the board by itself. Nobody has to remember to open the app.</p>
      ${choices}${how}`;
    },
    trucks: () => {
      const list = S.dept.settings?.apparatus || [];
      return `<div class="h2" style="font-size:28px">Add your trucks</div>
      <p class="muted" style="margin:6px 0 16px">They become one-tap choices on every call, so command sees who's on what. Tap to add.</p>
      <div class="panel">
        <div style="display:flex;flex-wrap:wrap;gap:8px">${QUICK.map((k) => `<button class="btn sm" data-act="quick-truck" data-k="${k}">${icon("plus", "sm")} ${esc(t(k))}</button>`).join("")}</div>
        <form id="st-truck" style="display:flex;gap:8px;margin-top:12px" novalidate>
          ${input("name", "", 'placeholder="Or type a name, like Tanker 2" style="flex:1"')}
          ${select("kind", APP_KINDS, "Engine", 'aria-label="Type" style="width:auto"')}
          <button class="btn">Add</button></form>
        <div style="margin-top:14px">${list.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px">${list.map((a, n) => `<span class="chip">${icon("truck", "sm")}${esc(a.name)} <button data-act="del-truck" data-i="${n}" class="faint" aria-label="Remove ${esc(a.name)}">${icon("close", "sm")}</button></span>`).join("")}</div>`
          : `<p class="muted small">No trucks yet.</p>`}</div>
      </div>`;
    },
    people: async () => {
      const members = await S.api.listMembers(S.dept.id).catch(() => []);
      const noApp = members.filter((m) => !m.user_id).length;
      return `<div class="h2" style="font-size:28px">Add your people</div>
      <p class="muted" style="margin:6px 0 16px">Put your whole roster on now. People without the app can still go on the board, and they're free. When someone joins with the code, they match up.</p>
      <form class="panel" id="st-people" novalidate>
        ${field("Paste names, one per line", textarea("roster", "", 'rows="7" placeholder="Dan Smith, Captain\nSam Riopelle\nTess MacDonald, Lieutenant, 613 555 0100"'),
          "Rank and phone are optional. Copy straight from a spreadsheet or your call list.")}
        <p class="hint" data-count></p>
        <button class="btn primary" data-act="add-people">Add them</button>
        <p class="muted small" style="margin-top:12px">${t("On your roster now: {n}", { n: members.length })}${noApp ? ` ${t("({n} without the app)", { n: noApp })}` : ""}</p>
      </form>`;
    },
    invite: () => {
      const link = `${CONFIG.APP_URL}/#/join/${S.dept.invite_code}`;
      const qr = window.qrcode ? (() => { const q = window.qrcode(0, "M"); q.addData(link); q.make(); return q.createSvgTag({ cellSize: 5, margin: 0, scalable: true }); })() : "";
      const seats = Math.max(0, (S.dept.seat_count || 1) - 1);
      return `<div class="h2" style="font-size:28px">Invite your crew</div>
      <p class="muted" style="margin:6px 0 16px">Send this to your department's group chat. They download the app or open the link, make an account and they're on your board.</p>
      <div class="panel" style="text-align:center">
        <div class="muted small">Invite code</div>
        <div class="code-box" style="margin:6px auto 14px">${esc(S.dept.invite_code)}</div>
        <div class="btn-row" style="justify-content:center;flex-wrap:wrap">
          <button class="btn primary" data-act="share">${icon("share", "sm")} Share invite</button>
          <a class="btn" href="sms:?&body=${encodeURIComponent(inviteText(link))}">Text it</a>
          <button class="btn" data-act="copy">Copy link</button>
        </div>
        ${qr ? `<details class="more" style="margin-top:14px;text-align:left"><summary class="muted small">Show a QR code to scan at the station</summary><div class="qr" style="max-width:220px;margin:12px auto 0">${qr}</div></details>` : ""}
        <div class="banner ${seats ? "" : "warn"}" style="margin-top:16px;text-align:left" data-joined>${icon("user")}<div class="grow">${seats ? `<b>${t("{n} joined so far", { n: seats })}</b>` : "<b>Waiting for your first crew member</b>"}<br><span class="muted small">This updates by itself.</span></div></div>
      </div>`;
    },
    alerts: async () => {
      const st = S.api.isDemo ? "on" : await pushState().catch(() => "unsupported");
      const ok = st === "on" || st === "granted";
      const can = st === "ask";
      return `<div class="h2" style="font-size:28px">Turn on call alerts</div>
      <p class="muted" style="margin:6px 0 16px">${crew ? "Your phone sounds when a call starts, when command calls a PAR, and if someone is marked Missing. Even with the app closed." : "Get buzzed for new calls, PAR checks and Missing firefighters, even with the app closed. Your crew gets the same prompt when they join."}</p>
      <div class="panel" style="text-align:center;padding:24px">
        ${ok ? `<div class="h3">${icon("check")} Alerts are on for this device</div>`
          : can ? `<button class="btn primary" data-act="alerts">${icon("alert", "sm")} Turn on alerts</button>`
          : `<p class="muted">${IS_NATIVE ? "Turn them on in iPhone Settings, Fire Ground, Notifications." : "This browser can't show alerts. Get the iPhone app, or use Chrome on Android or a computer."}</p>
             ${IS_NATIVE ? "" : `<a class="btn" href="${esc(CONFIG.APP_STORE_URL || "https://apps.apple.com/app/fire-ground-board/id6833654518")}" target="_blank" rel="noopener">Get the iPhone app</a>`}`}
      </div>`;
    },
    try: () => `<div class="h2" style="font-size:28px">Try it once</div>
      <p class="muted" style="margin:6px 0 16px">Two minutes, best at your next training night. Start a practice incident, have the crew tap I'm responding, then call a PAR and watch the board fill in.</p>
      <div class="panel">
        <div class="setup-steps">
          <div class="setup-step"><span class="tick num">1</span><span class="grow"><b>Start a practice incident</b><small>It's named Practice, so it's easy to tell apart.</small></span></div>
          <div class="setup-step"><span class="tick num">2</span><span class="grow"><b>Tap a name to change status</b><small>Responding, In, Out, Rehab. Command sees it right away.</small></span></div>
          <div class="setup-step"><span class="tick num">3</span><span class="grow"><b>Call a PAR</b><small>Every phone sounds. Anyone who doesn't answer is flagged.</small></span></div>
          <div class="setup-step"><span class="tick num">4</span><span class="grow"><b>Close it</b><small>The report is saved under Recent.</small></span></div>
        </div>
        <button class="btn primary block" style="margin-top:14px" data-act="practice">${icon("flame", "sm")} Start a practice incident now</button>
        <a class="btn quiet block" style="margin-top:8px" href="#/guide">Read the full guide</a>
      </div>`,
    how: () => `<div class="h2" style="font-size:28px">${t("You're on {dept}'s board", { dept: S.dept.name })}</div>
      <p class="muted" style="margin:6px 0 16px">Here's all you need to know.</p>
      <div class="panel"><div class="setup-steps">
        <div class="setup-step"><span class="tick num">1</span><span class="grow"><b>Paged?</b><small>Open the app and tap I'm responding on the incident.</small></span></div>
        <div class="setup-step"><span class="tick num">2</span><span class="grow"><b>On scene</b><small>Tap your name to change your status. Command sees it right away.</small></span></div>
        <div class="setup-step"><span class="tick num">3</span><span class="grow"><b>PAR called</b><small>Your phone sounds. Tap I'm accounted for.</small></span></div>
      </div></div>`,
  };

  const inboxEmail = () => {
    const domain = (CONFIG.INBOX_DOMAIN || "").trim() || (S.api.isDemo ? "calls.example.com" : "");
    return conn?.inbox_code && domain ? `${conn.inbox_code}@${domain}` : "";
  };
  const dispatchText = () => t("Hi, this is {name} from {dept}. Could you add {email} to our department's page list? It feeds our crew accountability board. Thanks.", { name: S.me?.name || "", dept: S.dept.name, email: inboxEmail() });

  const inviteText = (link) => `${t("Join {dept} on Fire Ground Board. Invite code: {code}", { dept: S.dept.name, code: S.dept.invite_code })}\n${link}`;

  // ---------------------------------------------------------------- what each step does
  const WIRE = {
    people: () => {
      const ta = root.querySelector('[name="roster"]'), out = root.querySelector("[data-count]");
      ta?.addEventListener("input", () => { const n = parseRoster(ta.value, RANKS, CREWS).length; out.textContent = n ? t("{n} people ready to add", { n }) : ""; });
    },
    dispatch: () => {
      const paging = S.dept.settings?.profile?.paging || "";
      if (!inboxEmail() || !paging || paging === "pager" || lastPage?.outcome === "created") return;
      poll = setInterval(async () => {
        if (!alive || steps[i] !== "dispatch") return;
        const top = (await S.api.listDispatchInbox(S.dept.id).catch(() => [])).find((m) => m.channel === "email") || null;
        if (top && (top.id !== lastPage?.id || top.outcome !== lastPage?.outcome)) {
          if (top.outcome === "created") track("setup_dispatch_live", "first dispatch page came in");
          paint();
        }
      }, 6000);
    },
    invite: () => {
      // Watch for crew joining while the chief is on this screen.
      poll = setInterval(async () => { if (!alive) return; const before = S.dept.seat_count; await refreshDept(); if (S.dept.seat_count !== before && steps[i] === "invite") paint(); }, 8000);
    },
  };

  async function saveDept() {
    const f = root.querySelector("#st-dept");
    if (!f) return;
    const v = (n) => (f.querySelector(`[name="${n}"]`)?.value || "").trim();
    // Keep what's already in the profile (ad source, paging answer) and only change these fields.
    const profile = { ...(S.dept.settings?.profile || {}), province: v("province"), town: v("town").slice(0, 60), size: v("size"), phone: v("phone").replace(/[^\d+()\-. x]/g, "").slice(0, 30) };
    const box = f.querySelector('[name="sms"]');
    if (box) {
      const want = box.checked, had = !!sms?.on;
      const digits = profile.phone.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
      if (want && !/^[2-9]\d{9}$/.test(digits)) {
        throw new Error(t("Add a 10 digit mobile number to get texts, or untick the box."));
      }
      if (want !== had || (want && sms?.phone && !sms.phone.endsWith(digits))) {
        await S.api.setSmsOptin(S.dept.id, digits, want, SMS_CONSENT, "setup");
        sms = { on: want, phone: "+1" + digits };
        if (want) track("sms_optin", "ticked texting in setup");
      }
    }
    await saveSettings({ profile });
    track("setup_dept", `${profile.town || ""} ${profile.province || ""}`.trim());
  }

  async function addTruck(name, kind) {
    const list = [...(S.dept.settings?.apparatus || [])];
    if (list.some((a) => a.name.toLowerCase() === name.toLowerCase())) return toast("That truck is already on the list.", true);
    if (list.length >= 30) return toast("That's the limit of 30 trucks.", true);
    list.push({ name: name.slice(0, 40), kind });
    await saveSettings({ apparatus: list });
    paint();
  }

  async function finish() {
    if (!crew) {
      try { await saveSettings({ setup_done: true }); } catch { /* not fatal */ }
      track("setup_done", "finished guided setup");
    } else {
      try { localStorage.setItem(`fgb_howto_${S.dept.id}`, "1"); } catch { /* private mode */ }
    }
    go("#/");
  }

  const off = bindActions(root, {
    back: () => { i = Math.max(0, i - 1); paint(); },
    skip: () => { i = Math.min(steps.length - 1, i + 1); if (!crew) remember(steps[i]); paint(); },
    later: () => {
      try { sessionStorage.setItem(`fgb_setup_later_${S.dept.id}`, "1"); } catch { /* private mode */ }
      track("setup_later", `left setup at ${steps[i]}`);
      go("#/");
    },
    next: async (b) => {
      b.disabled = true;
      try {
        if (i === steps.length - 1) return finish();
        // Saving can redraw the app; it picks up where we left off from this.
        if (!crew) remember(steps[i + 1]);
        if (steps[i] === "dept") { try { await saveDept(); } catch (e) { if (!crew) remember(steps[i]); throw e; } }
        i += 1;
        paint();
      } catch (e) { toast(friendlyError(e), true); b.disabled = false; }
    },
    paging: async (b) => {
      const profile = { ...(S.dept.settings?.profile || {}), paging: b.dataset.k };
      try { await saveSettings({ profile }); track(`setup_paging_${b.dataset.k}`, `gets paged by: ${b.dataset.k}`); paint(); }
      catch (e) { toast(friendlyError(e), true); }
    },
    "copy-inbox": async () => { if (await copyText(inboxEmail())) toast("Address copied."); },
    "ask-dispatch": async () => {
      const text = dispatchText();
      track("setup_ask_dispatch", "shared the dispatch request");
      if (navigator.share) { try { await navigator.share({ text }); return; } catch { /* cancelled */ } }
      if (await copyText(text)) toast("Copied. Paste it in an email or text to dispatch.");
    },
    "pager-box": async () => {
      const profile = { ...(S.dept.settings?.profile || {}), pager_box: true };
      try { await saveSettings({ profile }); track("setup_pager_box", "wants a plug-in pager box"); toast("Thanks. We'll let you know."); paint(); }
      catch (e) { toast(friendlyError(e), true); }
    },
    "test-page": async () => {
      if (testing) return;
      testing = true;
      paint();
      try {
        let id;
        if (S.api.isDemo) id = await S.api.startIncident(S.dept.id, { name: t("Test page"), address: "", call_type: "Other" });
        else {
          const r = await fetch(S.api.dispatchUrl(), {
            method: "POST",
            headers: { "content-type": "application/json", "x-dispatch-token": conn.dispatch_token },
            body: JSON.stringify({ name: t("Test page"), call_type: "Other", text: t("Test page from setup.") }),
          });
          const out = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(out.error === "Subscription inactive" ? "Your trial or plan isn't active, so pages can't start calls." : "The test page didn't go through. Try again in a minute.");
          id = out.incident_id;
        }
        if (id) await S.api.closeIncident(id).catch(() => {});
        track("setup_test_page", "sent a test page");
        toast("Test page worked. It started a call and closed it.");
      } catch (e) { toast(friendlyError(e), true); }
      testing = false;
      paint();
    },
    "quick-truck": (b) => {
      const k = b.dataset.k, list = S.dept.settings?.apparatus || [];
      let n = 1;
      while (list.some((a) => a.name.toLowerCase() === `${k} ${n}`.toLowerCase())) n += 1;
      addTruck(`${t(k)} ${n}`, k).catch((e) => toast(friendlyError(e), true));
    },
    "del-truck": async (b) => {
      const list = [...(S.dept.settings?.apparatus || [])];
      list.splice(Number(b.dataset.i), 1);
      try { await saveSettings({ apparatus: list }); paint(); } catch (e) { toast(friendlyError(e), true); }
    },
    "add-people": async (b) => {
      const people = parseRoster(root.querySelector('[name="roster"]').value, RANKS, CREWS);
      if (!people.length) return toast("Paste at least one name.", true);
      b.disabled = true;
      try { await S.api.importRoster(S.dept.id, people); toast(t("Added {n} to your roster.", { n: people.length })); track("setup_roster", `${people.length} people`); paint(); }
      catch (e) { toast(friendlyError(e), true); b.disabled = false; }
    },
    share: async () => {
      const text = inviteText(`${CONFIG.APP_URL}/#/join/${S.dept.invite_code}`);
      if (navigator.share) { try { await navigator.share({ title: t("Fire Ground Board invite"), text }); track("setup_invite", "shared the invite"); return; } catch { /* cancelled */ } }
      if (await copyText(text)) toast("Invite copied. Paste it in your group chat.");
    },
    copy: async () => { if (await copyText(`${CONFIG.APP_URL}/#/join/${S.dept.invite_code}`)) toast("Link copied."); },
    alerts: async () => {
      const ok = await askForPush();
      if (!ok && !IS_NATIVE) toast("Alerts weren't turned on. If you blocked them, allow notifications for this site in your browser settings.", true);
      paint();
    },
    practice: async (b) => {
      b.disabled = true;
      try {
        try { await saveSettings({ setup_done: true }); } catch { /* not fatal */ }
        const id = await S.api.startIncident(S.dept.id, { name: t("Practice"), address: "", call_type: "Other" });
        track("setup_practice", "started a practice incident");
        go(`#/incident/${id}`);
      } catch (e) { toast(friendlyError(e), true); b.disabled = false; }
    },
  });

  root.addEventListener("submit", onSubmit);
  async function onSubmit(e) {
    if (e.target.id === "st-truck") {
      e.preventDefault();
      const name = e.target.querySelector('[name="name"]').value.trim();
      if (!name) return toast("Enter the truck's name, like Engine 1.", true);
      addTruck(name, e.target.querySelector('[name="kind"]').value).catch((x) => toast(friendlyError(x), true));
    } else if (e.target.id === "st-dept" || e.target.id === "st-people") e.preventDefault();
  }

  paint().catch((e) => toast(friendlyError(e), true));
  return () => { alive = false; clearInterval(poll); off(); root.removeEventListener("submit", onSubmit); };
}
