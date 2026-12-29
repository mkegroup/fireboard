-- Text invites for the crew.
-- An officer texts roster people who don't have the app yet. Each text carries a personal link.
-- Opening it and signing in ties that person to their own roster entry (no duplicate, no approval wait).
-- Tokens live in their own table with no policies, so only the server can read them.

create table if not exists public.member_invites (
  member_id uuid primary key references public.members(id) on delete cascade,
  dept_id uuid not null references public.departments(id) on delete cascade,
  token text not null unique,
  sent_at timestamptz,
  sent_count int not null default 0,
  sent_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.member_invites enable row level security;
revoke all on public.member_invites from anon, authenticated;

-- When each roster person was last texted, for the roster screen. Officers only.
create or replace function public.invite_status(p_dept uuid)
returns table(member_id uuid, sent_at timestamptz, sent_count int)
language plpgsql security definer set search_path = public stable as $$
begin
  if not public.is_officer(p_dept) then raise exception 'not allowed'; end if;
  return query select i.member_id, i.sent_at, i.sent_count from public.member_invites i where i.dept_id = p_dept;
end $$;
revoke execute on function public.invite_status(uuid) from public, anon;
grant execute on function public.invite_status(uuid) to authenticated;

-- Department name for an invite link, shown before sign-in. Null if the link is used or wrong.
create or replace function public.invite_link_preview(p_token text)
returns json language sql security definer set search_path = public stable as $$
  select json_build_object('dept', d.name, 'name', m.name)
  from public.member_invites i
  join public.members m on m.id = i.member_id
  join public.departments d on d.id = i.dept_id
  where i.token = trim(coalesce(p_token, '')) and m.user_id is null and m.active
  limit 1;
$$;
revoke execute on function public.invite_link_preview(text) from public;
grant execute on function public.invite_link_preview(text) to anon, authenticated;

-- The signed-in person takes over the roster entry the link was made for.
create or replace function public.claim_invite(p_token text)
returns uuid language plpgsql security definer set search_path = public as $$
declare inv public.member_invites; m public.members; mine public.members;
begin
  perform public.invite_guard();
  select * into inv from public.member_invites where token = trim(coalesce(p_token, ''));
  if inv.member_id is null then
    insert into public.invite_attempts(user_id) values (auth.uid());
    return null;
  end if;
  select * into m from public.members where id = inv.member_id for update;
  if m.id is null or not m.active then return null; end if;
  if m.user_id is not null then
    return case when m.user_id = auth.uid() then m.dept_id else null end;
  end if;
  select * into mine from public.members where dept_id = m.dept_id and user_id = auth.uid();
  if mine.id is not null then
    if mine.removed_at is not null then raise exception 'removed from this department'; end if;
    -- They already joined with the code. Keep that row and retire the invite.
    delete from public.member_invites where member_id = m.id;
    return m.dept_id;
  end if;
  update public.members set user_id = auth.uid(), pending_at = null where id = m.id;
  delete from public.member_invites where member_id = m.id;
  update public.departments set seat_count =
    (select count(*) from public.members where dept_id = m.dept_id and user_id is not null and active)
    where id = m.dept_id;
  return m.dept_id;
end $$;
revoke execute on function public.claim_invite(text) from public, anon;
grant execute on function public.claim_invite(text) to authenticated;
