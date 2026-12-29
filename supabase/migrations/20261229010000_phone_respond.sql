-- Respond by text or phone call.
-- Members text R (or call) the Fire Ground number. Their caller ID is matched to the roster,
-- and they go on the board of their department's newest active call. Texting PAR confirms a running PAR.
-- Only the server (sms-inbound / voice-inbound functions) can call this.

create or replace function public.phone_respond(p_phone text, p_action text, p_via text default 'text')
returns json language plpgsql security definer set search_path = public as $$
declare
  digits text := right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 10);
  m public.members;
  inc public.incidents;
  d public.departments;
  pid uuid;
  cur text;
begin
  if length(digits) < 10 or p_action not in ('lookup', 'respond', 'par') then
    return json_build_object('ok', false, 'reason', 'unknown');
  end if;

  -- The newest active call (last 12 hours) in any department this number is on the roster of.
  select i.* into inc from public.incidents i
    where i.status = 'active' and i.started_at > now() - interval '12 hours'
      and i.dept_id in (
        select mm.dept_id from public.members mm
        where mm.active and mm.removed_at is null and mm.pending_at is null
          and right(regexp_replace(coalesce(mm.phone, ''), '\D', '', 'g'), 10) = digits
          and public.dept_has_access(mm.dept_id))
    order by i.started_at desc limit 1;

  if inc.id is null then
    select mm.* into m from public.members mm
      where mm.active and mm.removed_at is null and mm.pending_at is null
        and right(regexp_replace(coalesce(mm.phone, ''), '\D', '', 'g'), 10) = digits
      order by mm.user_id is null, mm.created_at limit 1;
    if m.id is null then return json_build_object('ok', false, 'reason', 'unknown'); end if;
    select * into d from public.departments where id = m.dept_id;
    return json_build_object('ok', false, 'reason', case when public.dept_has_access(m.dept_id) then 'no_call' else 'no_access' end,
      'first', split_part(m.name, ' ', 1), 'dept', d.name);
  end if;

  select mm.* into m from public.members mm
    where mm.dept_id = inc.dept_id and mm.active and mm.removed_at is null and mm.pending_at is null
      and right(regexp_replace(coalesce(mm.phone, ''), '\D', '', 'g'), 10) = digits
    order by mm.user_id is null, mm.created_at limit 1;
  select * into d from public.departments where id = inc.dept_id;
  select id, status into pid, cur from public.incident_personnel where incident_id = inc.id and member_id = m.id;

  if p_action = 'respond' then
    if pid is null then
      insert into public.incident_personnel(incident_id, dept_id, member_id, user_id, name, rank, crew, status)
        values (inc.id, inc.dept_id, m.id, m.user_id, m.name, m.rank, m.crew, 'Responding');
      insert into public.incident_events(incident_id, dept_id, actor, kind, message)
        values (inc.id, inc.dept_id, m.name, 'note', m.name || ' responded by ' || case when p_via = 'call' then 'phone call' else 'text' end);
      cur := null;
    end if;
  elsif p_action = 'par' then
    if inc.par_started_at is null then
      return json_build_object('ok', false, 'reason', 'no_par', 'first', split_part(m.name, ' ', 1), 'incident', inc.name);
    end if;
    if pid is null then
      return json_build_object('ok', false, 'reason', 'not_on_call', 'first', split_part(m.name, ' ', 1), 'incident', inc.name);
    end if;
    update public.incident_personnel set par_ack_at = now() where id = pid and par_ack_at is null;
  end if;

  return json_build_object('ok', true, 'action', p_action, 'first', split_part(m.name, ' ', 1),
    'incident', inc.name, 'address', inc.address, 'call_type', inc.call_type, 'dept', d.name,
    'already', cur is not null, 'status', cur, 'par', inc.par_started_at is not null);
end $$;
revoke execute on function public.phone_respond(text, text, text) from public, anon, authenticated;
