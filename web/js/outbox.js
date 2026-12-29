// Works with no signal: status changes and PAR taps made offline are kept on this phone
// and sent in order once there's a connection again. The board also keeps the last copy
// of each incident so it still opens with no signal.
import { S } from "./state.js";
import { toast } from "./ui.js";
import { friendlyError } from "./util.js";

const KEY = "fgb_outbox";
const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; } };
const write = (q) => { try { localStorage.setItem(KEY, JSON.stringify(q)); } catch { /* full or private */ } updateStrip(); };

export const pending = () => read().length;
export function pendingFor(incidentId) { return read().filter((o) => o.incidentId === incidentId); }

export function isNetError(e) {
  return navigator.onLine === false || /failed to fetch|network|no connection|load failed|timed? ?out|fetch/i.test(String(e?.message || e));
}

/** Run a board change now, or keep it for later if there's no signal. Returns "sent", "queued" or throws. */
export async function sendOrQueue(op) {
  if (S.api?.isDemo) { await run(op); return "sent"; }
  if (navigator.onLine !== false) {
    try { await run(op); return "sent"; } catch (e) { if (!isNetError(e)) throw e; }
  }
  const q = read().filter((o) => !(o.kind === op.kind && o.personnelId === op.personnelId)); // newest tap wins
  q.push({ ...op, at: Date.now() });
  write(q);
  return "queued";
}

function run(op) {
  if (op.kind === "status") return S.api.updatePersonnel(op.personnelId, { status: op.status });
  if (op.kind === "ack") return S.api.ackPar(op.personnelId);
  return Promise.resolve();
}

let flushing = false;
export async function flush() {
  if (flushing || navigator.onLine === false || !S.api || S.api.isDemo) return;
  flushing = true;
  try {
    let q = read(), sent = 0;
    while (q.length) {
      try { await run(q[0]); sent++; } catch (e) {
        if (isNetError(e)) break;
        // The call closed or the person came off the board meanwhile. Drop it and say so.
        toast(friendlyError(e), true);
      }
      q = q.slice(1); write(q);
    }
    if (sent) toast(sent === 1 ? "Back online. 1 change sent." : `Back online. ${sent} changes sent.`);
  } finally { flushing = false; }
}

/** Board copy kept for opening with no signal. */
export function saveCopy(incidentId, state) {
  try { localStorage.setItem(`fgb_inc_${incidentId}`, JSON.stringify({ at: Date.now(), state })); } catch { /* full */ }
}
export function loadCopy(incidentId) {
  try { return JSON.parse(localStorage.getItem(`fgb_inc_${incidentId}`) || "null"); } catch { return null; }
}

function updateStrip() {
  const el = document.querySelector(".offline-strip");
  const n = pending();
  if (!el) return;
  el.textContent = n
    ? `No signal. ${n === 1 ? "1 change is" : `${n} changes are`} saved on this phone and will send when you're back online.`
    : "No signal. Status changes and PAR taps save on this phone and send when you're back online.";
}

export function startOutbox() {
  window.addEventListener("online", () => setTimeout(async () => {
    await flush();
    if (location.hash.startsWith("#/incident/")) S.rerender?.(); // reload the board fresh
  }, 800));
  setInterval(() => { if (pending()) flush(); }, 20000);
  setTimeout(flush, 3000);
  updateStrip();
}
