-- Shuttle Night database. Run once in Supabase > SQL Editor on a new project.
-- Access model: a new account can read nothing until the owner approves it.
-- Members read everything except other people's emails, set their own attendance and enter scores.
-- The owner can do everything, and alone approves people, sets permissions and reads the activity log.
-- Permissions, off unless the owner turns them on for a player:
--   can_nights  add, edit, delete, finish and reopen nights, mark anyone in or out
--   can_draws   draw teams, choose wildcards, add players, edit ratings, correct locked scores
-- Either of those two can add an external player to a night.
--   can_money   add money owing, record payments, see every balance (everyone else sees only their own)

create schema if not exists private;

-- ---------- tables ----------
create table public.players (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 40),
  level int not null default 3 check (level between 1 and 5),
  active boolean not null default true,
  is_guest boolean not null default false,    -- external player: not asked to reply, listed separately
  can_nights boolean not null default false,
  can_draws boolean not null default false,
  can_money boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index players_name_key on public.players (lower(name));

create table public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  requested_name text not null default '',
  status text not null default 'pending' check (status in ('pending', 'approved', 'blocked')),
  is_owner boolean not null default false,
  player_id uuid unique references public.players (id) on delete set null,
  name_confirmed_at timestamptz,       -- set when the person confirms the linked player is them
  created_at timestamptz not null default now()
);

create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  starts_at timestamptz not null,
  venue text not null default '' check (char_length(venue) <= 120),
  status text not null default 'open' check (status in ('open', 'live', 'done')),
  courts int not null default 2 check (courts between 1 and 4),
  points int not null default 15 check (points between 5 and 30),
  minutes int not null default 10 check (minutes between 3 and 30),       -- per round, changeover included
  duration int not null default 120 check (duration between 30 and 360),  -- court booking in minutes
  knockout text not null default 'semis' check (knockout in ('semis', 'final', 'none')),
  teams jsonb not null default '[]',   -- [{"name","color","players":[player ids]}]
  placings jsonb,                      -- team indexes, 1st to last, set when the night is finished
  wild_partner uuid references public.players (id) on delete set null,  -- chosen wildcard for the rest of the night
  note text not null default '',
  created_at timestamptz not null default now()
);

create table public.attendance (
  session_id uuid not null references public.sessions (id) on delete cascade,
  player_id uuid not null references public.players (id) on delete cascade,
  status text not null check (status in ('in', 'out')),
  set_by uuid references public.players (id) on delete set null,  -- who marked it, when not the player
  updated_at timestamptz not null default now(),
  primary key (session_id, player_id)
);

create table public.matches (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions (id) on delete cascade,
  stage text not null check (stage in ('rr', 'semi', 'final', 'third')),
  round int not null default 0,
  slot int not null default 0,
  team_a int,
  team_b int,
  wildcard uuid references public.players (id) on delete set null,
  sa int check (sa between 0 and 99),
  sb int check (sb between 0 and 99),
  scored_by uuid references public.players (id) on delete set null,
  scored_at timestamptz,
  unique (session_id, stage, round, slot),
  check ((sa is null) = (sb is null)),
  check (sa is null or sa <> sb)
);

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

-- What the owner and people with permissions did. Only the owner can read it, and nobody can edit it.
create table public.activity (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  player_id uuid references public.players (id) on delete set null,
  email text not null default '',
  what text not null
);

-- ---------- who is asking ----------
create function private.is_member() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles where user_id = (select auth.uid()) and status = 'approved') $$;

create function private.is_owner() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles where user_id = (select auth.uid()) and status = 'approved' and is_owner) $$;

create function private.my_player() returns uuid
language sql stable security definer set search_path = '' as
$$ select player_id from public.profiles where user_id = (select auth.uid()) and status = 'approved' $$;

-- The owner, or an approved person who has confirmed their name and whose player has the permission.
create function private.can(p_perm text) returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles pr left join public.players pl on pl.id = pr.player_id
  where pr.user_id = (select auth.uid()) and pr.status = 'approved' and (pr.is_owner or (pr.name_confirmed_at is not null
    and case p_perm when 'nights' then pl.can_nights when 'draws' then pl.can_draws when 'money' then pl.can_money end))) $$;

create function private.need_confirmed_name() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_member() then raise exception 'Your account is waiting for approval.'; end if;
  if not exists (select 1 from public.profiles where user_id = (select auth.uid()) and name_confirmed_at is not null) then
    raise exception 'Confirm your name first.'; end if;
end $$;

-- Every new login gets a pending profile.
create function private.new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, email, requested_name)
  values (new.id, coalesce(new.email, ''), left(btrim(coalesce(new.raw_user_meta_data ->> 'name', '')), 40));
  return new;
end $$;
create trigger shuttle_new_user after insert on auth.users
for each row execute function private.new_user();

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

