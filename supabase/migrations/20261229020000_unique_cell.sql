-- One cell number per person in a department.
-- Texting R, calling in and text invites all find people by their cell, so two people with the same number
-- would be ambiguous. Existing duplicates are left alone; adding or changing a number to one already used is refused.

create or replace function public.cell_digits(p text)
returns text language sql immutable as $$
  select nullif(right(regexp_replace(coalesce(p, ''), '\D', '', 'g'), 10), '')
$$;

create or replace function public.members_unique_cell()
returns trigger language plpgsql security definer set search_path = public as $$
declare other text;
begin
  if new.phone is null or length(public.cell_digits(new.phone)) < 10 or not new.active or new.removed_at is not null then
    return new;
  end if;
  if tg_op = 'UPDATE' and public.cell_digits(old.phone) is not distinct from public.cell_digits(new.phone)
     and old.active and old.removed_at is null then
    return new; -- number didn't change
  end if;
  select name into other from public.members
    where dept_id = new.dept_id and id <> new.id and active and removed_at is null
      and public.cell_digits(phone) = public.cell_digits(new.phone)
    limit 1;
  if other is not null then
    raise exception 'That cell number is already on the roster for %. Each person needs their own number.', other
      using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists members_unique_cell on public.members;
create trigger members_unique_cell before insert or update of phone, active, removed_at on public.members
  for each row execute function public.members_unique_cell();
