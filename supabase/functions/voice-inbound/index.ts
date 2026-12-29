// Calls to the Fire Ground number. Twilio "A call comes in" webhook.
// The caller ID is matched to the roster. Press 1 to go on the board as responding, 2 to confirm a running PAR.
import { adminClient } from "../_shared/util.ts";
import { gather, say, twilioForm, twiml } from "../_shared/twilio.ts";

const FN = "voice-inbound";
const self = () => `${Deno.env.get("SUPABASE_URL")}/functions/v1/${FN}?step=pick`;

Deno.serve(async (req) => {
  const form = await twilioForm(req, FN);
  if (!form) return new Response("Forbidden", { status: 403 });
  const admin = adminClient();
  const from = form.From ?? "";
  const step = new URL(req.url).searchParams.get("step");

  if (step === "pick") {
    const action = form.Digits === "1" ? "respond" : form.Digits === "2" ? "par" : null;
    if (!action) return twiml(say("No problem. Goodbye.") + "<Hangup/>");
    const { data: r } = await admin.rpc("phone_respond", { p_phone: from, p_action: action, p_via: "call" });
    if (r?.ok && action === "respond") return twiml(say(r.already ? "You're already on the board. Drive safe." : `Got it ${r.first}. You're on the board as responding. Drive safe.`) + "<Hangup/>");
    if (r?.ok && action === "par") return twiml(say(`PAR confirmed. Stay safe ${r.first}.`) + "<Hangup/>");
    if (r?.reason === "not_on_call") return twiml(say("You're not on the board for this call yet. Call back and press 1 if you're responding.") + "<Hangup/>");
    return twiml(say("No PAR is running right now. Goodbye.") + "<Hangup/>");
  }

  const { data: r, error } = await admin.rpc("phone_respond", { p_phone: from, p_action: "lookup", p_via: "call" });
  if (error || !r) return twiml(say("Fire Ground Board can't take this call right now. Use the app or your radio.") + "<Hangup/>");
  if (!r.ok) {
    const line = r.reason === "no_call" ? `Fire Ground Board. There's no active call for ${r.dept} right now. Goodbye.`
      : r.reason === "no_access" ? `Fire Ground Board. ${r.dept}'s plan isn't active. Let your chief know. Goodbye.`
      : "Fire Ground Board. This number isn't on a department roster. Ask your chief to add your cell number. Goodbye.";
    return twiml(say(line) + "<Hangup/>");
  }
  const what = [r.call_type || r.incident, r.address].filter(Boolean).join(", at ");
  const prompt = `Fire Ground Board. ${what}. Press 1 if you're responding.${r.par ? " Press 2 to confirm PAR." : ""}`;
  return twiml(gather(self(), prompt) + say("Nothing pressed. Goodbye.") + "<Hangup/>");
});
