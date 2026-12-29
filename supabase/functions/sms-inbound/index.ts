// Texts to the Fire Ground number. Twilio "A message comes in" webhook.
// R (or RESP, RESPONDING, EN ROUTE, 10-8) puts the sender on their department's active call. PAR confirms a running PAR.
// Kept to words nobody says in normal chat, so a chief replying "yes" or "ok" to the texting agent isn't caught here.
// Anything else gets no reply here: chiefs' conversations are handled by the texting agent, which reads the same number.
import { adminClient } from "../_shared/util.ts";
import { message, twilioForm, twiml } from "../_shared/twilio.ts";

const RESPOND = /^(r|resp|responding|enroute|en route|10-?8)[.! ]*$/i;
const PAR = /^par[.! ]*$/i;

Deno.serve(async (req) => {
  const form = await twilioForm(req, "sms-inbound");
  if (!form) return new Response("Forbidden", { status: 403 });
  const body = (form.Body ?? "").trim();
  const action = RESPOND.test(body) ? "respond" : PAR.test(body) ? "par" : null;
  if (!action) return twiml();

  const { data: r, error } = await adminClient().rpc("phone_respond", { p_phone: form.From ?? "", p_action: action, p_via: "text" });
  if (error || !r) return twiml(message("Something went wrong on our end. Use the app or your radio."));

  const call = [r.incident, r.address].filter(Boolean).join(", ");
  if (r.ok && action === "respond") {
    return twiml(message(r.already
      ? `You're already on the board for ${call}.`
      : `Got it, ${r.first}. You're on the board as responding to ${call}. Text PAR when command calls one.`));
  }
  if (r.ok && action === "par") return twiml(message(`PAR confirmed, ${r.first}. Stay safe.`));
  switch (r.reason) {
    case "no_call": return twiml(message(`No active call for ${r.dept} right now. Text R when the page goes out.`));
    case "no_par": return twiml(message(`No PAR is running on ${r.incident} right now.`));
    case "not_on_call": return twiml(message(`You're not on the board for ${r.incident}. Text R first if you're responding.`));
    case "no_access": return twiml(message(`${r.dept}'s Fire Ground Board plan isn't active. Let your chief know.`));
    default: return twiml(message("This number isn't on a Fire Ground Board roster. Ask your chief to add your cell number to the roster."));
  }
});
