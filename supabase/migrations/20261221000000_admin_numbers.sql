-- Admin numbers that match the real business.
-- 1. Departments owned by a platform admin (your own test departments) are left out of the overview.
-- 2. Monthly revenue uses the flat department prices when a plan has no stored amount (it used $9.99 a seat before).
-- 3. Calls left open by mistake close by themselves 24 hours after they started (run nightly by reconcile-seats).

-- When someone last opened the app. Sign-in time alone stays old for months because people stay signed in.
alter table public.members add column if not exists last_active_at timestamptz;

create or replace function public.touch_active(p_dept uuid)
returns void language sql security definer set search_path = public as $$
  update public.members set last_active_at = now()
  where dept_id = p_dept and user_id = auth.uid() and active
    and (last_active_at is null or last_active_at < now() - interval '1 hour')
$$;
revoke execute on function public.touch_active(uuid) from public, anon;
grant execute on function public.touch_active(uuid) to authenticated;

create or replace function public.dept_internal(d public.departments)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m join public.platform_admins pa on pa.user_id = m.user_id
    where m.dept_id = d.id and m.role = 'owner' and m.active
  )
$$;
revoke execute on function public.dept_internal(public.departments) from public, anon, authenticated;

create or replace function public.internal_depts()
returns table(id uuid) language sql stable security definer set search_path = public as $$
  select d.id from public.departments d where public.dept_internal(d)
$$;
revoke execute on function public.internal_depts() from public, anon, authenticated;

create or replace function public.dept_mrr(d public.departments)
returns numeric language sql immutable as $$
  select case
    when d.plan_amount is not null then round(case when d.plan_interval = 'year' then d.plan_amount / 12 else d.plan_amount end, 2)
    when d.plan_interval = 'year' then round(case when coalesce(d.seat_count, 1) <= 25 then 799 when d.seat_count <= 50 then 1299 else 1999 end / 12.0, 2)
    else (case when coalesce(d.seat_count, 1) <= 25 then 79 when d.seat_count <= 50 then 129 else 199 end)::numeric
  end
$$;