-- ---------- table and knockout logic ----------
-- Order: wins, points difference, points scored, then wins against teams level on all three.
create function private.standings(p_session uuid)
returns table (rnk int, team int, p int, w int, l int, pf int, pa int)
language sql stable set search_path = '' as $$
  with t as (
    select (i - 1)::int as team from public.sessions s,
      generate_series(1, jsonb_array_length(s.teams)) i where s.id = p_session
  ), g as (
    select team_a a, team_b b, sa, sb from public.matches
    where session_id = p_session and stage = 'rr' and sa is not null
  ), sides as (
    select a as team, b as opp, sa as f, sb as ag from g
    union all select b, a, sb, sa from g
  ), agg as (
    select t.team, count(s.f)::int p, (count(*) filter (where s.f > s.ag))::int w,
      (count(*) filter (where s.f < s.ag))::int l,
      coalesce(sum(s.f), 0)::int pf, coalesce(sum(s.ag), 0)::int pa
    from t left join sides s on s.team = t.team group by t.team
  ), hh as (
    select x.team, count(s.f) filter (where s.f > s.ag) as won
    from agg x left join agg y on y.team <> x.team and y.w = x.w and y.pf - y.pa = x.pf - x.pa and y.pf = x.pf
    left join sides s on s.team = x.team and s.opp = y.team group by x.team
  )
  select (row_number() over (order by a.w desc, a.pf - a.pa desc, a.pf desc, hh.won desc, a.team))::int,
    a.team, a.p, a.w, a.l, a.pf, a.pa
  from agg a join hh using (team)
$$;

create function private.is_solo(p_teams jsonb, p_team int) returns boolean
language sql immutable set search_path = '' as
$$ select jsonb_array_length(p_teams -> p_team -> 'players') = 1 $$;

create function private.in_match(p_teams jsonb, p_a int, p_b int, p_player uuid) returns boolean
language sql immutable set search_path = '' as
$$ select (p_teams -> p_a -> 'players') ? p_player::text or (p_teams -> p_b -> 'players') ? p_player::text $$;

-- Put two teams into a knockout slot. Nothing changes if they are already there.
create function private.fill_slot(p_session uuid, p_stage text, p_slot int, p_a int, p_b int, p_busy int[])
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

create function private.advance(p_session uuid) returns void
language plpgsql set search_path = '' as $$
declare v_ko text; r int[]; w int[]; l int[]; v_done boolean;
begin
  select knockout into v_ko from public.sessions where id = p_session;
  if v_ko = 'none' then return; end if;
  select not exists (select 1 from public.matches where session_id = p_session and stage = 'rr' and sa is null) into v_done;
  if v_done then select array_agg(team order by rnk) into r from private.standings(p_session); end if;
  if v_ko = 'final' then
    perform private.fill_slot(p_session, 'final', 0, r[1], r[2], '{}');
    return;
  end if;
  perform private.fill_slot(p_session, 'semi', 0, r[1], r[4], r[1:4]);
  perform private.fill_slot(p_session, 'semi', 1, r[2], r[3], r[1:4]);
  select array_agg(case when sa > sb then team_a when sb > sa then team_b end order by slot),
         array_agg(case when sa > sb then team_b when sb > sa then team_a end order by slot)
    into w, l from public.matches where session_id = p_session and stage = 'semi';
  perform private.fill_slot(p_session, 'final', 0, w[1], w[2], r[1:4]);
  perform private.fill_slot(p_session, 'third', 0, l[1], l[2], r[1:4]);
end $$;

create function private.placings(p_session uuid) returns jsonb
language sql stable set search_path = '' as $$
  with ko as (
    select case when sa > sb then team_a else team_b end win, case when sa > sb then team_b else team_a end lose, stage
    from public.matches where session_id = p_session and stage in ('final', 'third') and sa is not null
  ), pos as (
    select win team, case stage when 'final' then 1 else 3 end o from ko
    union all select lose, case stage when 'final' then 2 else 4 end from ko
  )
  select jsonb_agg(s.team order by coalesce(pos.o,
      case when exists (select 1 from public.matches m where m.session_id = p_session and m.stage = 'semi'
        and s.team in (m.team_a, m.team_b)) then 4 else 9 end), s.rnk)
  from private.standings(p_session) s left join pos using (team)
$$;

-- ---------- actions the app calls ----------
create function public.set_attendance(p_session uuid, p_status text, p_player uuid default null) returns void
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

-- An external player for one night: added (or found again by name) and marked in.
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

-- Choose who partners the one-player team: for one game, or for every game left.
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

create function public.set_score(p_match uuid, p_a int, p_b int) returns void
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

