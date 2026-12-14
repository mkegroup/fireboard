-- Admin: show where each department came from (ad, search, post) and whether it has become a real user.
create or replace function public.admin_departments(p_search text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.admin_check();
  return coalesce((
    select jsonb_agg(row_to_json(x)::jsonb order by x.created_at desc) from (
      select d.id, d.name, d.created_at, d.trial_ends_at, d.subscription_status, public.dept_stage(d) as stage,
        d.plan_interval, d.plan_amount, d.plan_invoice, d.plan_custom, d.plan_cancel_at, d.seat_count, public.dept_mrr(d) as mrr,
        d.stripe_customer_id, d.stripe_subscription_id,
        d.settings->'profile'->'source' as source, d.settings->>'activated_at' as activated_at,
        (select count(*) from public.members m where m.dept_id = d.id and m.active) as roster,
        (select u.email from public.members m join auth.users u on u.id = m.user_id where m.dept_id = d.id and m.role = 'owner' and m.active order by m.created_at limit 1) as owner_email,
        (select max(i.started_at) from public.incidents i where i.dept_id = d.id) as last_incident,
        (select count(*) from public.incidents i where i.dept_id = d.id and i.started_at > now() - interval '30 days') as incidents_30d,
        (select max(u.last_sign_in_at) from public.members m join auth.users u on u.id = m.user_id where m.dept_id = d.id and m.active) as last_seen
      from public.departments d
      where p_search is null or p_search = '' or d.name ilike '%' || p_search || '%'
        or exists(select 1 from public.members m join auth.users u on u.id = m.user_id where m.dept_id = d.id and u.email ilike '%' || p_search || '%')
      order by d.created_at desc
      limit 500
    ) x
  ), '[]'::jsonb);
end $$;
