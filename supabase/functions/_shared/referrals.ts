// Refer a department (Nov 28, 2026): when a referred department starts a paid plan, it gets its
// first month free (a Stripe balance credit worth one month of its plan). When it makes its first
// real payment, the department that referred it gets a month free too. Each credit is claimed once
// in the referrals table before it's applied, so a retried webhook never credits twice.
import type Stripe from "npm:stripe@17";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { PLANS, planFor } from "./seats.ts";

/** One month of a department's plan, in cents. */
async function monthCents(admin: SupabaseClient, deptId: string): Promise<number> {
  const { data } = await admin.from("departments").select("seats_billed, seat_count").eq("id", deptId).maybeSingle();
  const p = PLANS.find((x) => x.max === data?.seats_billed) ?? planFor(data?.seat_count ?? 1);
  return p.month;
}

async function credit(stripe: Stripe, customer: string, cents: number, note: string) {
  await stripe.customers.createBalanceTransaction(customer, { amount: -Math.abs(cents), currency: "cad", description: note });
}

/** The referred department just started a plan: its first month is on us. */
export async function creditReferred(stripe: Stripe, admin: SupabaseClient, deptId: string, customer: string): Promise<boolean> {
  const { data: claimed } = await admin.from("referrals").update({ referred_credited_at: new Date().toISOString() })
    .eq("referred_dept", deptId).is("referred_credited_at", null).select("id");
  if (!claimed?.length) return false;
  try {
    await credit(stripe, customer, await monthCents(admin, deptId), "Referral: first month free");
    return true;
  } catch (e) {
    await admin.from("referrals").update({ referred_credited_at: null }).eq("referred_dept", deptId);
    throw e;
  }
}

/** The referred department paid for real: the department that referred it gets a month free. */
export async function creditReferrer(stripe: Stripe, admin: SupabaseClient, referredDeptId: string): Promise<string | null> {
  const { data: claimed } = await admin.from("referrals").update({ referrer_credited_at: new Date().toISOString() })
    .eq("referred_dept", referredDeptId).is("referrer_credited_at", null).select("referrer_dept");
  const src = claimed?.[0]?.referrer_dept as string | undefined;
  if (!src) return null;
  const { data: d } = await admin.from("departments").select("id, name, stripe_customer_id, referral_credit_cents").eq("id", src).maybeSingle();
  if (!d) return null;
  const cents = await monthCents(admin, src);
  if (d.stripe_customer_id) {
    await credit(stripe, d.stripe_customer_id as string, cents, "Referral: a free month for referring a department");
  } else {
    // No billing account yet (still on the free trial): kept and applied when they choose a plan.
    await admin.from("departments").update({ referral_credit_cents: (d.referral_credit_cents ?? 0) + cents }).eq("id", src);
  }
  return d.name as string;
}

/** Credit earned before this department had a billing account. Applied once it has one. */
export async function applyPendingCredit(stripe: Stripe, admin: SupabaseClient, deptId: string, customer: string) {
  const { data: d } = await admin.from("departments").select("referral_credit_cents").eq("id", deptId).maybeSingle();
  const cents = Number(d?.referral_credit_cents ?? 0);
  if (cents <= 0) return;
  const { data: claimed } = await admin.from("departments").update({ referral_credit_cents: 0 })
    .eq("id", deptId).eq("referral_credit_cents", cents).select("id");
  if (!claimed?.length) return;
  await credit(stripe, customer, cents, "Referral credit");
}
