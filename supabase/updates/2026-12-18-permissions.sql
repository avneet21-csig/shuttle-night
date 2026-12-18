-- Three permissions per player in place of the organiser role. For databases made before 18 Dec 2026, 3 pm.
-- New projects only need schema.sql.
begin;
alter table public.players rename column treasurer to can_money;
alter table public.players add column can_nights boolean not null default false, add column can_draws boolean not null default false;
drop policy "organisers add" on public.players;
drop policy "organisers edit" on public.players;
drop policy "organisers add" on public.sessions;
drop policy "organisers edit" on public.sessions;
drop policy "organisers remove open nights" on public.sessions;
drop policy "own profile, organisers all" on public.profiles;
drop policy "own money, or looking after it" on public.money;
drop function public.set_organiser(uuid, boolean);
drop function public.set_treasurer(uuid, boolean);
drop function private.make_organiser(text, text);
drop function private.is_organiser();
drop function private.can_money();
-- anyone who was an organiser keeps the same abilities
update public.players p set can_nights = true, can_draws = true, can_money = true
  from public.profiles pr where pr.player_id = p.id and pr.is_organiser and not pr.is_owner;

-- The owner, or an approved person who has confirmed their name and whose player has the permission.
create function private.can(p_perm text) returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles pr left join public.players pl on pl.id = pr.player_id
  where pr.user_id = (select auth.uid()) and pr.status = 'approved' and (pr.is_owner or (pr.name_confirmed_at is not null
    and case p_perm when 'nights' then pl.can_nights when 'draws' then pl.can_draws when 'money' then pl.can_money end))) $$;

create or replace function private.log_players() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then perform private.log(format('Added player %s, rating %s', new.name, new.level)); return new; end if;
  if new.name <> old.name then perform private.log(format('Renamed %s to %s', old.name, new.name)); end if;
  if new.level <> old.level then perform private.log(format('Changed %s''s rating from %s to %s', new.name, old.level, new.level)); end if;
  if new.active <> old.active then perform private.log(format('Marked %s as %s', new.name, case when new.active then 'playing' else 'not playing' end)); end if;
  if new.can_nights <> old.can_nights then perform private.log(format('Turned %s "Can organise nights" for %s', case when new.can_nights then 'on' else 'off' end, new.name)); end if;
  if new.can_draws <> old.can_draws then perform private.log(format('Turned %s "Can organise draws" for %s', case when new.can_draws then 'on' else 'off' end, new.name)); end if;
  if new.can_money <> old.can_money then perform private.log(format('Turned %s "Can add amount owing" for %s', case when new.can_money then 'on' else 'off' end, new.name)); end if;
  return new;
end $$;

create or replace function private.log_profiles() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_name text := (select name from public.players where id = coalesce(new.player_id, old.player_id));
begin
  if new.status <> old.status then
    perform private.log(case new.status when 'approved' then format('Approved %s as %s', new.email, v_name)
      when 'blocked' then format('Removed or declined %s%s', new.email, coalesce(' (' || v_name || ')', ''))
      else format('Said they are not %s, and asked to be %s', v_name, new.requested_name) end);
  elsif new.player_id is distinct from old.player_id then perform private.log(format('Linked %s to %s', new.email, v_name)); end if;
  return new;
end $$;

