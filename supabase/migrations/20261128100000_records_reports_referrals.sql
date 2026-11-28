-- ============================================================
-- Nov 28, 2026: My record, availability, end-of-call reports, referrals.
-- ============================================================

-- ---------- availability (Me page, visible to officers on the roster) ----------
alter table public.members add column if not exists availability text not null default 'available'
  check (availability in ('available', 'away'));
alter table public.members add column if not exists away_until date;
alter table public.members add column if not exists away_note text check (away_note is null or length(away_note) <= 120);
grant select (availability, away_until, away_note) on public.members to authenticated;
grant update (availability, away_until, away_note) on public.members to authenticated;

-- ---------- end-of-call report (filled in after the call, officers) ----------
alter table public.incidents add column if not exists report jsonb;
grant update (report) on public.incidents to authenticated;

-- Officers fill in the report after the call too, so editing it doesn't need the board to be live.
create or replace function public.save_incident_report(p_incident uuid, p_report jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare d uuid;
begin
  select dept_id into d from public.incidents where id = p_incident;
  if d is null then raise exception 'incident not found'; end if;
  if not public.is_officer(d) then raise exception 'only officers can edit the report'; end if;
  if p_report is not null and length(p_report::text) > 20000 then raise exception 'report too long'; end if;
  update public.incidents set report = p_report where id = p_incident;
end $$;
revoke execute on function public.save_incident_report(uuid, jsonb) from anon;
grant execute on function public.save_incident_report(uuid, jsonb) to authenticated;

-- ---------- referrals ----------
alter table public.departments add column if not exists ref_code text unique;
alter table public.departments add column if not exists referred_by uuid references public.departments(id) on delete set null;
-- Credit owed to this department that couldn't be applied in Stripe yet (no billing account). Service role only.
alter table public.departments add column if not exists referral_credit_cents int not null default 0;
update public.departments set ref_code = public.gen_code(8) where ref_code is null;
alter table public.departments alter column ref_code set default public.gen_code(8);
grant select (ref_code, referred_by) on public.departments to authenticated;

create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_dept uuid not null references public.departments(id) on delete cascade,
  referred_dept uuid not null unique references public.departments(id) on delete cascade,
  created_at timestamptz not null default now(),
  referred_credited_at timestamptz,
  referrer_credited_at timestamptz
);
alter table public.referrals enable row level security;
create policy referrals_select on public.referrals for select to authenticated
  using (public.is_owner(referrer_dept) or public.is_owner(referred_dept));
revoke insert, update, delete on public.referrals from anon, authenticated;

-- A department made from someone's referral link. Only the new department's owner, only within
-- a week of making it, only once, and never your own department.
create or replace function public.claim_referral(p_dept uuid, p_code text)
returns boolean language plpgsql security definer set search_path = public as $$
declare src uuid; made timestamptz;
begin
  if not public.is_owner(p_dept) then return false; end if;
  select id into src from public.departments where ref_code = upper(trim(coalesce(p_code, '')));
  if src is null or src = p_dept then return false; end if;
  if public.is_owner(src) then return false; end if;
  select created_at into made from public.departments where id = p_dept;
  if made < now() - interval '7 days' then return false; end if;
  if exists(select 1 from public.departments where id = p_dept and referred_by is not null) then return false; end if;
  update public.departments set referred_by = src where id = p_dept;
  insert into public.referrals(referrer_dept, referred_dept) values (src, p_dept) on conflict do nothing;
  begin
    perform public.log_platform_event('signup', 'Referral: ' || (select name from public.departments where id = p_dept),
      'Referred by ' || (select name from public.departments where id = src) || '. Both get a free month once they pay.',
      p_dept, null, null, jsonb_build_object('referrer', src), false);
  exception when others then null;
  end;
  return true;
end $$;
revoke execute on function public.claim_referral(uuid, text) from anon;
grant execute on function public.claim_referral(uuid, text) to authenticated;

-- What a referrer sees: the departments that used their link and whether each has paid.
create or replace function public.my_referrals(p_dept uuid)
returns table(name text, joined_at timestamptz, paying boolean, credited boolean)
language sql stable security definer set search_path = public as $$
  select d.name, r.created_at,
         (d.subscription_status in ('active', 'past_due') or r.referrer_credited_at is not null),
         r.referrer_credited_at is not null
    from public.referrals r join public.departments d on d.id = r.referred_dept
   where r.referrer_dept = p_dept and public.is_owner(p_dept)
   order by r.created_at desc
$$;
revoke execute on function public.my_referrals(uuid) from anon;
grant execute on function public.my_referrals(uuid) to authenticated;

-- The sign-up page shows who invited you. Name only.
create or replace function public.referral_preview(p_code text)
returns text language sql stable security definer set search_path = public as $$
  select name from public.departments where ref_code = upper(trim(coalesce(p_code, ''))) limit 1
$$;
grant execute on function public.referral_preview(text) to anon, authenticated;