-- p_matches: [{"round","slot","a","b","wildcard"}] for the round robin. Knockout slots are added here.
create function public.save_draw(p_session uuid, p_teams jsonb, p_matches jsonb, p_courts int, p_points int,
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

create function public.set_night_status(p_session uuid, p_status text) returns void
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

-- Approve with p_player to link an existing player, or with p_player null to create a new one from the name given.
create function public.review_member(p_user uuid, p_approve boolean, p_player uuid default null) returns void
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

-- First sign-in after approval: "that's me", or "not me" with the right name, which goes back to the owner.
create function public.confirm_name(p_is_me boolean, p_name text default null) returns void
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

create function public.add_money(p_kind text, p_players uuid[], p_cents int, p_note text default '') returns void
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

create function public.remove_money(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.can('money') then raise exception 'You need the "Can add amount owing" permission.'; end if;
  update public.money set removed_at = now(), removed_by = private.my_player() where id = p_id and removed_at is null;
  if found then
    perform private.log(format('Removed a %s, %s for %s%s', m.kind, to_char(m.cents / 100.0, 'FM$999990.00'), p.name, coalesce(': ' || nullif(m.note, ''), '')))
      from public.money m join public.players p on p.id = m.player_id where m.id = p_id;
  end if;
end $$;

-- Works before the person has signed up: it applies once their login is linked to the player.
create function public.set_permissions(p_player uuid, p_nights boolean, p_draws boolean, p_money boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_owner() then raise exception 'Only the owner can set permissions.'; end if;
  update public.players set can_nights = p_nights, can_draws = p_draws, can_money = p_money where id = p_player;
end $$;

-- The owner: run by hand in the SQL Editor after signing up. The app cannot call it.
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

-- ---------- one row per player per night ----------
create view public.player_nights with (security_invoker = true) as
with side as (
  select m.session_id, v.team, v.f, v.ag, m.wildcard from public.matches m
  cross join lateral (values (m.team_a, m.sa, m.sb), (m.team_b, m.sb, m.sa)) v(team, f, ag)
  where m.sa is not null
), plays as (
  select d.session_id, x.pid::uuid as player_id, d.f, d.ag from side d
    join public.sessions s on s.id = d.session_id
    cross join lateral jsonb_array_elements_text(s.teams -> d.team -> 'players') x(pid)
  union all
  select d.session_id, d.wildcard, d.f, d.ag from side d join public.sessions s on s.id = d.session_id
    where d.wildcard is not null and jsonb_array_length(s.teams -> d.team -> 'players') = 1
)
select session_id, player_id, count(*)::int as p, (count(*) filter (where f > ag))::int as w,
  (count(*) filter (where f < ag))::int as l, sum(f - ag)::int as d
from plays group by session_id, player_id;

-- ---------- access rules ----------
alter table public.players enable row level security;
alter table public.profiles enable row level security;
alter table public.sessions enable row level security;
alter table public.attendance enable row level security;
alter table public.matches enable row level security;
alter table public.money enable row level security;
alter table public.activity enable row level security;

create policy "members read" on public.players for select to authenticated using ((select private.is_member()));
create policy "draws add" on public.players for insert to authenticated with check ((select private.can('draws')));
create policy "draws edit" on public.players for update to authenticated using ((select private.can('draws'))) with check ((select private.can('draws')));
create policy "members read" on public.sessions for select to authenticated using ((select private.is_member()));
create policy "nights add" on public.sessions for insert to authenticated with check ((select private.can('nights')) and status = 'open');
create policy "nights edit" on public.sessions for update to authenticated using ((select private.can('nights'))) with check ((select private.can('nights')));
create policy "nights remove while open" on public.sessions for delete to authenticated using ((select private.can('nights')) and status = 'open');
create policy "members read" on public.attendance for select to authenticated using ((select private.is_member()));
create policy "members read" on public.matches for select to authenticated using ((select private.is_member()));
create policy "own profile, owner all" on public.profiles for select to authenticated
  using (user_id = (select auth.uid()) or (select private.is_owner()));
create policy "owner reads" on public.activity for select to authenticated using ((select private.is_owner()));
create policy "own money, or can add it" on public.money for select to authenticated
  using ((select private.can('money')) or player_id = (select private.my_player()));

revoke all on public.players, public.profiles, public.sessions, public.attendance, public.matches, public.money, public.activity, public.player_nights from public, anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.players, public.profiles, public.sessions, public.attendance, public.matches, public.money, public.activity, public.player_nights to authenticated;
grant insert (name, level, active, is_guest), update (name, level, active, is_guest) on public.players to authenticated;
grant insert (name, starts_at, venue, duration), update (name, starts_at, venue, duration, note), delete on public.sessions to authenticated;

revoke all on all functions in schema public from public, anon, authenticated;
grant execute on function public.set_attendance(uuid, text, uuid), public.add_guest(uuid, text, int), public.set_wildcard(uuid, uuid, boolean), public.set_score(uuid, int, int),
  public.save_draw(uuid, jsonb, jsonb, int, int, int, text, boolean, int), public.set_night_status(uuid, text),
  public.review_member(uuid, boolean, uuid),
  public.confirm_name(boolean, text) to authenticated;
grant execute on function public.add_money(text, uuid[], int, text), public.remove_money(uuid), public.set_permissions(uuid, boolean, boolean, boolean) to authenticated;
revoke all on all functions in schema private from public, anon, authenticated;
grant usage on schema private to authenticated;
grant execute on function private.is_member(), private.my_player(), private.is_owner(), private.can(text) to authenticated;

-- ---------- live updates ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.players, public.profiles, public.sessions, public.attendance, public.matches, public.money;
  end if;
end $$;