create or replace function public.set_attendance(p_session uuid, p_status text, p_player uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := private.my_player(); v_who uuid := coalesce(p_player, private.my_player());
begin
  perform private.need_confirmed_name();
  if v_who is null then raise exception 'Your login is not linked to a player yet. Ask the owner.'; end if;
  if v_who is distinct from v_me and not private.can('nights') then raise exception 'You can only change your own attendance.'; end if;
  if not exists (select 1 from public.sessions where id = p_session and status = 'open') then
    raise exception 'Teams are already drawn. Message whoever runs the draw.'; end if;
  if p_status is null then
    delete from public.attendance where session_id = p_session and player_id = v_who;
  else
    insert into public.attendance (session_id, player_id, status) values (p_session, v_who, p_status)
    on conflict (session_id, player_id) do update set status = excluded.status, updated_at = now();
  end if;
end $$;

create or replace function public.set_score(p_match uuid, p_a int, p_b int) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.matches; s public.sessions;
begin
  perform private.need_confirmed_name();
  select * into m from public.matches where id = p_match;
  if not found then raise exception 'That match no longer exists. The teams may have been redrawn.'; end if;
  select * into s from public.sessions where id = m.session_id for update;  -- one score at a time per night
  select * into m from public.matches where id = p_match;
  if not found then raise exception 'That match no longer exists. The teams may have been redrawn.'; end if;
  if s.status <> 'live' then raise exception 'This night is not live, so scores are locked.'; end if;
  if m.team_a is null or m.team_b is null then raise exception 'The teams for this match are not decided yet.'; end if;
  if (p_a is null) <> (p_b is null) then raise exception 'Enter both scores.'; end if;
  if p_a = p_b then raise exception 'A game cannot end level.'; end if;
  if p_a not between 0 and 99 or p_b not between 0 and 99 then raise exception 'Scores must be between 0 and 99.'; end if;
  if not private.can('draws') and (
    (m.stage = 'rr' and exists (select 1 from public.matches where session_id = s.id and stage <> 'rr' and sa is not null)) or
    (m.stage = 'semi' and exists (select 1 from public.matches where session_id = s.id and stage in ('final', 'third') and sa is not null))
  ) then raise exception 'The next stage has started. Only someone who can organise draws can change this score.'; end if;
  update public.matches set sa = p_a, sb = p_b,
    scored_by = case when p_a is null then null else private.my_player() end,
    scored_at = case when p_a is null then null else now() end where id = p_match;
  perform private.advance(s.id);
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

create or replace function public.set_night_status(p_session uuid, p_status text) returns void
language plpgsql security definer set search_path = '' as $$
declare s public.sessions;
begin
  if not private.can(case when p_status = 'open' then 'draws' else 'nights' end) then raise exception 'You do not have permission to do that.'; end if;
  select * into s from public.sessions where id = p_session for update;
  if not found then raise exception 'That night no longer exists.'; end if;
  if p_status = 'done' and s.status = 'live' then
    update public.sessions set status = 'done', placings = private.placings(p_session) where id = p_session;
  elsif p_status = 'live' and s.status = 'done' then
    update public.sessions set status = 'live', placings = null where id = p_session;
  elsif p_status = 'open' and s.status = 'live' then   -- cancel the draw
    if exists (select 1 from public.matches where session_id = p_session and sa is not null) then
      raise exception 'Scores have been entered, so the draw cannot be cancelled.'; end if;
    delete from public.matches where session_id = p_session;
    update public.sessions set status = 'open', teams = '[]' where id = p_session;
  else raise exception 'That change is not possible from here.'; end if;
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
  update public.profiles set status = 'approved', player_id = v_player,
    name_confirmed_at = case when player_id = v_player then name_confirmed_at end where user_id = p_user;
exception when unique_violation then
  raise exception 'A player with that name already exists. Link it instead of creating a new one.';
end $$;

create or replace function public.confirm_name(p_is_me boolean, p_name text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare pr public.profiles; v_name text := left(btrim(coalesce(p_name, '')), 40);
begin
  select * into pr from public.profiles where user_id = (select auth.uid()) and status = 'approved' for update;
  if not found then raise exception 'Your account is waiting for approval.'; end if;
  if pr.player_id is null then raise exception 'Your login is not linked to a player yet. Ask the owner.'; end if;
  if p_is_me then
    update public.profiles set name_confirmed_at = now() where user_id = pr.user_id;
  else
    if pr.name_confirmed_at is not null then raise exception 'Your name is already confirmed. Ask the owner to change it.'; end if;
    if pr.is_owner then raise exception 'The owner''s player is set in Supabase.'; end if;
    if v_name = '' then raise exception 'Enter your name.'; end if;
    update public.profiles set status = 'pending', player_id = null, requested_name = v_name where user_id = pr.user_id;
  end if;
end $$;

create or replace function public.add_money(p_kind text, p_players uuid[], p_cents int, p_note text default '') returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.can('money') then raise exception 'You need the "Can add amount owing" permission.'; end if;
  if coalesce(array_length(p_players, 1), 0) = 0 then raise exception 'Choose at least one player.'; end if;
  if p_cents is null or p_cents not between 1 and 200000 then raise exception 'Enter an amount from $0.01 to $2,000.'; end if;
  insert into public.money (player_id, kind, cents, note, added_by)
    select distinct x, p_kind, p_cents, left(btrim(coalesce(p_note, '')), 80), private.my_player() from unnest(p_players) x;
  perform private.log(format('%s %s for %s%s', case p_kind when 'charge' then 'Added money owing,' else 'Recorded a payment,' end,
    to_char(p_cents / 100.0, 'FM$999990.00'), (select string_agg(name, ', ' order by name) from public.players where id = any (p_players)),
    coalesce(': ' || nullif(btrim(coalesce(p_note, '')), ''), '')));
end $$;

create or replace function public.remove_money(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.can('money') then raise exception 'You need the "Can add amount owing" permission.'; end if;
  update public.money set removed_at = now(), removed_by = private.my_player() where id = p_id and removed_at is null;
  if found then
    perform private.log(format('Removed a %s, %s for %s%s', m.kind, to_char(m.cents / 100.0, 'FM$999990.00'), p.name, coalesce(': ' || nullif(m.note, ''), '')))
      from public.money m join public.players p on p.id = m.player_id where m.id = p_id;
  end if;
end $$;

create function public.set_permissions(p_player uuid, p_nights boolean, p_draws boolean, p_money boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'Only the owner can set permissions.'; end if;
  update public.players set can_nights = p_nights, can_draws = p_draws, can_money = p_money where id = p_player;
end $$;

create function private.make_owner(p_email text, p_player_name text) returns text
language plpgsql set search_path = '' as $$
declare v_player uuid; v_user uuid;
begin
  select user_id into v_user from public.profiles where lower(email) = lower(btrim(p_email));
  if v_user is null then raise exception 'No account for %. Sign up in the app first.', p_email; end if;
  select id into v_player from public.players where lower(name) = lower(btrim(p_player_name));
  if v_player is null then insert into public.players (name) values (btrim(p_player_name)) returning id into v_player; end if;
  update public.profiles set status = 'approved', is_owner = true, player_id = v_player, name_confirmed_at = now() where user_id = v_user;
  return p_email || ' is now the owner, playing as ' || p_player_name;
end $$;

alter table public.profiles drop column is_organiser;

create policy "draws add" on public.players for insert to authenticated with check ((select private.can('draws')));
create policy "draws edit" on public.players for update to authenticated using ((select private.can('draws'))) with check ((select private.can('draws')));
create policy "nights add" on public.sessions for insert to authenticated with check ((select private.can('nights')) and status = 'open');
create policy "nights edit" on public.sessions for update to authenticated using ((select private.can('nights'))) with check ((select private.can('nights')));
create policy "nights remove while open" on public.sessions for delete to authenticated using ((select private.can('nights')) and status = 'open');
create policy "own profile, owner all" on public.profiles for select to authenticated
  using (user_id = (select auth.uid()) or (select private.is_owner()));
create policy "own money, or can add it" on public.money for select to authenticated
  using ((select private.can('money')) or player_id = (select private.my_player()));
revoke all on function private.can(text), private.make_owner(text, text), public.set_permissions(uuid, boolean, boolean, boolean) from public, anon, authenticated;
grant execute on function private.can(text), public.set_permissions(uuid, boolean, boolean, boolean) to authenticated;
commit;
