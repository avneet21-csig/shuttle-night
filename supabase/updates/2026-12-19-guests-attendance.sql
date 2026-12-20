-- External players, organisers marking anyone in, and choosing wildcards. For databases made before 19 Dec 2026, 5 pm.
-- New projects only need schema.sql. Adds columns and functions; changes no existing data.
begin;
alter table public.players add column is_guest boolean not null default false;
alter table public.sessions add column wild_partner uuid references public.players (id) on delete set null;
alter table public.attendance add column set_by uuid references public.players (id) on delete set null;
grant insert (is_guest), update (is_guest) on public.players to authenticated;

create function private.in_match(p_teams jsonb, p_a int, p_b int, p_player uuid) returns boolean
language sql immutable set search_path = '' as
$$ select (p_teams -> p_a -> 'players') ? p_player::text or (p_teams -> p_b -> 'players') ? p_player::text $$;

create or replace function private.fill_slot(p_session uuid, p_stage text, p_slot int, p_a int, p_b int, p_busy int[])
returns void language plpgsql set search_path = '' as $$
declare v_teams jsonb; v_wc uuid; v_partner uuid; m public.matches;
begin
  if p_a is null or p_b is null then p_a := null; p_b := null; end if;
  select * into m from public.matches where session_id = p_session and stage = p_stage and slot = p_slot;
  if not found or (m.team_a is not distinct from p_a and m.team_b is not distinct from p_b) then return; end if;
  select teams, wild_partner into v_teams, v_partner from public.sessions where id = p_session;
  if p_a is not null and (private.is_solo(v_teams, p_a) or private.is_solo(v_teams, p_b)) then
    -- wildcard partner: the one chosen for the night, unless they are already in this match
    if v_partner is not null and not private.in_match(v_teams, p_a, p_b, v_partner) then v_wc := v_partner; end if;
    -- otherwise someone outside this match, knocked-out teams first
    if v_wc is null then select (pl #>> '{}')::uuid into v_wc
    from jsonb_array_elements(v_teams) with ordinality t(team, i),
      jsonb_array_elements(t.team -> 'players') pl
    where (i - 1) not in (p_a, p_b)
    order by ((i - 1)::int = any (p_busy)), random() limit 1; end if;
  end if;
  update public.matches set team_a = p_a, team_b = p_b, wildcard = v_wc,
    sa = null, sb = null, scored_by = null, scored_at = null where id = m.id;
end $$;

create or replace function private.log_players() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then perform private.log(format('Added %s %s, rating %s', case when new.is_guest then 'external player' else 'player' end, new.name, new.level)); return new; end if;
  if new.name <> old.name then perform private.log(format('Renamed %s to %s', old.name, new.name)); end if;
  if new.is_guest <> old.is_guest then perform private.log(format('Made %s %s', new.name, case when new.is_guest then 'an external player' else 'a regular player' end)); end if;
  if new.level <> old.level then perform private.log(format('Changed %s''s rating from %s to %s', new.name, old.level, new.level)); end if;
  if new.active <> old.active then perform private.log(format('Marked %s as %s', new.name, case when new.active then 'playing' else 'not playing' end)); end if;
  if new.can_nights <> old.can_nights then perform private.log(format('Turned %s "Can organise nights" for %s', case when new.can_nights then 'on' else 'off' end, new.name)); end if;
  if new.can_draws <> old.can_draws then perform private.log(format('Turned %s "Can organise draws" for %s', case when new.can_draws then 'on' else 'off' end, new.name)); end if;
  if new.can_money <> old.can_money then perform private.log(format('Turned %s "Can add amount owing" for %s', case when new.can_money then 'on' else 'off' end, new.name)); end if;
  return new;
end $$;

create or replace function public.set_attendance(p_session uuid, p_status text, p_player uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := private.my_player(); v_who uuid := coalesce(p_player, private.my_player()); s public.sessions;
  v_org boolean := private.can('nights'); v_old text;
begin
  perform private.need_confirmed_name();
  if v_who is null then raise exception 'Your login is not linked to a player yet. Ask the owner.'; end if;
  if v_who is distinct from v_me and not v_org then raise exception 'You can only change your own attendance.'; end if;
  select * into s from public.sessions where id = p_session;
  if not found then raise exception 'That night no longer exists.'; end if;
  -- whoever organises nights can also correct the record once teams are drawn or the night is over
  if s.status <> 'open' and not v_org then raise exception 'Teams are already drawn. Message whoever runs the draw.'; end if;
  if p_status is distinct from 'in' and exists (select 1 from jsonb_array_elements(s.teams) t where (t -> 'players') ? v_who::text) then
    raise exception 'They are in a team for this night, so they count as in.'; end if;
  select status into v_old from public.attendance where session_id = p_session and player_id = v_who;
  if v_old is not distinct from p_status then return; end if;
  if p_status is null then
    delete from public.attendance where session_id = p_session and player_id = v_who;
  else
    insert into public.attendance (session_id, player_id, status, set_by) values (p_session, v_who, p_status, nullif(v_me, v_who))
    on conflict (session_id, player_id) do update set status = excluded.status, set_by = excluded.set_by, updated_at = now();
  end if;
  if v_who is distinct from v_me then
    perform private.log(format('Marked %s %s for %s', (select name from public.players where id = v_who), coalesce(p_status, 'as not replied'), s.name));
  end if;
end $$;

create or replace function public.save_draw(p_session uuid, p_teams jsonb, p_matches jsonb, p_courts int, p_points int,
  p_minutes int, p_knockout text, p_replace boolean default false, p_duration int default null) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.sessions; n int := jsonb_array_length(p_teams);
begin
  if not private.can('draws') then raise exception 'You need the "Can organise draws" permission.'; end if;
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
    duration = coalesce(p_duration, duration), wild_partner = null, knockout = p_knockout, placings = null, status = 'live' where id = p_session;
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

create or replace function public.review_member(p_user uuid, p_approve boolean, p_player uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare pr public.profiles; v_player uuid := p_player;
begin
  if not private.is_owner() then raise exception 'Only the owner can approve people.'; end if;
  if p_user = (select auth.uid()) then raise exception 'You cannot change your own access.'; end if;
  select * into pr from public.profiles where user_id = p_user for update;
  if not found then raise exception 'That account no longer exists.'; end if;
  if not p_approve then
    update public.profiles set status = 'blocked', player_id = null, name_confirmed_at = null where user_id = p_user; return;
  end if;
  if v_player is null then
    if pr.requested_name = '' then raise exception 'Choose a player to link.'; end if;
    insert into public.players (name) values (pr.requested_name) returning id into v_player;
  elsif exists (select 1 from public.profiles where player_id = v_player and user_id <> p_user) then
    raise exception 'Another login is already linked to that player.';
  end if;
  update public.players set is_guest = false, active = true where id = v_player and is_guest;   -- an external player who joined
  update public.profiles set status = 'approved', player_id = v_player,
    name_confirmed_at = case when player_id = v_player then name_confirmed_at end where user_id = p_user;
exception when unique_violation then
  raise exception 'A player with that name already exists. Link it instead of creating a new one.';
end $$;

create function public.add_guest(p_session uuid, p_name text, p_level int) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_name text := btrim(coalesce(p_name, '')); p public.players;
begin
  if not (private.can('nights') or private.can('draws')) then raise exception 'You do not have permission to do that.'; end if;
  if not exists (select 1 from public.sessions where id = p_session) then raise exception 'That night no longer exists.'; end if;
  if char_length(v_name) not between 1 and 40 then raise exception 'Enter a name of up to 40 characters.'; end if;
  if p_level is null or p_level not between 1 and 5 then raise exception 'Choose a rating from 1 to 5.'; end if;
  select * into p from public.players where lower(name) = lower(v_name);
  if not found then
    insert into public.players (name, level, active, is_guest) values (v_name, p_level, false, true) returning * into p;
  elsif not p.is_guest then raise exception '% is already a regular player. Mark them in instead.', p.name;
  elsif p.level <> p_level then update public.players set level = p_level where id = p.id; end if;
  insert into public.attendance (session_id, player_id, status, set_by) values (p_session, p.id, 'in', private.my_player())
    on conflict (session_id, player_id) do update set status = 'in', set_by = excluded.set_by, updated_at = now();
  return p.id;
end $$;

create function public.set_wildcard(p_match uuid, p_player uuid, p_rest boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.matches; s public.sessions; v_name text;
begin
  if not private.can('draws') then raise exception 'You need the "Can organise draws" permission.'; end if;
  select * into m from public.matches where id = p_match;
  if not found then raise exception 'That match no longer exists. The teams may have been redrawn.'; end if;
  select * into s from public.sessions where id = m.session_id for update;
  if s.status <> 'live' then raise exception 'This night is not live.'; end if;
  select name into v_name from public.players where id = p_player;
  if v_name is null then raise exception 'Choose a player.'; end if;
  if m.team_a is null or not (private.is_solo(s.teams, m.team_a) or private.is_solo(s.teams, m.team_b)) then
    raise exception 'Both teams in this match already have two players.'; end if;
  if private.in_match(s.teams, m.team_a, m.team_b, p_player) then raise exception '% is already playing in this match.', v_name; end if;
  if m.stage = 'rr' and exists (select 1 from public.matches o where o.session_id = s.id and o.stage = 'rr' and o.round = m.round
      and o.id <> m.id and private.in_match(s.teams, o.team_a, o.team_b, p_player)) then
    raise exception '% is on the other court in this round.', v_name; end if;
  update public.matches set wildcard = p_player where id = m.id;
  if p_rest then
    update public.sessions set wild_partner = p_player where id = s.id;
    update public.matches x set wildcard = p_player
    where x.session_id = s.id and x.sa is null and x.team_a is not null
      and (private.is_solo(s.teams, x.team_a) or private.is_solo(s.teams, x.team_b))
      and not private.in_match(s.teams, x.team_a, x.team_b, p_player)
      and not (x.stage = 'rr' and exists (select 1 from public.matches o where o.session_id = s.id and o.stage = 'rr' and o.round = x.round
        and o.id <> x.id and private.in_match(s.teams, o.team_a, o.team_b, p_player)));
  end if;
  insert into public.attendance (session_id, player_id, status, set_by) values (s.id, p_player, 'in', private.my_player())
    on conflict (session_id, player_id) do update set status = 'in', updated_at = now() where public.attendance.status <> 'in';
  perform private.log(format('Made %s the wildcard for %s, %s', v_name, s.name, case when p_rest then 'every game left' else 'one game' end));
end $$;

-- Two entries for one person: move everything from p_drop to p_keep, then remove p_drop. Run by hand.
create function private.merge_players(p_keep text, p_drop text) returns text
language plpgsql set search_path = '' as $$
declare k public.players; d public.players; n int;
begin
  select * into k from public.players where lower(name) = lower(btrim(p_keep));
  if not found then raise exception 'No player called %', p_keep; end if;
  select * into d from public.players where lower(name) = lower(btrim(p_drop));
  if not found then raise exception 'No player called %', p_drop; end if;
  if k.id = d.id then raise exception 'Those are the same entry.'; end if;
  if exists (select 1 from public.sessions where teams::text like '%' || k.id || '%' and teams::text like '%' || d.id || '%') then
    raise exception '% and % both played on the same night, so they cannot be one person.', k.name, d.name; end if;
  if (select count(*) from public.profiles where player_id in (k.id, d.id)) > 1 then
    raise exception 'Both names have a login. Remove one login first.'; end if;
  update public.sessions set teams = replace(teams::text, d.id::text, k.id::text)::jsonb where teams::text like '%' || d.id || '%';
  get diagnostics n = row_count;
  update public.sessions set wild_partner = k.id where wild_partner = d.id;
  update public.matches set wildcard = k.id where wildcard = d.id;
  update public.matches set scored_by = k.id where scored_by = d.id;
  insert into public.attendance (session_id, player_id, status, set_by, updated_at)
    select session_id, k.id, status, set_by, updated_at from public.attendance where player_id = d.id
    on conflict (session_id, player_id) do update set status = 'in' where excluded.status = 'in';
  update public.attendance set set_by = k.id where set_by = d.id;
  update public.money set player_id = k.id where player_id = d.id;
  update public.money set added_by = k.id where added_by = d.id;
  update public.money set removed_by = k.id where removed_by = d.id;
  update public.activity set player_id = k.id where player_id = d.id;
  update public.profiles set player_id = k.id where player_id = d.id;
  update public.players set can_nights = k.can_nights or d.can_nights, can_draws = k.can_draws or d.can_draws, can_money = k.can_money or d.can_money,
    active = k.active or d.active, is_guest = k.is_guest and d.is_guest where id = k.id;
  delete from public.players where id = d.id;
  return format('%s is now part of %s. %s night(s) moved.', d.name, k.name, n);
end $$;

revoke all on function private.merge_players(text, text), private.in_match(jsonb, int, int, uuid), public.add_guest(uuid, text, int), public.set_wildcard(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.add_guest(uuid, text, int), public.set_wildcard(uuid, uuid, boolean) to authenticated;
commit;
