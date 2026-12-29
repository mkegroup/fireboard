// Turns off two-step sign-in for someone who lost the phone with their authenticator app.
// Owners can do it for people in their department. Platform admins can do it for anyone, by email.
// Body: { dept_id, member_id }  or  { email } (platform admins only).
import { adminClient, getUser, json, lockedCors, membership } from "../_shared/util.ts";
import { logEvent } from "../_shared/admin.ts";

Deno.serve(lockedCors(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const user = await getUser(req);
  if (!user) return json({ error: "Sign in first." }, 401);
  const body = await req.json().catch(() => ({}));
  const admin = adminClient();

  let targetId: string | null = null, label = "";
  if (typeof body.email === "string" && body.email.includes("@")) {
    const { data: pa } = await admin.from("platform_admins").select("user_id").eq("user_id", user.id).maybeSingle();
    if (!pa) return json({ error: "Not allowed." }, 403);
    const { data: hit } = await admin.rpc("admin_user_id_by_email", { p_email: body.email.trim().toLowerCase() });
    targetId = hit ?? null; label = body.email.trim().toLowerCase();
  } else if (typeof body.dept_id === "string" && typeof body.member_id === "string") {
    const me = await membership(admin, body.dept_id, user.id);
    if (me?.role !== "owner") return json({ error: "Only the department owner can do this." }, 403);
    const { data: m } = await admin.from("members").select("user_id, name").eq("id", body.member_id).eq("dept_id", body.dept_id).maybeSingle();
    targetId = m?.user_id ?? null; label = m?.name ?? "";
  }
  if (!targetId) return json({ error: "Couldn't find that person." }, 404);
  if (targetId === user.id) return json({ error: "Turn your own off from the Me page." }, 400);

  const { data: list, error } = await admin.auth.admin.mfa.listFactors({ userId: targetId });
  if (error) return json({ error: error.message }, 500);
  let removed = 0;
  for (const f of list?.factors ?? []) {
    const { error: e } = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: targetId });
    if (!e) removed++;
  }
  await logEvent(admin, { kind: "security", title: `Two-step sign-in reset for ${label}`, detail: `By ${user.email ?? user.id}. ${removed} app code(s) removed.`, dept_id: body.dept_id ?? null, notify: true }).catch(() => {});
  return json({ removed });
}));
