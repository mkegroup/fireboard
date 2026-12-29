-- Two-step sign-in (an authenticator app code on top of the email code).
-- Once someone turns it on, their session only counts after they've entered the app code (Supabase marks it aal2).
-- Every department check goes through is_member / is_officer / is_owner, so gating those gates the whole app,
-- including direct API calls with a stolen email-code session.

create or replace function public.mfa_ok()
returns boolean language sql stable security definer set search_path = public, auth as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
$$;
revoke execute on function public.mfa_ok() from public;
grant execute on function public.mfa_ok() to anon, authenticated, service_role;

create or replace function public.is_member(d uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.members where dept_id = d and user_id = auth.uid() and active) and public.mfa_ok()
$$;

create or replace function public.is_officer(d uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.members
    where dept_id = d and user_id = auth.uid() and active and role in ('owner','officer')) and public.mfa_ok()
$$;

create or replace function public.is_owner(d uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.members
    where dept_id = d and user_id = auth.uid() and active and role = 'owner') and public.mfa_ok()
$$;

create or replace function public.is_platform_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.platform_admins where user_id = auth.uid()) and public.mfa_ok()
$$;

-- For the reset function: find a user by email (server only).
create or replace function public.admin_user_id_by_email(p_email text)
returns uuid language sql stable security definer set search_path = public, auth as $$
  select id from auth.users where lower(email) = lower(trim(p_email)) limit 1
$$;
revoke execute on function public.admin_user_id_by_email(text) from public, anon, authenticated;
