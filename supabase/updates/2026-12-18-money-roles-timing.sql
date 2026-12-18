-- Upgrades a database made before 18 Dec 2026, 2:30 pm: night length, money owing, owner role and activity log.
-- New projects only need schema.sql.
begin;
alter table public.profiles add column is_owner boolean not null default false;
update public.profiles set is_owner = true where is_organiser;
-- What organisers and the person in charge of money did. Only the owner can read it, and nobody can edit it.
create table public.activity (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  player_id uuid references public.players (id) on delete set null,
  email text not null default '',
  what text not null
);

create function private.is_owner() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles where user_id = (select auth.uid()) and status = 'approved' and is_owner) $$;

alter table public.sessions add column duration int not null default 120 check (duration between 30 and 360);
grant insert (duration), update (duration) on public.sessions to authenticated;
drop function public.save_draw(uuid, jsonb, jsonb, int, int, int, text, boolean);
create function public.save_draw(p_session uuid, p_teams jsonb, p_matches jsonb, p_courts int, p_points int,
  p_minutes int, p_knockout text, p_replace boolean default false, p_duration int default null) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.sessions; n int := jsonb_array_length(p_teams);
begin
  if not private.is_organiser() then raise exception 'Only an organiser can draw teams.'; end if;
  select * into s from public.sessions where id = p_session for update;
  if not found then raise exception 'That night no longer exists.'; end if;
  if s.status = 'done' then raise exception 'This night is finished.'; end if;
  if n < 3 then raise exception 'At least 3 teams are needed.'; end if;
  if p_knockout = 'semis' and n < 4 then raise exception 'Semi finals need at least 4 teams.'; end if;
  if not p_replace and exists (select 1 from public.matches where session_id = p_session and sa is not null) then
    raise exception 'Scores have been entered. Redrawing would erase them.'; end if;
  if (select count(*) <> count(distinct x) or count(*) <> count(pl.id) from jsonb_array_elements(p_teams) t,
      jsonb_array_elements_text(t -> 'players') x left join public.players pl on pl.id = x::uuid) then
    raise exception 'A player is listed twice or no longer exists.'; end if;
  delete from public.matches where session_id = p_session;
  update public.sessions set teams = p_teams, courts = p_courts, points = p_points, minutes = p_minutes,
    duration = coalesce(p_duration, duration), knockout = p_knockout, placings = null, status = 'live' where id = p_session;
  insert into public.matches (session_id, stage, round, slot, team_a, team_b, wildcard)
    select p_session, 'rr', (g ->> 'round')::int, (g ->> 'slot')::int, (g ->> 'a')::int, (g ->> 'b')::int, (g ->> 'wildcard')::uuid
    from jsonb_array_elements(p_matches) g;
  if p_knockout = 'semis' then
    insert into public.matches (session_id, stage, slot) values (p_session, 'semi', 0), (p_session, 'semi', 1), (p_session, 'third', 0);
  end if;
  if p_knockout <> 'none' then insert into public.matches (session_id, stage) values (p_session, 'final'); end if;
  insert into public.attendance (session_id, player_id, status)
    select p_session, x::uuid, 'in' from jsonb_array_elements(p_teams) t, jsonb_array_elements_text(t -> 'players') x
    on conflict (session_id, player_id) do update set status = 'in', updated_at = now();
end $$;
revoke all on function public.save_draw(uuid, jsonb, jsonb, int, int, int, text, boolean, int) from public, anon, authenticated;
grant execute on function public.save_draw(uuid, jsonb, jsonb, int, int, int, text, boolean, int) to authenticated;

alter table public.players add column treasurer boolean not null default false;
create table public.money (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players (id) on delete restrict,
  kind text not null check (kind in ('charge', 'payment')),
  cents int not null check (cents between 1 and 200000),
  note text not null default '' check (char_length(note) <= 80),
  added_by uuid references public.players (id) on delete set null,
  created_at timestamptz not null default now(),
  removed_at timestamptz,              -- removed entries stay on record but do not count
  removed_by uuid references public.players (id) on delete set null
);
create index money_player on public.money (player_id);

-- Money: organisers, plus any player an organiser has put in charge of it.
create function private.can_money() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles pr left join public.players pl on pl.id = pr.player_id
  where pr.user_id = (select auth.uid()) and pr.status = 'approved' and pr.name_confirmed_at is not null
  and (pr.is_organiser or coalesce(pl.treasurer, false))) $$;

