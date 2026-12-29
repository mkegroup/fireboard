// Text invites for the crew. Called by an owner or officer from the roster.
// Body: { dept_id, member_ids?: string[] }  (no ids = everyone on the roster without the app who has a cell number)
// Each person gets one text from the department's Fire Ground number with a personal join link.
// Limits: one text per person per 24 hours, 3 in total, 60 a day per department.
// Secrets: TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM (e.g. +13435053473).
import { adminClient, appUrl, getUser, json, lockedCors, membership } from "../_shared/util.ts";
import { logError } from "../_shared/admin.ts";

const DAY = 24 * 3600 * 1000;
const MAX_PER_PERSON = 3;
const MAX_PER_DAY = 60;

/** Canadian / US number to E.164, or null. */
function e164(raw: string | null): string | null {
  const d = (raw ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(d) ? `+1${d}` : null;
}

function token(): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(b, (x) => "abcdefghjkmnpqrstuvwxyz23456789"[x % 31]).join("");
}

const WORDS = {
  en: (dept: string, who: string, url: string) =>
    `${dept}: ${who} added you to Fire Ground Board, the board your department uses on calls. Join here: ${url} Reply STOP to opt out.`,
  fr: (dept: string, who: string, url: string) =>
    `${dept} : ${who} vous a ajouté à Fire Ground Board, le tableau que votre service utilise sur les appels. Joignez-vous ici : ${url} Répondez STOP pour ne plus recevoir de textos.`,
  es: (dept: string, who: string, url: string) =>
    `${dept}: ${who} lo agregó a Fire Ground Board, el tablero que su departamento usa en las llamadas. Únase aquí: ${url} Responda STOP para no recibir más mensajes.`,
};

async function sendSms(to: string, body: string): Promise<{ ok: boolean; error?: string }> {
  const sid = Deno.env.get("TWILIO_SID"), tok = Deno.env.get("TWILIO_TOKEN"), from = Deno.env.get("TWILIO_FROM");
  if (!sid || !tok || !from) return { ok: false, error: "texting_not_set_up" };
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${sid}:${tok}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
  });
  if (r.ok) return { ok: true };
  const j = await r.json().catch(() => ({}));
  // 21610: the person replied STOP before. 21211/21614: not a mobile number.
  return { ok: false, error: j?.code === 21610 ? "opted_out" : [21211, 21614].includes(j?.code) ? "bad_number" : `twilio_${j?.code ?? r.status}` };
}

Deno.serve(lockedCors(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const user = await getUser(req);
  if (!user) return json({ error: "Sign in first." }, 401);
  const body = await req.json().catch(() => ({}));
  const deptId = typeof body.dept_id === "string" ? body.dept_id : "";
  const admin = adminClient();
  const me = deptId ? await membership(admin, deptId, user.id) : null;
  if (!me || me.role === "member") return json({ error: "Only officers can send invites." }, 403);

  const { data: dept } = await admin.from("departments").select("id, name").eq("id", deptId).single();
  const { data: meRow } = await admin.from("members").select("name, rank, lang").eq("id", me.id).single();
  const langRaw = String(meRow?.lang ?? "en"); // the inviter's language, which is usually the department's
  const lang = (["fr", "es"].includes(langRaw) ? langRaw : "en") as keyof typeof WORDS;

  let q = admin.from("members").select("id, name, phone").eq("dept_id", deptId).eq("active", true).is("user_id", null).not("phone", "is", null);
  if (Array.isArray(body.member_ids) && body.member_ids.length) q = q.in("id", body.member_ids.filter((x: unknown) => typeof x === "string").slice(0, 200));
  const { data: people } = await q;
  const { data: invites } = await admin.from("member_invites").select("member_id, token, sent_at, sent_count").eq("dept_id", deptId);
  const byMember = new Map((invites ?? []).map((i) => [i.member_id, i]));
  const sentToday = (invites ?? []).filter((i) => i.sent_at && Date.now() - new Date(i.sent_at).getTime() < DAY).length;

  const result = { sent: 0, skipped_recent: 0, skipped_limit: 0, bad_number: 0, opted_out: 0, failed: 0, not_set_up: false };
  let budget = Math.max(0, MAX_PER_DAY - sentToday);
  for (const p of people ?? []) {
    const to = e164(p.phone);
    if (!to) { result.bad_number++; continue; }
    const prev = byMember.get(p.id);
    if (prev?.sent_at && Date.now() - new Date(prev.sent_at).getTime() < DAY) { result.skipped_recent++; continue; }
    if ((prev?.sent_count ?? 0) >= MAX_PER_PERSON || budget <= 0) { result.skipped_limit++; continue; }
    const tok = prev?.token ?? token();
    if (!prev) {
      const { error } = await admin.from("member_invites").insert({ member_id: p.id, dept_id: deptId, token: tok });
      if (error) { result.failed++; continue; }
    }
    const who = [meRow?.rank, meRow?.name].filter(Boolean).join(" ") || "Your chief";
    const r = await sendSms(to, WORDS[lang](dept?.name ?? "Your department", who, `${appUrl()}/?invite=${tok}`));
    if (r.ok) {
      result.sent++; budget--;
      await admin.from("member_invites").update({ sent_at: new Date().toISOString(), sent_count: (prev?.sent_count ?? 0) + 1, sent_by: user.id }).eq("member_id", p.id);
    } else if (r.error === "texting_not_set_up") { result.not_set_up = true; break; }
    else if (r.error === "opted_out") result.opted_out++;
    else if (r.error === "bad_number") result.bad_number++;
    else { result.failed++; logError(admin, "crew-invite", r.error ?? "send failed", deptId); }
  }
  return json(result);
}));