create or replace function public.admin_overview()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r jsonb;
begin
  perform public.admin_check();
  select jsonb_build_object(
    'mrr', coalesce((select sum(public.dept_mrr(d)) from public.departments d where not public.dept_internal(d) and d.subscription_status in ('active', 'past_due')), 0),
    'mrr_pending', coalesce((select sum(public.dept_mrr(d)) from public.departments d where not public.dept_internal(d) and d.subscription_status = 'trialing'), 0),
    'collected_30d', coalesce((select sum(amount) from public.platform_events where (dept_id is null or dept_id not in (select id from public.internal_depts())) and kind = 'payment' and at > now() - interval '30 days'), 0),
    'collected_all', coalesce((select sum(amount) from public.platform_events where (dept_id is null or dept_id not in (select id from public.internal_depts())) and kind = 'payment'), 0),
    'stages', coalesce((select jsonb_object_agg(s, n) from (select public.dept_stage(d) s, count(*) n from public.departments d where not public.dept_internal(d) group by 1) x), '{}'::jsonb),
    'departments', (select count(*) from public.departments d where not public.dept_internal(d)),
    'users', (select count(*) from auth.users),
    'users_new_7d', (select count(*) from auth.users where created_at > now() - interval '7 days'),
    'users_active_7d', (select count(distinct m.user_id) from public.members m join auth.users u on u.id = m.user_id where m.active and greatest(m.last_active_at, u.last_sign_in_at) > now() - interval '7 days'),
    'seats', (select count(*) from public.members where active and user_id is not null),
    'incidents_7d', (select count(*) from public.incidents where dept_id not in (select id from public.internal_depts()) and started_at > now() - interval '7 days'),
    'incidents_30d', (select count(*) from public.incidents where dept_id not in (select id from public.internal_depts()) and started_at > now() - interval '30 days'),
    'incidents_active', (select count(*) from public.incidents where dept_id not in (select id from public.internal_depts()) and status = 'active'),
    'incidents_from_dispatch_30d', (select count(*) from public.incidents where dept_id not in (select id from public.internal_depts()) and source in ('dispatch', 'email') and started_at > now() - interval '30 days'),
    'messages_7d', (select count(*) from public.incident_messages where created_at > now() - interval '7 days'),
    'phones', (select count(*) from public.push_devices),
    'internal', (select count(*) from public.internal_depts()),
    'weeks', (
      select jsonb_agg(jsonb_build_object(
        'week', to_char(w, 'YYYY-MM-DD'),
        'users', (select count(*) from auth.users where created_at >= w and created_at < w + interval '7 days'),
        'departments', (select count(*) from public.departments d where not public.dept_internal(d) and created_at >= w and created_at < w + interval '7 days'),
        'incidents', (select count(*) from public.incidents where dept_id not in (select id from public.internal_depts()) and started_at >= w and started_at < w + interval '7 days')
      ) order by w)
      from generate_series(date_trunc('week', now()) - interval '11 weeks', date_trunc('week', now()), interval '1 week') w
    ),
    'months', (
      select jsonb_agg(jsonb_build_object(
        'month', to_char(m, 'YYYY-MM'),
        'collected', coalesce((select sum(amount) from public.platform_events where (dept_id is null or dept_id not in (select id from public.internal_depts())) and kind = 'payment' and at >= m and at < m + interval '1 month'), 0)
      ) order by m)
      from generate_series(date_trunc('month', now()) - interval '11 months', date_trunc('month', now()), interval '1 month') m
    ),
    'attention', coalesce((
      select jsonb_agg(x order by x->>'sort') from (
        select jsonb_build_object('dept_id', d.id, 'name', d.name, 'why', 'overdue', 'sort', '1' || coalesce(d.past_due_since::text, ''), 'at', d.past_due_since) x
          from public.departments d where not public.dept_internal(d) and d.subscription_status = 'past_due'
        union all
        select jsonb_build_object('dept_id', d.id, 'name', d.name, 'why', 'trial_ending', 'sort', '2' || d.trial_ends_at::text, 'at', d.trial_ends_at)
          from public.departments d where not public.dept_internal(d) and public.dept_stage(d) = 'trial' and d.trial_ends_at < now() + interval '3 days'
        union all
        select jsonb_build_object('dept_id', d.id, 'name', d.name, 'why', 'trial_ended', 'sort', '3' || d.trial_ends_at::text, 'at', d.trial_ends_at)
          from public.departments d where not public.dept_internal(d) and public.dept_stage(d) = 'expired' and d.trial_ends_at > now() - interval '21 days'
        union all
        select jsonb_build_object('dept_id', e.dept_id, 'name', e.title, 'why', 'quote', 'sort', '0' || e.at::text, 'at', e.at)
          from public.platform_events e where (e.dept_id is null or e.dept_id not in (select id from public.internal_depts())) and e.kind = 'quote' and e.at > now() - interval '14 days'
        union all
        select jsonb_build_object('dept_id', e.dept_id, 'name', e.title, 'why', 'error', 'sort', '4' || e.at::text, 'at', e.at)
          from public.platform_events e where (e.dept_id is null or e.dept_id not in (select id from public.internal_depts())) and e.kind = 'error' and e.at > now() - interval '2 days'
      ) q
    ), '[]'::jsonb)
  ) into r;
  return r;
end $$;

create or replace function public.close_stale_incidents()
returns integer language plpgsql security definer set search_path = public as $$
declare n integer := 0; r record;
begin
  for r in select id, dept_id from public.incidents
    where status = 'active' and started_at < now() - interval '24 hours'
  loop
    update public.incidents set status = 'closed', closed_at = now(), par_started_at = null where id = r.id;
    delete from public.incident_locations where incident_id = r.id;
    insert into public.incident_events(incident_id, dept_id, actor, kind, message)
      values (r.id, r.dept_id, 'Fire Ground Board', 'incident', 'Closed automatically 24 hours after it started');
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function public.close_stale_incidents() from public, anon, authenticated;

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
        (select max(greatest(m.last_active_at, u.last_sign_in_at)) from public.members m join auth.users u on u.id = m.user_id where m.dept_id = d.id and m.active) as last_seen,
        public.dept_internal(d) as internal
      from public.departments d
      where p_search is null or p_search = '' or d.name ilike '%' || p_search || '%'
        or exists(select 1 from public.members m join auth.users u on u.id = m.user_id where m.dept_id = d.id and u.email ilike '%' || p_search || '%')
      order by d.created_at desc
      limit 500
    ) x
  ), '[]'::jsonb);
end $$;
