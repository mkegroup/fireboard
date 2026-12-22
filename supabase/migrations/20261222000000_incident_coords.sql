-- Dispatch pages couldn't make an incident: the API said incidents had no lat column.
-- Make sure the map columns are there, then have the API reload what it knows about the tables.
alter table public.incidents add column if not exists lat double precision check (lat is null or lat between -90 and 90);
alter table public.incidents add column if not exists lng double precision check (lng is null or lng between -180 and 180);
grant update (lat, lng) on public.incidents to authenticated;
notify pgrst, 'reload schema';
