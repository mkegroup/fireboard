// Twilio webhooks: signature check and TwiML replies.
// Secrets: TWILIO_TOKEN (to check the signature). Webhook URLs are SUPABASE_URL/functions/v1/<name>.

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function twiml(inner = ""): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`, {
    headers: { "Content-Type": "text/xml" },
  });
}
export const say = (s: string) => `<Say voice="Polly.Joanna">${xml(s)}</Say>`;
export const message = (s: string) => `<Message>${xml(s)}</Message>`;
export const gather = (action: string, prompt: string) =>
  `<Gather numDigits="1" timeout="7" action="${xml(action)}" method="POST">${say(prompt)}</Gather>`;

/** The public URL Twilio called (Supabase gives functions an internal URL, so rebuild it). */
export function publicUrl(req: Request, fn: string): string {
  const u = new URL(req.url);
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/${fn}${u.search}`;
}

/** Reads the form and checks X-Twilio-Signature. Null if it isn't really Twilio. */
export async function twilioForm(req: Request, fn: string): Promise<Record<string, string> | null> {
  const token = Deno.env.get("TWILIO_TOKEN");
  const sig = req.headers.get("X-Twilio-Signature") ?? "";
  if (!token || !sig || req.method !== "POST") return null;
  const form = Object.fromEntries(new URLSearchParams(await req.text()));
  const data = publicUrl(req, fn) + Object.keys(form).sort().map((k) => k + form[k]).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  const expect = btoa(String.fromCharCode(...mac));
  if (expect.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expect.length; i++) diff |= expect.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0 ? form : null;
}