create function public.add_money(p_kind text, p_players uuid[], p_cents int, p_note text default '') returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.can_money() then raise exception 'Only the person looking after money can do that.'; end if;
  if coalesce(array_length(p_players, 1), 0) = 0 then raise exception 'Choose at least one player.'; end if;
  if p_cents is null or p_cents not between 1 and 200000 then raise exception 'Enter an amount from $0.01 to $2,000.'; end if;
  insert into public.money (player_id, kind, cents, note, added_by)
    select distinct x, p_kind, p_cents, left(btrim(coalesce(p_note, '')), 80), private.my_player() from unnest(p_players) x;
  perform private.log(format('%s %s for %s%s', case p_kind when 'charge' then 'Added money owing,' else 'Recorded a payment,' end,
    to_char(p_cents / 100.0, 'FM$999990.00'), (select string_agg(name, ', ' order by name) from public.players where id = any (p_players)),
    coalesce(': ' || nullif(btrim(coalesce(p_note, '')), ''), '')));
end $$;

create function public.remove_money(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.can_money() then raise exception 'Only the person looking after money can do that.'; end if;
  update public.money set removed_at = now(), removed_by = private.my_player() where id = p_id and removed_at is null;
  if found then
    perform private.log(format('Removed a %s, %s for %s%s', m.kind, to_char(m.cents / 100.0, 'FM$999990.00'), p.name, coalesce(': ' || nullif(m.note, ''), '')))
      from public.money m join public.players p on p.id = m.player_id where m.id = p_id;
  end if;
end $$;

create function public.set_treasurer(p_player uuid, p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'Only the owner can assign roles.'; end if;
  update public.players set treasurer = p_on where id = p_player;
end $$;

alter table public.money enable row level security;
create policy "own money, or looking after it" on public.money for select to authenticated
  using ((select private.can_money()) or player_id = (select private.my_player()));
revoke all on public.money from public, anon, authenticated;
grant select on public.money to authenticated;
revoke all on function private.can_money(), public.add_money(text, uuid[], int, text), public.remove_money(uuid), public.set_treasurer(uuid, boolean) from public, anon, authenticated;
grant execute on function private.can_money() to authenticated;
grant execute on function public.add_money(text, uuid[], int, text), public.remove_money(uuid), public.set_treasurer(uuid, boolean) to authenticated;
alter publication supabase_realtime add table public.money;
-- ---------- activity log ----------
create function private.log(p_what text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then return; end if;   -- set-up work in the SQL Editor
  insert into public.activity (player_id, email, what)
    select player_id, email, p_what from public.profiles where user_id = auth.uid();
end $$;

create function private.log_players() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then perform private.log(format('Added player %s, rating %s', new.name, new.level)); return new; end if;
  if new.name <> old.name then perform private.log(format('Renamed %s to %s', old.name, new.name)); end if;
  if new.level <> old.level then perform private.log(format('Changed %s''s rating from %s to %s', new.name, old.level, new.level)); end if;
  if new.active <> old.active then perform private.log(format('Marked %s as %s', new.name, case when new.active then 'playing' else 'not playing' end)); end if;
  if new.treasurer <> old.treasurer then perform private.log(format(case when new.treasurer then 'Put %s in charge of money' else 'Took %s off money' end, new.name)); end if;
  return new;
end $$;
create trigger log_players after insert or update on public.players for each row execute function private.log_players();

create function private.log_profiles() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_name text := (select name from public.players where id = coalesce(new.player_id, old.player_id));
begin
  if new.status <> old.status then
    perform private.log(case new.status when 'approved' then format('Approved %s as %s', new.email, v_name)
      when 'blocked' then format('Removed or declined %s%s', new.email, coalesce(' (' || v_name || ')', ''))
      else format('Said they are not %s, and asked to be %s', v_name, new.requested_name) end);
  elsif new.player_id is distinct from old.player_id then perform private.log(format('Linked %s to %s', new.email, v_name)); end if;
  if new.is_organiser <> old.is_organiser then
    perform private.log(format(case when new.is_organiser then 'Made %s an organiser' else 'Removed %s as organiser' end, coalesce(v_name, new.email))); end if;
  return new;
end $$;
create trigger log_profiles after update on public.profiles for each row execute function private.log_profiles();

create function private.log_sessions() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then perform private.log(format('Added %s', new.name)); return new; end if;
  if tg_op = 'DELETE' then perform private.log(format('Deleted %s', old.name)); return old; end if;
  if new.status = 'live' and new.teams <> old.teams then perform private.log(format(case when old.status = 'live' then 'Redrew teams for %s' else 'Published teams for %s' end, new.name));
  elsif new.status <> old.status then perform private.log(format(case when new.status = 'done' then 'Finished %s' when new.status = 'live' then 'Reopened %s' else 'Cancelled the draw for %s' end, new.name));
  elsif (new.name, new.starts_at, new.venue, new.duration) is distinct from (old.name, old.starts_at, old.venue, old.duration) then perform private.log(format('Edited %s', new.name)); end if;
  return new;
end $$;
create trigger log_sessions after insert or update or delete on public.sessions for each row execute function private.log_sessions();

-- First entry of a score shows on the match itself. Later changes and erased scores are logged.
create function private.log_matches() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_night text := (select name from public.sessions where id = old.session_id);
  v_match text := case old.stage when 'rr' then format('round %s court %s', old.round, old.slot + 1) when 'semi' then 'semi ' || (old.slot + 1) when 'third' then '3rd place' else 'final' end;
begin
  if old.sa is null or v_night is null then return null; end if;
  if tg_op = 'DELETE' then perform private.log(format('Erased a score: %s, %s, %s-%s', v_night, v_match, old.sa, old.sb));
  elsif (new.sa, new.sb) is distinct from (old.sa, old.sb) then
    perform private.log(format('Changed a score: %s, %s, from %s-%s to %s', v_night, v_match, old.sa, old.sb, coalesce(new.sa || '-' || new.sb, 'blank'))); end if;
  return null;
end $$;
create trigger log_matches after update or delete on public.matches for each row execute function private.log_matches();

create or replace function public.review_member(p_user uuid, p_approve boolean, p_player uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare pr public.profiles; v_player uuid := p_player;
begin
  if not private.is_organiser() then raise exception 'Only an organiser can approve members.'; end if;
  if p_user = (select auth.uid()) then raise exception 'You cannot change your own access.'; end if;
  select * into pr from public.profiles where user_id = p_user for update;
  if not found then raise exception 'That account no longer exists.'; end if;
  if (pr.is_organiser or pr.is_owner) and not private.is_owner() then raise exception 'Only the owner can change an organiser.'; end if;
  if not p_approve then
    update public.profiles set status = 'blocked', player_id = null, name_confirmed_at = null, is_organiser = false where user_id = p_user; return;
  end if;
  if v_player is null then
    if pr.requested_name = '' then raise exception 'Choose a player to link.'; end if;
    insert into public.players (name) values (pr.requested_name) returning id into v_player;
  elsif exists (select 1 from public.profiles where player_id = v_player and user_id <> p_user) then
    raise exception 'Another login is already linked to that player.';
  end if;
  update public.profiles set status = 'approved', player_id = v_player,
    name_confirmed_at = case when player_id = v_player then name_confirmed_at end where user_id = p_user;
exception when unique_violation then
  raise exception 'A player with that name already exists. Link it instead of creating a new one.';
end $$;

create or replace function public.set_organiser(p_user uuid, p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'Only the owner can assign roles.'; end if;
  if p_user = (select auth.uid()) then raise exception 'You are the owner, so you are always an organiser.'; end if;
  update public.profiles set is_organiser = p_on where user_id = p_user and status = 'approved';
end $$;

create or replace function private.make_organiser(p_email text, p_player_name text) returns text
language plpgsql set search_path = '' as $$
declare v_player uuid; v_user uuid;
begin
  select user_id into v_user from public.profiles where lower(email) = lower(btrim(p_email));
  if v_user is null then raise exception 'No account for %. Sign up in the app first.', p_email; end if;
  select id into v_player from public.players where lower(name) = lower(btrim(p_player_name));
  if v_player is null then insert into public.players (name) values (btrim(p_player_name)) returning id into v_player; end if;
  update public.profiles set status = 'approved', is_organiser = true, is_owner = true, player_id = v_player, name_confirmed_at = now() where user_id = v_user;
  return p_email || ' is now the owner and an organiser, playing as ' || p_player_name;
end $$;

alter table public.activity enable row level security;
create policy "owner reads" on public.activity for select to authenticated using ((select private.is_owner()));
revoke all on public.activity from public, anon, authenticated;
grant select on public.activity to authenticated;
revoke all on all functions in schema private from public, anon, authenticated;
grant execute on function private.is_member(), private.is_organiser(), private.my_player(), private.can_money(), private.is_owner() to authenticated;
commit;
