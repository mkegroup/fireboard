// Nightly safety net for per-seat billing. The app syncs seats whenever someone
// joins or leaves, but this makes sure Stripe always matches the real roster.
// Called by the scheduled GitHub Action with the RECONCILE_SECRET header.
import { makeStripe } from "../_shared/stripe.ts";
import type Stripe from "npm:stripe@17";
import { adminClient, env, json } from "../_shared/util.ts";
import { PLANS, priceFor, syncSeats } from "../_shared/seats.ts";
import { logError, logEvent, sweepAdminEvents } from "../_shared/admin.ts";
import { sweepOwnerEmails } from "../_shared/owner-mail.ts";

const stripe = makeStripe(env("STRIPE_SECRET_KEY"));
const MIN_SEATS = Math.max(1, Number(Deno.env.get("MIN_SEATS") ?? "1"));

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const secret = env("RECONCILE_SECRET", "");
  if (!secret || req.headers.get("x-reconcile-secret") !== secret) return json({ error: "Unauthorized" }, 401);

  const admin = adminClient();
  const { data: depts, error } = await admin.from("departments")
    .select("id, subscription_status, stripe_subscription_id, seats_paid")
    .not("stripe_subscription_id", "is", null)
    .in("subscription_status", ["active", "trialing", "past_due"]);
  if (error) return json({ error: error.message }, 500);

  let checked = 0, failed = 0;
  for (const d of depts ?? []) {
    try { await syncSeats(stripe, admin, d, MIN_SEATS); checked++; }
    catch (e) { failed++; console.error("reconcile failed", d.id, e); await logError(admin, "nightly seat check", e, d.id); }
  }

  // Trials worth a phone call: ending in the next day, or ended in the last day without a plan.
  const day = 86400_000;
  const now = Date.now();
  const { data: trials } = await admin.from("departments").select("id, name, trial_ends_at, subscription_status, seat_count")
    .in("subscription_status", ["none", "incomplete"])
    .gte("trial_ends_at", new Date(now - day).toISOString()).lte("trial_ends_at", new Date(now + day).toISOString());
  for (const d of trials ?? []) {
    const ending = new Date(d.trial_ends_at).getTime() > now;
    const kind = ending ? "trial_ending" : "trial_ended";
    const { data: dup } = await admin.from("platform_events").select("id").eq("kind", kind).eq("dept_id", d.id).limit(1);
    if (dup?.length) continue;
    await logEvent(admin, {
      kind, dept_id: d.id, notify: true,
      title: `${ending ? "Trial ends tomorrow" : "Trial ended with no plan"}: ${d.name}`,
      detail: `${d.seat_count} ${d.seat_count === 1 ? "person uses" : "people use"} the app. ${ending ? "A quick call could close it." : "Worth a follow-up."}`,
    });
  }
  // Billing self-check: all six plan prices exist in Stripe (made now if missing, so the first real checkout never waits),
  // and a live webhook is listening for the events the app needs.
  const prices: Record<string, string> = {};
  const problems: string[] = [];
  for (const p of PLANS) for (const iv of ["month", "year"] as const) {
    try {
      const id = await priceFor(stripe, p.key, iv);
      const pr = await stripe.prices.retrieve(id);
      const want = iv === "year" ? p.year : p.month;
      prices[`${p.key}_${iv}`] = `${id} ${pr.currency} ${pr.unit_amount} ${pr.active ? "active" : "INACTIVE"}`;
      if (pr.unit_amount !== want || pr.currency !== "cad" || !pr.active) problems.push(`${p.key} ${iv}: expected ${want} cad active`);
    } catch (e) { problems.push(`${p.key} ${iv}: ${(e as Error).message}`); }
  }
  const need = ["checkout.session.completed", "invoice.paid", "invoice.payment_failed", "customer.subscription.updated", "customer.subscription.deleted"];
  let webhook = "none found";
  try {
    const hooks = (await stripe.webhookEndpoints.list({ limit: 20 })).data.filter((h) => h.url.includes("/functions/v1/stripe-webhook"));
    let ok = hooks.find((h) => h.status === "enabled" && (h.enabled_events.includes("*") || need.every((x) => h.enabled_events.includes(x))));
    // The main endpoint is missing some events: add them (never removes any).
    const main = !ok && hooks.filter((h) => h.status === "enabled").sort((a, b) => b.enabled_events.length - a.enabled_events.length)[0];
    if (main) {
      const events = [...new Set([...main.enabled_events, ...need])] as Stripe.WebhookEndpointUpdateParams.EnabledEvent[];
      ok = await stripe.webhookEndpoints.update(main.id, { enabled_events: events });
      await logEvent(admin, { kind: "billing_fixed", notify: false, title: "Stripe webhook now sends invoice events", detail: events.join(", ") });
    }
    webhook = ok ? `ok (${ok.livemode ? "live" : "test"})` : hooks.length ? `found but missing events or disabled: ${hooks.map((h) => h.status + " " + h.enabled_events.join(",")).join(" | ")}` : "none found";
    if (!ok) problems.push(`webhook: ${webhook}`);
  } catch (e) { problems.push(`webhook check: ${(e as Error).message}`); }
  const mode = env("STRIPE_SECRET_KEY", "").startsWith("sk_live") || env("STRIPE_SECRET_KEY", "").startsWith("rk_live") ? "live" : "test";
  if (problems.length) await logError(admin, "billing self-check", new Error(problems.join("; ")));
  // Calls someone forgot to close: closed 24 hours after they started, so boards and stats stay right.
  const { data: closedStale, error: staleErr } = await admin.rpc("close_stale_incidents");
  if (staleErr) await logError(admin, "closing old calls", staleErr);

  await sweepAdminEvents(admin);
  const mail = await sweepOwnerEmails(admin).catch(async (e) => { await logError(admin, "owner emails", e); return { sent: 0 }; });
  return json({ checked, failed, closed_stale: closedStale ?? 0, emails: mail.sent, billing: { mode, webhook, prices, problems } }, failed || problems.length ? 207 : 200);
});
