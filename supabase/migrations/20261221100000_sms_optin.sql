-- Texting opt-in for department owners (setup help and account texts from Fire Ground Board, sent by Sydan).
-- One row per department. Only the owner can turn it on or off. Sydan reads it with the service role
-- and gets an 'sms_optin' platform event the moment someone opts in.
create table if not exists public.sms_optins (
  dept_id uuid primary key references public.departments(id) on delete cascade,
  user_id uuid not null,
  phone text not null check (phone ~ '^\+1[2-9][0-9]{9}$'),
  consent_text text not null check (length(consent_text) between 10 and 400),
  consented_at timestamptz not null default now(),
  opted_out_at timestamptz,
  source text check (source is null or length(source) <= 40)
);
alter table public.sms_optins enable row level security;
-- No policies on purpose: the app goes through the functions below, Sydan uses the service role.

create or replace function public.set_sms_optin(p_dept uuid, p_phone text, p_on boolean, p_text text default null, p_source text default null)
returns void language plpgsql security definer set search_path = public as $$
declare digits text; ph text;
begin
  if not exists (select 1 from public.members where dept_id = p_dept and user_id = auth.uid() and role = 'owner' and active) then
    raise exception 'only the department owner can change texting';
  end if;
  if not coalesce(p_on, false) then
    update public.sms_optins set opted_out_at = now() where dept_id = p_dept and opted_out_at is null;
    if found then perform public.log_platform_event('sms_optout', 'Texting turned off', null, p_dept, auth.uid(), null, '{}'::jsonb, false); end if;
    return;
  end if;
  digits := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
  if length(digits) = 11 and left(digits, 1) = '1' then digits := right(digits, 10); end if;
  if digits !~ '^[2-9][0-9]{9}$' then raise exception 'Enter a 10 digit mobile number.'; end if;
  ph := '+1' || digits;
  insert into public.sms_optins(dept_id, user_id, phone, consent_text, source)
    values (p_dept, auth.uid(), ph, left(coalesce(nullif(trim(p_text), ''), 'Text me setup help and tips from Fire Ground Board.'), 400), left(p_source, 40))
  on conflict (dept_id) do update set user_id = excluded.user_id, phone = excluded.phone, consent_text = excluded.consent_text,
    consented_at = now(), opted_out_at = null, source = excluded.source;
  perform public.log_platform_event('sms_optin', 'Texting turned on', null, p_dept, auth.uid(), null, jsonb_build_object('phone', ph, 'source', p_source), false);
end $$;
revoke execute on function public.set_sms_optin(uuid, text, boolean, text, text) from public, anon;
grant execute on function public.set_sms_optin(uuid, text, boolean, text, text) to authenticated;

create or replace function public.my_sms_optin(p_dept uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from public.members where dept_id = p_dept and user_id = auth.uid() and role = 'owner' and active)
    then (select jsonb_build_object('phone', o.phone, 'on', o.opted_out_at is null) from public.sms_optins o where o.dept_id = p_dept)
    else null end
$$;
revoke execute on function public.my_sms_optin(uuid) from public, anon;
grant execute on function public.my_sms_optin(uuid) to authenticated;
