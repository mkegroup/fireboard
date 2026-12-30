-- The two bigger plans cost less from Dec 30, 2026 ($999 and $1,499 a year, $99 and $149 a month).
-- Only used for admin revenue estimates when a plan has no stored amount.
create or replace function public.dept_mrr(d public.departments)
returns numeric language sql immutable as $$
  select case
    when d.plan_amount is not null then round(case when d.plan_interval = 'year' then d.plan_amount / 12 else d.plan_amount end, 2)
    when d.plan_interval = 'year' then round(case when coalesce(d.seat_count, 1) <= 25 then 799 when d.seat_count <= 50 then 999 else 1499 end / 12.0, 2)
    else (case when coalesce(d.seat_count, 1) <= 25 then 79 when d.seat_count <= 50 then 99 else 149 end)::numeric
  end
$$;
