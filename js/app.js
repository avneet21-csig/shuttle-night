(function () {
"use strict";
const L = window.Logic, C = window.SHUTTLE_CONFIG || {}, TZ = "Australia/Sydney";
const $ = id => document.getElementById(id), view = $("view"), sheet = $("sheet");
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const day = (d, o) => new Intl.DateTimeFormat("en-AU", { timeZone: TZ, ...(o || { weekday: "short", day: "numeric", month: "short" }) }).format(new Date(d));
const clockTime = d => day(d, { hour: "numeric", minute: "2-digit" });
const addMin = (d, m) => new Date(new Date(d).getTime() + m * 60000);
const hours = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m >= 120 ? "s" : ""}${m % 60 ? ` ${m % 60} min` : ""}`;
const LENGTHS = [30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 210, 240, 300, 360];
const lengthOptions = v => [...new Set([...LENGTHS, v])].sort((a, b) => a - b).map(m => [m, hours(m)]);
const times = n => n === 1 ? "once" : n === 2 ? "twice" : n + " times";
const dollars = c => (c < 0 ? "-" : "") + "$" + (Math.abs(c) / 100).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cents = v => { const t = String(v).trim().replace(/^\$/, "").replace(/,/g, ""); return /^\d{1,5}(\.\d{1,2})?$/.test(t) ? Math.round(+t * 100) : 0; };
const ordinal = n => n + (["th", "st", "nd", "rd"][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] || "th");

if (!C.supabaseUrl || !C.supabaseKey) {
  view.innerHTML = `<div class="card"><h1>Not connected yet</h1><p>Add the Supabase project URL and publishable key to <b>config.js</b>. The README has the steps.</p></div>`;
  return;
}
const sb = window.supabase.createClient(C.supabaseUrl, C.supabaseKey);

/* ---------- state ---------- */
let user = null, authMode = "in", authNote = "", recovering = false, notMe = false;
let D = null;          // everything loaded from the database
let draw = null;       // draw in progress, on this phone only
let channel = null, loading = null, stale = false, timer = null;

const ok = r => { if (r.error) throw r.error; return r.data; };
async function all(make) {   // the API returns at most 1,000 rows a call
  let out = [];
  for (let i = 0; ; i += 1000) { const d = ok(await make().range(i, i + 999)); out = out.concat(d); if (d.length < 1000) return out; }
}
function message(e) {
  const m = (e && e.message) || "Something went wrong.";
  if (/failed to fetch|network|load failed/i.test(m)) return "No connection. Check your signal and try again.";
  if (/invalid login/i.test(m)) return "That email and password don't match.";
  if (/email not confirmed/i.test(m)) return "Confirm your email first. Open the link we emailed you, then sign in.";
  if (/not authorized|sending confirmation|email rate limit/i.test(m)) return "The confirmation email couldn't be sent. Message the organiser.";
  if (/already registered/i.test(m)) return "That email already has an account. Sign in instead.";
  return m;
}
let toastTimer;
function toast(t) { $("toast").textContent = t; $("toast").classList.add("on"); clearTimeout(toastTimer); toastTimer = setTimeout(() => $("toast").classList.remove("on"), 4000); }
function sync(t) { $("sync").textContent = t || ""; }

/* ---------- loading ---------- */
async function load() {
  if (loading) { stale = true; return loading; }
  loading = (async () => {
    do {
      stale = false;
      const uid = user && user.id;
      if (!uid) return;
      const profiles = await all(() => sb.from("profiles").select("*").order("created_at").order("user_id"));
      const me = profiles.find(p => p.user_id === uid);
      if (!me || me.status !== "approved") { if (user && user.id === uid) D = { me: me || { status: "missing" }, profiles: [] }; continue; }
      const [players, sessions, attendance, nights, money] = await Promise.all([
        all(() => sb.from("players").select("*").order("name").order("id")),
        all(() => sb.from("sessions").select("*").order("starts_at", { ascending: false }).order("id")),
        all(() => sb.from("attendance").select("*").order("session_id").order("player_id")),
        all(() => sb.from("player_nights").select("*").order("session_id").order("player_id")),
        all(() => sb.from("money").select("*").order("created_at", { ascending: false }).order("id"))
      ]);
      const route = location.hash.slice(1), wanted = new Set(sessions.filter(s => s.status === "live").map(s => s.id));
      if (route.startsWith("night-")) wanted.add(route.slice(6));
      const ids = [...wanted].filter(id => sessions.some(s => s.id === id));
      const matches = ids.length ? await all(() => sb.from("matches").select("*").in("session_id", ids).order("round").order("slot").order("id")) : [];
      const activity = me.is_owner && route === "activity" ? ok(await sb.from("activity").select("*").order("id", { ascending: false }).limit(300)) : null;
      if (!user || user.id !== uid) return;
      D = { me, profiles, players, sessions, attendance, nights, money, matches, activity, loaded: new Set(ids),
        P: Object.fromEntries(players.map(p => [p.id, p])), S: Object.fromEntries(sessions.map(s => [s.id, s])) };
    } while (stale);
    sync("");
  })();
  try { await loading; } catch (e) { sync("Offline"); if (!D) view.innerHTML = `<div class="card"><p class="err">${esc(message(e))}</p><button data-do="reload">Try again</button></div>`; throw e; }
  finally { loading = null; }
}
const refresh = () => load().then(render, () => {});
function later() { clearTimeout(timer); timer = setTimeout(refresh, 250); }
function listen() {
  if (channel) return;
  channel = sb.channel("shuttle");
  ["players", "profiles", "sessions", "attendance", "matches", "money"].forEach(table => channel.on("postgres_changes", { event: "*", schema: "public", table }, later));
  channel.subscribe();
}
// Safety net if live updates drop out: check every 20 seconds while a night is on, and on return to the app.
setInterval(() => { if (user && !document.hidden && D && D.me && (D.me.status !== "approved" || D.sessions.some(s => s.status === "live"))) refresh(); }, 20000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && user) refresh(); });
window.addEventListener("online", () => { if (user) refresh(); });

async function act(fn, done, btn) {
  if (btn) btn.disabled = true;
  try { ok(await fn()); if (done) toast(done); await load().catch(() => {}); render(); return true; }
  catch (e) { toast(message(e)); if (btn) btn.disabled = false; return false; }
}

/* ---------- helpers ---------- */
const owner = () => D.me.is_owner;
const mine = k => owner() || !!(D.me.name_confirmed_at && (D.P[D.me.player_id] || {})[k]);
const canNights = () => mine("can_nights"), canDraws = () => mine("can_draws"), canMoney = () => mine("can_money");
const PERMS = [["can_nights", "Can organise nights", "Adds, edits and deletes nights, and finishes or reopens them."],
  ["can_draws", "Can organise draws", "Draws and publishes teams, adds players, edits ratings and corrects locked scores."],
  ["can_money", "Can add amount owing", "Adds money owing, records payments and sees every balance."]];
const entries = pid => D.money.filter(m => m.player_id === pid);
const owes = pid => entries(pid).reduce((t, m) => t + (m.removed_at ? 0 : m.kind === "charge" ? m.cents : -m.cents), 0);   // above 0: owes; below 0: in credit
const balance = c => c > 0 ? `owes ${dollars(c)}` : c < 0 ? `${dollars(-c)} in credit` : "all square";
const payTo = () => D.players.filter(p => p.can_money).map(p => p.name).join(" or ") || "the group";
const name = id => (D.P[id] || { name: "Former player" }).name;
const lvl = id => (D.P[id] || { level: 3 }).level;
const matchesOf = s => D.matches.filter(m => m.session_id === s.id);
const att = (s, p) => (D.attendance.find(a => a.session_id === s.id && a.player_id === p) || {}).status;
const lineup = (s, t, wc) => {
  const ids = s.teams[t].players, n = ids.map(i => esc(name(i)));
  if (ids.length === 1) n.push(`<span class="wild">${wc ? esc(name(wc)) + " (wildcard)" : "wildcard"}</span>`);
  return n.join(" &amp; ");
};
const dot = t => `<span class="dot" style="background:${/^#[0-9a-f]{6}$/i.test(t.color) ? t.color : "#777"}"></span>`;
function totals(pid) {
  const t = { p: 0, w: 0, l: 0, d: 0, titles: 0, nights: 0 };
  D.nights.filter(n => n.player_id === pid).forEach(n => {
    t.p += n.p; t.w += n.w; t.l += n.l; t.d += n.d;
  });
  D.sessions.filter(s => s.status === "done").forEach(s => {
    const i = s.teams.findIndex(x => x.players.includes(pid));
    if (i < 0) return;
    t.nights++; if (s.placings && s.placings[0] === i) t.titles++;
  });
  return t;
}
const currentNights = () => {
  const live = D.sessions.filter(s => s.status === "live"), open = D.sessions.filter(s => s.status === "open").sort((a, b) => a.starts_at < b.starts_at ? -1 : 1);
  return live.concat(open);
};

/* ---------- signed-out screens ---------- */
function authView() {
  const up = authMode === "up", reset = authMode === "reset";
  return `<section class="court"><h1>${up ? "Join Shuttle Night" : reset ? "Reset your password" : "Sign in to Shuttle Night"}</h1>
    <p>Weekly doubles: say you're in, see the teams, enter scores.</p></section>
  ${authNote ? `<section class="card" role="status"><h2 style="margin:0">Check your email</h2><p>${esc(authNote)}</p></section>` : ""}
  <form class="card" data-form="auth" novalidate>
    ${up ? `<label>Your name, as the group knows you<input id="a-name" autocomplete="nickname" maxlength="40" required></label>` : ""}
    <label>Email<input id="a-email" type="email" autocomplete="email" inputmode="email" required></label>
    ${reset ? "" : `<label>Password${up ? ", at least 8 characters" : ""}<input id="a-pass" type="password" autocomplete="${up ? "new-password" : "current-password"}" minlength="8" required></label>`}
    <p class="err" id="a-err" role="alert"></p>
    <button class="go">${up ? "Create account" : reset ? "Email me a reset link" : "Sign in"}</button>
    <div class="row"><button type="button" class="link" data-do="mode" data-v="${up || reset ? "in" : "up"}">${up || reset ? "I have an account" : "New here? Create an account"}</button>
    ${!up && !reset ? `<button type="button" class="link" data-do="mode" data-v="${C.emailResets ? "reset" : "forgot"}">Forgot password</button>` : ""}</div>
  </form>`;
}
const passwordForm = title => `<form class="card" data-form="password"><h2>${title}</h2><label>New password, at least 8 characters
  <input id="np" type="password" autocomplete="new-password" minlength="8" required></label><button class="go">Save password</button></form>`;
function waitingView() {
  const s = D.me.status;
  return `<section class="court"><h1>${s === "pending" ? "Waiting for approval" : "No access"}</h1>
    <p>${s === "pending" ? `You signed up as ${esc(D.me.requested_name || D.me.email)}. The organiser needs to approve you, then this page opens by itself.` : "This account can't open Shuttle Night. Message the organiser if that's a mistake."}</p>
    <div class="row"><button data-do="reload">Check again</button><button data-do="signout">Sign out</button></div></section>`;
}

const needsName = () => D.me.player_id && !D.me.name_confirmed_at;
function confirmNameView() {
  const p = D.P[D.me.player_id], t = totals(p.id);
  return `<section class="court"><h1>Are you ${esc(p.name)}?</h1><p>Confirm your name so your replies, scores and record go to the right player.</p></section>
  ${notMe ? `<form class="card" data-form="notme" novalidate><label>Your name, as the group knows you<input id="nm-name" maxlength="40" autocomplete="nickname"></label><p class="err" role="alert"></p>
      <p class="muted">This goes back to the organiser, who links you to the right player.</p><div class="row"><button class="go">Send to organiser</button><button type="button" data-do="notme" data-v="">Back</button></div></form>`
    : `<section class="card"><p>${t.nights ? `${esc(p.name)} has played ${t.nights} night${t.nights > 1 ? "s" : ""}, with ${t.w} wins and ${t.l} losses.` : `${esc(p.name)} hasn't played a recorded night yet.`}</p>
      <div class="row"><button class="go" data-do="itsme">Yes, I'm ${esc(p.name)}</button><button data-do="notme" data-v="1">That's not me</button></div></section>`}
  <div><button class="link" data-do="signout">Sign out</button></div>`;
}

/* ---------- night ---------- */
function openNight(s) {
  const added = p => { const a = D.attendance.find(x => x.session_id === s.id && x.player_id === p.id); return `${esc(p.name)}${p.is_guest ? " <small>external</small>" : a && a.set_by ? " <small>marked in</small>" : ""}`; };
  const mine = D.me.player_id && att(s, D.me.player_id), inn = [], out = [], none = [];
  D.players.forEach(p => { const a = att(s, p.id); (a === "in" ? inn : a === "out" ? out : p.active ? none : []).push(p); });
  return `<section class="court"><h1>${esc(s.name)}</h1><p>${day(s.starts_at, { weekday: "long", day: "numeric", month: "long" })}, ${clockTime(s.starts_at)} to ${clockTime(addMin(s.starts_at, s.duration))}${s.venue ? " at " + esc(s.venue) : ""}</p>
    ${D.me.player_id ? `<div class="row"><button data-do="att" data-s="${s.id}" data-v="in" aria-pressed="${mine === "in"}">I'm in</button>
    <button data-do="att" data-s="${s.id}" data-v="out" aria-pressed="${mine === "out"}">I'm out</button></div>` : ""}</section>
  <section><h2>${inn.length} in</h2><div class="names">${inn.map(p => `<span>${added(p)}</span>`).join("") || `<p class="muted">Nobody yet.</p>`}</div></section>
  ${out.length ? `<section><h2>${out.length} out</h2><div class="names">${out.map(p => `<span class="out">${esc(p.name)}</span>`).join("")}</div></section>` : ""}
  ${none.length ? `<section><h2>${none.length} yet to reply</h2><div class="names">${none.map(p => `<span class="out">${esc(p.name)}</span>`).join("")}</div></section>` : ""}
  ${canNights() || canDraws() ? `<section class="card"><h2 style="margin:0">Organise</h2><div class="row">${canDraws() ? `<a class="btn go" href="#draw-${s.id}">Draw teams</a>` : ""}
    ${canNights() ? `<button data-do="whosin" data-s="${s.id}">Mark players in</button>` : ""}<button data-do="guest" data-s="${s.id}">Add external player</button>
    <button data-do="invite" data-s="${s.id}">WhatsApp reminder</button>${canNights() ? `<button data-do="editnight" data-s="${s.id}">Edit night</button>` : ""}</div></section>` : ""}`;
}
function gameCard(s, m, title, next, la, lb) {
  const side = (t, score, won, label) => t == null ? `<span class="side muted"><span class="dot" style="background:var(--line)"></span>${label}<strong></strong></span>`
    : `<span class="side${won ? " win" : ""}">${dot(s.teams[t])}<span>${lineup(s, t, m.wildcard)}</span><strong>${score == null ? "" : score}</strong></span>`;
  const can = s.status === "live" && m.team_a != null, tag = can ? "button" : "div";
  return `<${tag} class="game${next ? " next" : ""}"${can ? ` data-do="score" data-m="${m.id}"` : ""}><span class="ct"><span>${title}</span>${can ? `<span>${m.sa == null ? "Tap to score" : m.scored_by ? "By " + esc(name(m.scored_by)) : ""}</span>` : ""}</span>
    ${side(m.team_a, m.sa, m.sa > m.sb, la)}${side(m.team_b, m.sb, m.sb > m.sa, lb)}</${tag}>`;
}
function nightView(s) {
  if (s.status === "open") return openNight(s);
  if (!D.loaded.has(s.id)) return `<p class="muted pad">Loading scores...</p>`;
  const ms = matchesOf(s), rr = ms.filter(m => m.stage === "rr"), get = st => ms.filter(m => m.stage === st), live = s.status === "live";
  const rounds = [...new Set(rr.map(m => m.round))].sort((a, b) => a - b), cur = rounds.find(r => rr.some(m => m.round === r && m.sa == null));
  const playable = ms.filter(m => m.stage !== "rr" && m.team_a != null && m.sa == null);
  const st = L.standings(s.teams.length, ms), cut = s.knockout === "semis" ? 4 : s.knockout === "final" ? 2 : 0;
  const done = ms.filter(m => m.sa != null).length, odd = s.teams.some(t => t.players.length === 1), oneByOne = s.courts === 1 || (odd && s.teams.length === 4);
  let h = `<section class="court"><h1>${esc(s.name)}</h1><p>${day(s.starts_at, { weekday: "long", day: "numeric", month: "long" })}${s.venue ? " at " + esc(s.venue) : ""}</p>
    <p>${s.teams.length} teams, games to ${s.points}. ${done} of ${ms.length} games scored.</p>
    ${live ? `<p>${s.minutes} min rounds, planned finish ${clockTime(addMin(s.starts_at, (rounds.length + L.koRounds(s.knockout, s.teams.length, s.courts, odd)) * s.minutes))}. Courts until ${clockTime(addMin(s.starts_at, s.duration))}.</p>` : ""}
    ${live ? `<div class="row"><span class="big" id="clock"></span><button data-do="clock" id="clockbtn"></button><button data-do="clockreset">Reset clock</button></div>` : ""}</section>`;
  if (s.placings) h += `<section class="champ"><span>Champions</span><b>${lineup(s, s.placings[0]).replace('class="wild"', "")}</b>
    ${s.placings.slice(1, 3).map((t, i) => `<span>${i ? "3rd" : "2nd"}: ${lineup(s, t).replace('class="wild"', "")}</span>`).join("")}</section>`;
  if (s.note) h += `<p class="muted">${esc(s.note)}</p>`;
  const rrHtml = rounds.map(r => {
    const gs = rr.filter(m => m.round === r), on = new Set(gs.flatMap(m => [m.team_a, m.team_b]));
    const rest = s.teams.map((t, i) => i).filter(i => !on.has(i));
    return `<div class="round"><h3>Round ${r} ${live && r === cur ? `<span class="now">On court now</span>` : rest.length ? `<span>Resting: ${rest.map(i => esc(s.teams[i].players.map(name).join(" & "))).join(", ")}</span>` : ""}</h3>
      <div class="games">${gs.map(m => gameCard(s, m, "Court " + (m.slot + 1), live && r === cur && m.sa == null)).join("")}</div></div>`;
  });
  let ko = "";
  if (get("semi").length) ko += `<div class="round"><h3>Semi finals ${oneByOne && live ? "<span>Play one after the other</span>" : ""}</h3><div class="games">${get("semi").map((m, i) =>
    gameCard(s, m, i ? "2nd v 3rd" : "1st v 4th", live && m.team_a != null && m.sa == null, i ? "2nd place" : "1st place", i ? "3rd place" : "4th place")).join("")}</div></div>`;
  if (get("final").length) ko += `<div class="round"><h3>${get("third").length ? `Final and 3rd place ${oneByOne && live ? "<span>Play 3rd place first</span>" : ""}` : "Final"}</h3><div class="games">${get("final").concat(get("third")).map(m =>
    gameCard(s, m, m.stage === "final" ? "Final" : "3rd place", live && m.team_a != null && m.sa == null, m.stage === "third" ? "Loser of semi 1" : get("semi").length ? "Winner of semi 1" : "1st place", m.stage === "third" ? "Loser of semi 2" : get("semi").length ? "Winner of semi 2" : "2nd place")).join("")}</div></div>`;
  const koSection = ko ? `<section><h2>Knockouts</h2>${ko}</section>` : "";
  const table = `<section><h2>Standings</h2><table><thead><tr><th>#</th><th class="l">Team</th><th>W</th><th>L</th><th class="wide">For</th><th class="wide">Against</th><th>+/-</th></tr></thead><tbody>
    ${st.map((r, i) => `<tr class="${i < cut ? "q" : ""}"><td>${i + 1}</td><td class="l">${lineup(s, r.team)}<small>${esc(s.teams[r.team].name)}</small></td><td><b>${r.w}</b></td><td>${r.l}</td><td class="wide">${r.pf}</td><td class="wide">${r.pa}</td><td>${L.signed(r.pf - r.pa)}</td></tr>`).join("")}</tbody></table>
    ${cut && live ? `<p class="muted" style="margin-top:8px">Top ${cut} go through. Level teams split on points difference, then points scored.</p>` : ""}</section>`;
  const now = cur != null ? `<section><h2>Next up</h2>${rrHtml[rounds.indexOf(cur)]}</section>` : "";
  const rest = rrHtml.filter((x, i) => rounds[i] !== cur || !live);
  if (live) {
    h += cur != null ? now + table + `<section><h2>Other rounds</h2>${rest.join("")}</section>` + koSection : koSection + table + `<section><h2>Round robin</h2>${rest.join("")}</section>`;
  } else h += koSection + table + `<section><h2>Round robin</h2>${rest.join("")}</section>`;
  if (canNights() || canDraws() || canMoney()) {
    const inn = D.players.filter(p => att(s, p.id) === "in"), playing = new Set(s.teams.flatMap(t => t.players));
    h += `<section><h2>${inn.length} counted as in</h2><div class="names">${inn.map(p => `<span>${esc(p.name)}${p.is_guest ? " <small>external</small>" : playing.has(p.id) ? "" : " <small>not in a team</small>"}</span>`).join("")}</div>
      <div class="row" style="margin-top:10px">${canNights() ? `<button data-do="whosin" data-s="${s.id}">Change who was in</button>` : ""}${canNights() || canDraws() ? `<button data-do="guest" data-s="${s.id}">Add external player</button>` : ""}</div></section>`;
  }
  h += `<section class="row"><button data-do="results" data-s="${s.id}">Results for WhatsApp</button>${live
    ? `${canNights() ? `<button class="go" data-do="finish" data-s="${s.id}">Finish night</button>` : ""}${canDraws() ? `${done ? "" : `<button data-do="undraw" data-s="${s.id}">Cancel draw</button>`}<a class="btn" href="#draw-${s.id}">Redraw</a>` : ""}`
    : canNights() ? `<button data-do="reopen" data-s="${s.id}">Reopen to fix scores</button>` : ""}</section>`;
  return h;
}
function owingNote() {
  const c = D.me.player_id ? owes(D.me.player_id) : 0;
  return c > 0 ? `<a class="owing" href="#me"><b>You owe ${dollars(c)}</b><span>${(D.P[D.me.player_id] || {}).can_money ? "See what it's for" : `Pay ${esc(payTo())}. See what it's for`}</span></a>` : "";
}
const homeView = () => owingNote() + homeNight();
function homeNight() {
  const ns = currentNights();
  if (!ns.length) {
    const last = D.sessions.find(s => s.status === "done");
    return `<section class="court"><h1>No night booked</h1><p>${canNights() ? "Add the next one and everyone can reply." : "The next one hasn't been added yet."}</p>
      ${canNights() ? `<div class="row"><button data-do="newnight">Add a night</button></div>` : ""}</section>${last ? `<section><h2>Last time</h2>${nightList([last])}</section>` : ""}`;
  }
  return nightView(ns[0]) + (ns.length > 1 ? `<section><h2>Also coming up</h2>${nightList(ns.slice(1))}</section>` : "");
}
const nightList = ss => `<ul class="list">${ss.map(s => `<li><a class="grow" href="#night-${s.id}">${esc(s.name)}<small>${day(s.starts_at)}${s.placings ? ". Won by " + s.teams[s.placings[0]].players.map(i => esc(name(i))).join(" &amp; ") : ""}</small></a></li>`).join("")}</ul>`;

/* ---------- players ---------- */
function playersView() {
  const act = D.players.filter(p => p.active).map(p => ({ ...p, t: totals(p.id) })).sort((a, b) => b.level - a.level || (b.t.p ? b.t.w / b.t.p : 0) - (a.t.p ? a.t.w / a.t.p : 0) || b.t.d - a.t.d);
  const off = D.players.filter(p => !p.active && !p.is_guest), ext = D.players.filter(p => p.is_guest);
  const row = p => `<li><span class="lv" title="Rating">${p.level}</span><a class="grow" href="#player-${p.id}">${esc(p.name)}<small>${p.t.p ? `${p.t.w}-${p.t.l}, ${L.signed(p.t.d)}${p.t.titles ? `, ${p.t.titles} title${p.t.titles > 1 ? "s" : ""}` : ""}` : "No games yet"}</small></a>
    ${canDraws() ? `<button data-do="editplayer" data-p="${p.id}" aria-label="Edit ${esc(p.name)}">Edit</button>` : ""}</li>`;
  return `<section><h1>Players</h1><p class="muted" style="margin-top:6px">Ratings: ${L.LEVELS.map((n, i) => `${i + 1} ${n}`).join(", ")}. The draw uses them to balance teams.</p></section>
    ${canDraws() ? `<div class="row"><button data-do="newplayer">Add player</button></div>` : ""}
    <ul class="list">${act.filter(p => !p.is_guest).map(row).join("")}</ul>${ext.length ? `<section><h2>External players</h2><p class="muted" style="margin-bottom:10px">Added for a night. They aren't asked to reply each week.</p><ul class="list">${ext.map(p => row({ ...p, t: totals(p.id) })).join("")}</ul></section>` : ""}${off.length ? `<section><h2>Not playing at the moment</h2><ul class="list">${off.map(p => row({ ...p, t: totals(p.id) })).join("")}</ul></section>` : ""}`;
}
function statsView(pid) {
  const t = totals(pid), part = {};
  const rows = D.sessions.filter(s => s.teams.some(x => x.players.includes(pid))).map(s => {
    const i = s.teams.findIndex(x => x.players.includes(pid)), n = D.nights.find(x => x.session_id === s.id && x.player_id === pid) || { w: 0, l: 0, d: 0 };
    const mate = s.teams[i].players.find(x => x !== pid);
    if (mate) { const q = part[mate] = part[mate] || { w: 0, l: 0, d: 0 }; q.w += n.w; q.l += n.l; q.d += n.d; }
    const place = s.placings ? ordinal(s.placings.indexOf(i) + 1) : "Live";
    return `<tr><td class="l"><a href="#night-${s.id}">${day(s.starts_at, { day: "numeric", month: "short" })}</a><small>with ${mate ? esc(name(mate)) : "wildcards"}</small></td><td>${place}</td><td>${n.w}-${n.l}</td><td>${L.signed(n.d)}</td></tr>`;
  });
  return `<div class="figs"><div><b>${t.w}-${t.l}</b>won-lost</div><div><b>${t.p ? Math.round(t.w / t.p * 100) + "%" : "-"}</b>win rate</div><div><b>${L.signed(t.d)}</b>points +/-</div><div><b>${t.titles}</b>title${t.titles === 1 ? "" : "s"}</div></div>
  ${rows.length ? `<section><h2>Night by night</h2><table><thead><tr><th class="l">Night</th><th>Place</th><th>W-L</th><th>+/-</th></tr></thead><tbody>${rows.join("")}</tbody></table>
    <p class="muted" style="margin-top:8px">W-L includes games played as someone else's wildcard partner.</p></section>` : `<p class="muted">No games yet.</p>`}`;
}
const playerView = p => `<section class="row"><span class="lv">${p.level}</span><h1>${esc(p.name)}</h1></section>${statsView(p.id)}`;
function meView() {
  const p = D.P[D.me.player_id];
  const c = p ? owes(p.id) : 0, es = p ? entries(p.id) : [];
  const money = p ? `<section><h2>Money</h2><p style="margin-bottom:10px">${c > 0 ? `<b>You owe ${dollars(c)}.</b>${p.can_money ? "" : ` Pay ${esc(payTo())}, who marks it as paid.`}` : c < 0 ? `You're ${dollars(-c)} in credit.` : "You don't owe anything."}</p>${es.length ? entryList(es) : ""}</section>` : "";
  return `${p ? playerView(p) + money : `<section><h1>${esc(D.me.email)}</h1><p class="muted">Your login isn't linked to a player. Ask the organiser.</p></section>`}
    <section class="card"><h2 style="margin:0">Account</h2><p class="muted">Signed in as ${esc(D.me.email)}</p><div class="row"><button data-do="password">Change password</button><button data-do="signout">Sign out</button></div></section>`;
}

/* ---------- money ---------- */
const entryList = (es, edit) => `<ul class="list">${es.map(m => `<li class="${m.removed_at ? "gone" : ""}"><span class="grow">${esc(m.note || (m.kind === "charge" ? "Charge" : "Payment"))}<small>${day(m.created_at, { day: "numeric", month: "short" })}, ${m.kind === "charge" ? "charged" : "paid"}${m.added_by ? ", added by " + esc(name(m.added_by)) : ""}${m.removed_at ? ". Removed" + (m.removed_by ? " by " + esc(name(m.removed_by)) : "") : ""}</small></span>
  <b>${m.kind === "charge" ? "" : "-"}${dollars(m.cents)}</b>${edit && !m.removed_at ? `<button class="warn" data-do="rmmoney" data-id="${m.id}" aria-label="Remove ${esc(m.note || m.kind)}">Remove</button>` : ""}</li>`).join("")}</ul>`;
function moneyView() {
  const ps = D.players.map(p => ({ ...p, c: owes(p.id), n: entries(p.id).length })).filter(p => p.active || p.c || p.n).sort((a, b) => b.c - a.c || a.name.localeCompare(b.name));
  const total = ps.reduce((t, p) => t + Math.max(0, p.c), 0), n = ps.filter(p => p.c > 0).length;
  return `<section class="court"><h1>${dollars(total)} owing</h1><p>${n ? `${n} player${n > 1 ? "s" : ""} still to pay.` : "Everyone is paid up."} Each player sees only their own balance.</p>
    <div class="row"><button data-do="charge">Add money owing</button>${n ? `<button data-do="chase">WhatsApp reminder</button>` : ""}</div></section>
    <section><h2>Players</h2><ul class="list">${ps.map(p => `<li><a class="grow" href="#money-${p.id}">${esc(p.name)}<small>${balance(p.c)}</small></a>${p.c > 0 ? `<button data-do="pay" data-p="${p.id}">Paid</button>` : ""}</li>`).join("")}</ul></section>`;
}
const moneyPlayer = p => `<section><h1>${esc(p.name)} ${balance(owes(p.id))}</h1></section><div class="row"><button class="go" data-do="pay" data-p="${p.id}">Record a payment</button><button data-do="charge" data-p="${p.id}">Add money owing</button><a class="btn" href="#money">All players</a></div>
  ${entries(p.id).length ? `<section><h2>Entries</h2>${entryList(entries(p.id), true)}</section>` : `<p class="muted">No entries yet.</p>`}`;
function chargeSheet(pid) {
  // newest night that has started, else the next one
  const ns = D.sessions.filter(s => D.attendance.some(a => a.session_id === s.id && a.status === "in")), first = ns.find(s => s.status !== "open") || ns[0];
  openSheet(`<form data-form="charge" novalidate><h2 style="margin:0">Add money owing</h2>
    ${pid || !ns.length ? "" : `<label>Night<select id="c-night">${ns.map(s => `<option value="${s.id}"${s === first ? " selected" : ""}>${day(s.starts_at)}, ${esc(s.name)}</option>`).join("")}</select></label>`}
    <label>What for<input id="c-note" maxlength="80" value="${esc(pid && first ? `Court hire, ${day(first.starts_at, { day: "numeric", month: "short" })}` : "Court hire")}"></label>
    <label>Amount<input id="c-amt" inputmode="decimal" placeholder="0.00" autocomplete="off"></label>
    ${pid ? "" : `<label>The amount is<select id="c-how"><option value="each">for each player</option><option value="split">a total to split evenly</option></select></label>`}
    <fieldset><legend>Who owes it</legend><div id="c-who" class="ticks">${pid ? whoTicks(new Set([pid])) : whoTicks(new Set())}</div></fieldset>
    <p id="c-sum" class="muted" role="status"></p><p class="err" role="alert"></p><div class="row"><button class="go">Add</button>${closeBtn}</div></form>`);
  if ($("c-night")) chargeNight();
  chargeSum();
}
const whoTicks = on => D.players.filter(p => p.active || on.has(p.id)).map(p => `<label class="tick"><input type="checkbox" data-who="${p.id}" ${on.has(p.id) ? "checked" : ""}><span>${esc(p.name)}${p.is_guest ? "<small>external</small>" : ""}</span></label>`).join("");
function chargeNight() {   // tick everyone counted as in on that night, and date the note unless it was rewritten
  const s = D.S[$("c-night").value];
  $("c-who").innerHTML = whoTicks(new Set(D.attendance.filter(a => a.session_id === s.id && a.status === "in").map(a => a.player_id)));
  if (/^Court hire(, \d+ \w+)?$/.test($("c-note").value)) $("c-note").value = `Court hire, ${day(s.starts_at, { day: "numeric", month: "short" })}`;
}
function chargeParts() {
  const who = [...sheet.querySelectorAll("[data-who]:checked")].map(x => x.dataset.who), c = cents($("c-amt").value), split = $("c-how") && $("c-how").value === "split";
  // everyone pays the person in charge, so their own share counts in the split but is not added as owing
  const own = $("c-how") ? who.filter(id => D.P[id].can_money) : [];
  return { who: who.filter(id => !own.includes(id)), own, each: split && who.length ? Math.ceil(c / who.length) : c };
}
function chargeSum() {
  const { who, own, each } = chargeParts();
  $("c-sum").textContent = who.length && each ? `${who.length} player${who.length > 1 ? "s" : ""}, ${dollars(each)} each.${own.length ? ` ${own.map(name).join(" and ")}'s own share isn't added.` : ""}` : "";
}
function paySheet(p) {
  const c = owes(p.id);
  openSheet(`<form data-form="pay" data-p="${p.id}" novalidate><h2 style="margin:0">Payment from ${esc(p.name)}</h2><p class="muted">${esc(p.name)} ${balance(c)}.</p>
    <label>Amount paid<input id="y-amt" inputmode="decimal" autocomplete="off" value="${c > 0 ? (c / 100).toFixed(2) : ""}"></label><label>Note, optional<input id="y-note" maxlength="80" placeholder="Bank transfer"></label>
    <p class="err" role="alert"></p><div class="row"><button class="go">Save payment</button>${closeBtn}</div></form>`);
}

/* ---------- organiser ---------- */
function guess(nm) {
  const n = nm.trim().toLowerCase(), free = freePlayers();
  return (free.find(p => p.name.toLowerCase() === n) || free.find(p => n.split(/\s+/)[0] === p.name.toLowerCase()) || (n.length > 2 && free.find(p => p.name.toLowerCase().startsWith(n) || n.startsWith(p.name.toLowerCase()))) || {}).id;
}
const freePlayers = () => D.players.filter(p => !D.profiles.some(x => x.player_id === p.id));
function manageView() {
  const pend = D.profiles.filter(p => p.status === "pending"), mem = D.profiles.filter(p => p.status === "approved"), blk = D.profiles.filter(p => p.status === "blocked");
  const review = p => { const g = guess(p.requested_name); return `<li style="flex-wrap:wrap"><span style="flex:1 1 100%;overflow-wrap:anywhere"><b>${esc(p.requested_name || "No name given")}</b><small>${esc(p.email)}</small></span>
    <select id="link-${p.user_id}" aria-label="Player for ${esc(p.email)}" style="flex:1 1 150px">${p.requested_name ? `<option value="">New player: ${esc(p.requested_name)}</option>` : ""}${freePlayers().map(x => `<option value="${x.id}"${x.id === g ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select>
    <button class="go" data-do="approve" data-u="${p.user_id}">Approve</button>${p.status === "pending" ? `<button class="warn" data-do="block" data-u="${p.user_id}">Decline</button>` : ""}</li>`; };
  const tags = p => PERMS.filter(([k]) => p[k]).map(([k]) => `<span class="tag">${{ can_nights: "Nights", can_draws: "Draws", can_money: "Money" }[k]}</span>`).join(" ");
  const login = id => mem.find(x => x.player_id === id), loose = mem.filter(x => !x.player_id);
  const tools = `<section class="row">${canNights() ? `<button class="go" data-do="newnight">Add a night</button>` : ""}${canDraws() ? `<button data-do="newplayer">Add player</button>` : ""}${canMoney() ? `<a class="btn" href="#money">Money owing</a>` : ""}<button data-do="sharelink">App link for WhatsApp</button></section>`;
  if (!owner()) return `<h1>Manage</h1>${tools}`;
  return `<h1>Manage</h1>
  <section><h2>Waiting for approval</h2>${pend.length ? `<p class="muted" style="margin-bottom:10px">Only approve people you recognise. Check the name and email before linking them to a player.</p><ul class="list">${pend.map(review).join("")}</ul>` : `<p class="muted">Nobody waiting. Send players the app link to sign up.</p>`}</section>
  ${tools}
  <section><h2>User permissions</h2><p class="muted" style="margin-bottom:10px">Everything is off until you turn it on. You can set this before someone signs up.</p><ul class="list">${D.players.filter(p => p.active || login(p.id)).map(p => { const u = login(p.id), own = u && u.is_owner; return `<li><span class="grow"><b>${esc(p.name)}</b> ${own ? `<span class="tag">Owner, everything on</span>` : tags(p)}<small>${u ? esc(u.email) + (u.name_confirmed_at ? "" : ". Name not confirmed yet") : "Not signed up yet"}</small></span>${own ? "" : `<button data-do="member" data-p="${p.id}" aria-label="Permissions for ${esc(p.name)}">Change</button>`}</li>`; }).join("")}
    ${loose.map(u => `<li><span class="grow"><b>No player linked</b><small>${esc(u.email)}</small></span></li>`).join("")}</ul></section>
  <section><a class="btn" href="#activity">Activity log</a></section>
  ${blk.length ? `<section><h2>Declined</h2><ul class="list">${blk.map(review).join("")}</ul></section>` : ""}`;
}
function activityView() {
  if (!D.activity) return `<p class="muted pad">Loading...</p>`;
  let last = "";
  return `<section><h1>Activity log</h1><p class="muted" style="margin-top:6px">Who did what, newest first. Only you can see this, and nobody can edit it.</p></section>${D.activity.length ? `<ul class="list">${D.activity.map(a => {
    const d = day(a.at), head = d === last ? "" : `<li class="dayrow">${d}</li>`; last = d;
    return `${head}<li><span class="grow">${esc(a.what)}<small>${esc(a.player_id ? name(a.player_id) : a.email)}, ${clockTime(a.at)}</small></span></li>`; }).join("")}</ul>` : `<p class="muted">Nothing yet. Approvals, role changes, draws, ratings, money and changed scores will appear here.</p>`}`;
}
function startDraw(s) {
  const redo = s.teams.length > 0, pick = new Set(redo ? s.teams.flatMap(t => t.players) : D.players.filter(p => att(s, p.id) === "in").map(p => p.id));
  draw = { id: s.id, pick, courts: s.courts, points: s.points, minutes: s.minutes, duration: s.duration, laps: 0, ko: s.knockout, teams: null, games: null, sel: null };
}
function shuffleDraw() {
  const ps = [...draw.pick].map(id => ({ id, level: lvl(id) })), last = D.sessions.find(s => s.status === "done"), rep = new Set();
  if (last) last.teams.forEach(t => { if (t.players.length === 2) rep.add(L.pairKey(t.players[0], t.players[1])); });
  draw.teams = L.drawTeams(ps, rep); draw.sel = null; plan();
}
const knock = () => draw.ko === "semis" && Math.ceil(draw.pick.size / 2) < 4 ? "final" : draw.ko;   // semis need 4 teams
const teamCount = () => Math.ceil(draw.pick.size / 2), oddCount = () => draw.pick.size % 2 === 1;
const autoLaps = () => L.fitLaps(teamCount(), draw.courts, oddCount(), knock(), draw.minutes, draw.duration);
const length = rounds => (rounds + L.koRounds(knock(), teamCount(), draw.courts, oddCount())) * draw.minutes;
function plan() {
  if (!draw.teams) { draw.games = null; return; }
  let n = draw.laps || autoLaps();
  draw.games = L.schedule(draw.teams, draw.courts, n);
  // resting rules can add a round, so auto checks the real schedule too
  while (!draw.laps && n > 1 && length(L.countRounds(draw.games)) > draw.duration) draw.games = L.schedule(draw.teams, draw.courts, --n);
  draw.used = n;
}
function drawView(s) {
  if (!draw || draw.id !== s.id) startDraw(s);
  const n = draw.pick.size, T = Math.ceil(n / 2), can = n >= L.MIN && n <= L.MAX;
  const opt = (id, label, v, os) => `<label>${label}<select id="${id}" data-set="${id.slice(2)}">${os.map(([x, t]) => `<option value="${x}"${String(x) === String(v) ? " selected" : ""}>${t}</option>`).join("")}</select></label>`;
  let h = `<section><h1>Draw teams</h1><p class="muted" style="margin-top:6px">${esc(s.name)}, ${day(s.starts_at)}</p></section>
  <section><h2>${n} playing</h2><div class="row" style="margin-bottom:10px"><button data-do="guest" data-s="${s.id}">Add external player</button></div><ul class="list">${D.players.filter(p => p.active || draw.pick.has(p.id) || att(s, p.id) === "in").sort((a, b) => draw.pick.has(b.id) - draw.pick.has(a.id) || b.level - a.level).map(p => `<li><label class="grow" style="display:flex;gap:12px;align-items:center;font-size:1rem"><input type="checkbox" id="pk-${p.id}" data-pick="${p.id}" ${draw.pick.has(p.id) ? "checked" : ""}>${esc(p.name)}${p.is_guest ? `<span class="tag">External</span>` : ""}</label>${att(s, p.id) === "out" ? `<span class="muted">said out</span>` : ""}<span class="lv">${p.level}</span></li>`).join("")}</ul></section>
  <section class="card"><h2 style="margin:0">Format</h2><div class="grid2">${opt("d-duration", "Night length", draw.duration, lengthOptions(draw.duration))}${opt("d-courts", "Courts", draw.courts, [[1, 1], [2, 2], [3, 3], [4, 4]])}${opt("d-points", "Games to", draw.points, [[11, 11], [15, 15], [21, 21]])}
    ${opt("d-laps", "Each pair plays the others", draw.laps, [[0, can ? `Fill the time (${times(draw.teams && !draw.laps ? draw.used : autoLaps())})` : "Fill the time"], ...[1, 2, 3, 4, 5, 6].map(x => [x, times(x)[0].toUpperCase() + times(x).slice(1)])])}${opt("d-minutes", "Minutes per round", draw.minutes, [...new Set([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 18, 20, draw.minutes])].sort((a, b) => a - b).map(x => [x, x + " min"]))}
    ${opt("d-ko", "Knockouts", knock(), [...(T >= 4 ? [["semis", "Semis, final"]] : []), ["final", "Final only"], ["none", "None, table decides"]])}</div>
    <p class="muted">Minutes per round covers one game plus changing over.</p>
    ${draw.teams ? (t => `<p class="${t > draw.duration ? "err" : ""}" role="status"><b>${hours(t)}</b> of ${hours(draw.duration)}${t > draw.duration ? `, ${hours(t - draw.duration)} over` : t < draw.duration ? `, ${hours(draw.duration - t)} spare` : ""}. Each pair plays the others ${times(draw.used)}.</p>`)(length(L.countRounds(draw.games))) : ""}
    <button class="go" data-do="shuffle" ${can ? "" : "disabled"}>${draw.teams ? "Draw new teams" : "Draw balanced teams"}</button>
    ${can ? "" : `<p class="muted">Tick ${L.MIN} to ${L.MAX} players.</p>`}</section>`;
  if (draw.teams) {
    const avg = L.average([...draw.pick].map(id => ({ level: lvl(id) }))), r = L.countRounds(draw.games), total = length(r), spare = draw.duration - total;
    const each = draw.used * (T - 1), koR = L.koRounds(knock(), T, draw.courts, n % 2 === 1);
    h += `<section><h2>Teams</h2><p class="muted" style="margin-bottom:10px">Tap two players to swap them.</p><div class="teams">${draw.teams.map((t, i) => `<div class="team"><b>${dot({ color: L.COLORS[i] })}${L.NAMES[i]}</b>${t.map(id =>
      `<button data-do="swap" data-p="${id}" aria-pressed="${draw.sel === id}"><span>${esc(name(id))}</span><span>${lvl(id)}</span></button>`).join("")}${t.length === 1 ? `<span class="wild">plus a wildcard each game</span>` : ""}<span class="muted">Strength ${(t.reduce((x, id) => x + lvl(id), 0) + (t.length === 1 ? avg : 0)).toFixed(t.length === 1 ? 1 : 0)}</span></div>`).join("")}</div></section>
    <section class="card"><h2 style="margin:0">Timing</h2><p><b>${clockTime(s.starts_at)} to ${clockTime(addMin(s.starts_at, total))}</b>, ${hours(total)} of the ${hours(draw.duration)} booked.</p>
    <p class="${spare < 0 ? "err" : ""}">${spare < 0 ? `Runs ${hours(-spare)} over. Play the others fewer times, shorten the rounds or drop the knockouts.` : spare ? `${hours(spare)} spare.` : "Fills the booking exactly."}</p>
    <ul class="plain"><li>Round robin: ${draw.games.length} games in ${r} rounds, ${hours(r * draw.minutes)}</li><li>Each pair plays every other pair ${times(draw.used)}, so ${each} games each</li>${koR ? `<li>Knockouts: ${hours(koR * draw.minutes)}</li>` : ""}</ul>
    <button class="go" data-do="publish">Publish teams to everyone</button></section>`;
  }
  return h;
}

/* ---------- dialogs ---------- */
function openSheet(html) { sheet.innerHTML = html; if (!sheet.open) sheet.showModal(); }
const closeBtn = `<button type="button" data-do="close">Cancel</button>`;
function scoreSheet(m) {
  const s = D.S[m.session_id], r = (t, id, v) => `<label class="score"><span>${lineup(s, t, m.wildcard)}</span><input id="${id}" type="number" inputmode="numeric" min="0" max="99" value="${v == null ? "" : v}" aria-label="Score"></label>`;
  const solo = [m.team_a, m.team_b].some(t => s.teams[t].players.length === 1);
  openSheet(`<form data-form="score" data-m="${m.id}" data-was="${m.sa}:${m.sb}" novalidate><h2 style="margin:0">Enter score</h2>${r(m.team_a, "s-a", m.sa)}${r(m.team_b, "s-b", m.sb)}<p class="err" id="s-err" role="alert"></p>
    <div class="row"><button class="go">Save score</button>${closeBtn}${m.sa != null ? `<button type="button" class="warn" data-do="clearscore" data-m="${m.id}">Clear</button>` : ""}</div>${solo && canDraws() ? `<button type="button" data-do="wild" data-m="${m.id}">Change wildcard player</button>` : ""}</form>`);
}
function wildSheet(m, pick) {
  const s = D.S[m.session_id], inMatch = new Set([m.team_a, m.team_b].flatMap(t => s.teams[t].players));
  const busy = new Set(m.stage === "rr" ? matchesOf(s).filter(x => x.stage === "rr" && x.round === m.round && x.id !== m.id).flatMap(x => s.teams[x.team_a].players.concat(s.teams[x.team_b].players)) : []);
  const free = D.players.filter(p => !inMatch.has(p.id) && !busy.has(p.id) && (p.active || p.is_guest || att(s, p.id) === "in")), team = new Set(s.teams.flatMap(t => t.players));
  const group = (label, ps) => ps.length ? `<optgroup label="${label}">${ps.map(p => `<option value="${p.id}"${p.id === (pick || m.wildcard) ? " selected" : ""}>${esc(p.name)} (${p.level})</option>`).join("")}</optgroup>` : "";
  openSheet(`<form data-form="wild" data-m="${m.id}"><h2 style="margin:0">Wildcard player</h2><p class="muted">Partners ${esc(s.teams[[m.team_a, m.team_b].find(t => s.teams[t].players.length === 1)].players.map(name).join(""))}.</p>
    <label>Who plays<select id="w-who">${group("External players", free.filter(p => p.is_guest))}${group(m.stage === "rr" ? "Resting this round" : "In another team", free.filter(p => !p.is_guest && team.has(p.id)))}${group("Not in a team tonight", free.filter(p => !p.is_guest && !team.has(p.id)))}</select></label>
    <label class="role"><input type="checkbox" id="w-rest" ${pick ? "checked" : ""}><span>Every game left tonight<small>Including the knockouts. Games where they're already on court keep their current wildcard.</small></span></label>
    <p class="err" role="alert"></p><div class="row"><button class="go">Save wildcard</button>${closeBtn}<button type="button" data-do="guest" data-s="${s.id}" data-m="${m.id}">Add external player</button></div></form>`);
}
function guestSheet(sid, mid) {
  const s = D.S[sid], past = D.players.filter(p => p.is_guest && att(s, p.id) !== "in");
  openSheet(`<form data-form="guest" data-s="${sid}" data-m="${mid || ""}" novalidate><h2 style="margin:0">Add external player</h2><p class="muted">For ${esc(s.name)}. They count as in, can be drawn into a team or used as the wildcard, and can be charged.</p>
    <label>Name<input id="g-name" maxlength="40" list="g-past" autocomplete="off"></label><datalist id="g-past">${past.map(p => `<option value="${esc(p.name)}">`).join("")}</datalist>
    <label>Rating<select id="g-level">${L.LEVELS.map((n, i) => `<option value="${i + 1}"${i === 2 ? " selected" : ""}>${i + 1} ${n}</option>`).join("")}</select></label>
    <p class="err" role="alert"></p><div class="row"><button class="go">Add player</button>${closeBtn}</div></form>`);
}
// Attendance set by an organiser. Each tick saves straight away.
function whosInSheet(s) {
  const team = new Set(s.teams.flatMap(t => t.players)), ps = D.players.filter(p => p.active || att(s, p.id) || team.has(p.id));
  openSheet(`<div class="form"><h2 style="margin:0">Who's in</h2><p class="muted">Tick anyone who is coming, even if they haven't replied. Ticked players go into the draw and the money list.</p>
    <fieldset>${ps.map(p => `<label class="tick"><input type="checkbox" data-in="${p.id}" data-s="${s.id}" ${att(s, p.id) === "in" ? "checked" : ""} ${team.has(p.id) ? "disabled" : ""}><span>${esc(p.name)}${att(s, p.id) === "out" ? "<small>said out</small>" : p.is_guest ? "<small>external</small>" : ""}</span></label>`).join("")}</fieldset>
    ${team.size ? `<p class="muted">Players in a team always count as in.</p>` : ""}<div class="row"><button class="go" data-do="close">Done</button></div></div>`);
}
function nextNight() {   // same weekday as the last night, at least tomorrow
  const last = D.sessions[0], d = new Date(), want = last ? new Date(last.starts_at).getDay() : 2;
  do d.setDate(d.getDate() + 1); while (d.getDay() !== want);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T19:00`;
}
const localInput = iso => { const d = new Date(iso), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
function nightSheet(s) {
  const gp = D.sessions.map(x => +(x.name.match(/Grand Prix (\d+)/) || [0, 0])[1]), no = Math.max(0, ...gp) + 1;
  openSheet(`<form data-form="night" data-s="${s ? s.id : ""}"><h2 style="margin:0">${s ? "Edit night" : "Add a night"}</h2>
    <label>Name<input id="n-name" maxlength="60" required value="${esc(s ? s.name : "Shuttle Night Grand Prix " + no)}"></label>
    <label>Date and time<input id="n-at" type="datetime-local" required value="${s ? localInput(s.starts_at) : nextNight()}"></label>
    <label>Night length<select id="n-length">${lengthOptions(s ? s.duration : (D.sessions[0] || {}).duration || 120).map(([v, t]) => `<option value="${v}"${v === (s ? s.duration : (D.sessions[0] || {}).duration || 120) ? " selected" : ""}>${t}</option>`).join("")}</select></label>
    <label>Venue, optional<input id="n-venue" maxlength="120" value="${esc(s ? s.venue : (D.sessions[0] || {}).venue || "")}"></label>
    <div class="row"><button class="go">Save night</button>${closeBtn}${s ? `<button type="button" class="warn" data-do="delnight" data-s="${s.id}">Delete</button>` : ""}</div></form>`);
}
function playerSheet(p) {
  openSheet(`<form data-form="player" data-p="${p ? p.id : ""}"><h2 style="margin:0">${p ? "Edit player" : "Add player"}</h2><label>Name<input id="p-name" maxlength="40" required value="${esc(p ? p.name : "")}"></label>
    <label>Rating<select id="p-level">${L.LEVELS.map((n, i) => `<option value="${i + 1}"${(p ? p.level : 3) === i + 1 ? " selected" : ""}>${i + 1} ${n}</option>`).join("")}</select></label>
    <label style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="p-active" ${!p || p.active ? "checked" : ""}>Playing at the moment</label>
    <label style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="p-guest" ${p && p.is_guest ? "checked" : ""}>External player, only here for some nights</label>
    <div class="row"><button class="go">Save player</button>${closeBtn}</div></form>`);
}
function confirmSheet(title, text, yes, fn) {
  openSheet(`<div class="form"><h2 style="margin:0">${title}</h2><p>${text}</p><div class="row"><button class="go" id="yes">${yes}</button>${closeBtn}</div></div>`);
  $("yes").onclick = e => { e.target.disabled = true; sheet.close(); fn(); };
}
async function copySheet(title, text) {
  openSheet(`<div class="form"><h2 style="margin:0">${title}</h2><textarea id="txt" readonly aria-label="${title}"></textarea><div class="row"><button class="go" data-do="copy">Copy</button><a class="btn" id="wa" target="_blank" rel="noopener">Open WhatsApp</a><button data-do="close">Close</button></div></div>`);
  $("txt").value = text; $("wa").href = "https://wa.me/?text=" + encodeURIComponent(text);
}
const appUrl = () => location.origin + location.pathname;

/* ---------- round clock, on this phone ---------- */
let clock = { end: 0, left: null };
try { clock = JSON.parse(localStorage.getItem("shuttle-clock")) || clock; } catch (e) { /* storage off */ }
const keepClock = () => { try { localStorage.setItem("shuttle-clock", JSON.stringify(clock)); } catch (e) { /* storage off */ } };
const liveNight = () => D && D.sessions && D.sessions.find(s => s.status === "live");
function tick() {
  const el = $("clock"), s = liveNight();
  if (!el || !s) return;
  const left = clock.end ? Math.round((clock.end - Date.now()) / 1000) : clock.left == null ? s.minutes * 60 : clock.left, a = Math.abs(left);
  el.textContent = (left < 0 ? "+" : "") + Math.floor(a / 60) + ":" + String(a % 60).padStart(2, "0");
  el.classList.toggle("over", left <= 0);
  $("clockbtn").textContent = clock.end ? "Pause" : clock.left == null ? "Start round clock" : "Resume";
}
setInterval(tick, 500);

/* ---------- render ---------- */
let lastHtml = "", lastRoute = "";
function render() {
  const route = location.hash.slice(1) || "night", tabs = $("tabs");
  let h;
  if (recovering && user) { tabs.hidden = true; h = passwordForm("Choose a new password"); }
  else if (!user) { tabs.hidden = true; h = authView(); }
  else if (!D) { tabs.hidden = true; h = `<p class="muted pad">Loading...</p>`; }
  else if (D.me.status !== "approved") { tabs.hidden = true; h = waitingView(); }
  else if (needsName()) { tabs.hidden = true; h = confirmNameView(); }
  else {
    const id = route.replace(/^[a-z]+-/, ""), pend = D.profiles.filter(p => p.status === "pending").length;
    let tab = "night";
    if (route === "players" || route.startsWith("player-")) { tab = "players"; h = D.P[id] ? playerView(D.P[id]) : playersView(); }
    else if (route === "history") { tab = "history"; const d = D.sessions.filter(s => s.status === "done"); h = `<h1>History</h1>${d.length ? nightList(d) : `<p class="muted">Finished nights appear here.</p>`}`; }
    else if (route.startsWith("night-") && D.S[id]) { tab = D.S[id].status === "done" ? "history" : "night"; h = nightView(D.S[id]); if (D.S[id].status !== "open" && !D.loaded.has(id)) later(); }
    else if (route === "me") { tab = "me"; h = meView(); }
    else if ((route === "money" || route.startsWith("money-")) && canMoney()) { tab = canNights() || canDraws() ? "manage" : "money"; h = D.P[id] ? moneyPlayer(D.P[id]) : moneyView(); }
    else if (route === "activity" && owner()) { tab = "manage"; h = activityView(); }
    else if (route === "manage" && (canNights() || canDraws())) { tab = "manage"; h = manageView(); }
    else if (route.startsWith("draw-") && canDraws() && D.S[id] && D.S[id].status !== "done") h = drawView(D.S[id]);
    else h = homeView();
    tabs.hidden = false;
    tabs.innerHTML = [["night", "Night"], ["players", "Players"], ["history", "History"], ["me", "Me"], ...(canNights() || canDraws() ? [["manage", "Manage"]] : canMoney() ? [["money", "Money"]] : [])]
      .map(([k, t]) => `<a href="#${k}"${k === tab ? ' aria-current="page"' : ""}>${t}${k === "manage" && pend ? `<b>${pend}</b>` : ""}</a>`).join("");
  }
  if (h !== lastHtml) {   // keep half-typed fields and focus when a live update arrives
    const keep = route === lastRoute && user ? [...view.querySelectorAll("input[id]:not([type=checkbox]),select[id^=link-]")].map(e => [e.id, e.value]) : [], f = document.activeElement && document.activeElement.id;
    view.innerHTML = h; lastHtml = h;
    keep.forEach(([i, v]) => { const e = $(i); if (e && (e.tagName !== "SELECT" || [...e.options].some(o => o.value === v))) e.value = v; });
    if (f && $(f)) $(f).focus({ preventScroll: true });
  }
  if (route !== lastRoute) { scrollTo(0, 0); lastRoute = route; }
  tick();
}
window.addEventListener("hashchange", () => { if (sheet.open) sheet.close(); render(); if (user) refresh(); });

/* ---------- actions ---------- */
const DO = {
  reload: () => refresh(),
  mode: b => { if (b.dataset.v === "forgot") return toast("Ask the organiser to reset your login, then sign up again."); authMode = b.dataset.v; authNote = ""; render(); },
  signout: async () => { await sb.auth.signOut({ scope: "local" }); },
  itsme: b => act(() => sb.rpc("confirm_name", { p_is_me: true, p_name: null }), "Thanks, you're all set", b),
  notme: b => { notMe = !!b.dataset.v; render(); },
  password: () => openSheet(passwordForm("Change password").replace('class="card" ', "")),
  close: () => sheet.close(),
  att: b => { const on = b.getAttribute("aria-pressed") === "true"; return act(() => sb.rpc("set_attendance", { p_session: b.dataset.s, p_status: on ? null : b.dataset.v }), on ? "Reply removed" : b.dataset.v === "in" ? "You're in" : "Marked out", b); },
  score: b => scoreSheet(D.matches.find(m => m.id === b.dataset.m)),
  clearscore: async b => { if (await act(() => sb.rpc("set_score", { p_match: b.dataset.m, p_a: null, p_b: null }), "Score cleared", b)) sheet.close(); },
  clock: () => {
    if (clock.end) clock = { end: 0, left: Math.round((clock.end - Date.now()) / 1000) };
    else clock = { end: Date.now() + (clock.left == null ? liveNight().minutes * 60 : clock.left) * 1000, left: null };
    keepClock(); tick();
  },
  clockreset: () => { clock = { end: 0, left: null }; keepClock(); tick(); },
  newnight: () => nightSheet(), editnight: b => nightSheet(D.S[b.dataset.s]),
  delnight: b => confirmSheet("Delete this night?", "Everyone's replies for it go too. This can't be undone.", "Delete night", () => act(() => sb.from("sessions").delete().eq("id", b.dataset.s), "Night deleted")),
  newplayer: () => playerSheet(), editplayer: b => playerSheet(D.P[b.dataset.p]),
  approve: b => act(() => sb.rpc("review_member", { p_user: b.dataset.u, p_approve: true, p_player: $("link-" + b.dataset.u).value || null }), "Approved", b),
  block: b => act(() => sb.rpc("review_member", { p_user: b.dataset.u, p_approve: false, p_player: null }), "Declined", b),
  member: b => {
    const p = D.P[b.dataset.p], u = D.profiles.find(x => x.player_id === p.id);
    openSheet(`<form data-form="perms" data-p="${p.id}"><h2 style="margin:0">${esc(p.name)}</h2><p class="muted">${u ? esc(u.email) : "Not signed up yet. These start working once they join and you approve them."}</p>
      ${PERMS.map(([k, t, d]) => `<label class="role"><input type="checkbox" id="r-${k}" ${p[k] ? "checked" : ""}><span>${t}<small>${d}</small></span></label>`).join("")}
      <div class="row"><button class="go">Save</button>${closeBtn}${u ? `<button type="button" class="warn" id="m-rm">Remove access</button>` : ""}</div></form>`);
    if (u) $("m-rm").onclick = () => confirmSheet(`Remove access for ${esc(p.name)}?`, "They can no longer open the app, and their permissions are turned off. Their results stay. You can approve them again later.", "Remove access", () => act(async () => {
      ok(await sb.rpc("set_permissions", { p_player: p.id, p_nights: false, p_draws: false, p_money: false }));
      return sb.rpc("review_member", { p_user: u.user_id, p_approve: false, p_player: null });
    }, "Access removed"));
  },
  whosin: b => whosInSheet(D.S[b.dataset.s]), guest: b => guestSheet(b.dataset.s, b.dataset.m), wild: b => wildSheet(D.matches.find(m => m.id === b.dataset.m)),
  charge: b => chargeSheet(b.dataset.p), pay: b => paySheet(D.P[b.dataset.p]),
  rmmoney: b => { const m = D.money.find(x => x.id === b.dataset.id); confirmSheet("Remove this entry?", `${esc(m.note || m.kind)}, ${dollars(m.cents)}. It stops counting but stays listed as removed.`, "Remove entry", () => act(() => sb.rpc("remove_money", { p_id: m.id }), "Entry removed")); },
  chase: () => copySheet("WhatsApp reminder", `*MONEY OWING* 🏸\n\n${D.players.map(p => [p.name, owes(p.id)]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).map(x => `${x[0]}: ${dollars(x[1])}`).join("\n")}\n\nPlease pay ${payTo()}. See what it's for in the app:\n${appUrl()}`),
  shuffle: () => { shuffleDraw(); render(); },
  swap: b => {
    const id = b.dataset.p;
    if (!draw.sel) draw.sel = id;
    else if (draw.sel === id) draw.sel = null;
    else { const a = draw.sel; draw.teams = draw.teams.map(t => t.map(x => x === a ? id : x === id ? a : x)); draw.sel = null; plan(); }
    render();
  },
  publish: b => {
    const s = D.S[draw.id], scored = matchesOf(s).some(m => m.sa != null);
    const go = async replace => {
      const d = draw, ko = knock(), teams = d.teams.map((players, i) => ({ name: L.NAMES[i], color: L.COLORS[i], players }));
      if (await act(() => sb.rpc("save_draw", { p_session: d.id, p_teams: teams, p_matches: d.games, p_courts: d.courts, p_points: d.points, p_minutes: d.minutes, p_knockout: ko, p_replace: replace, p_duration: d.duration }), "Teams published", b)) { draw = null; location.hash = "night-" + d.id; }
    };
    scored ? confirmSheet("Erase tonight's scores?", "Publishing a new draw deletes every score entered so far. This can't be undone.", "Erase and publish", () => go(true)) : go(false);
  },
  finish: b => {
    const left = matchesOf(D.S[b.dataset.s]).filter(m => m.sa == null).length;
    confirmSheet("Finish the night?", left ? `${left} game${left > 1 ? "s have" : " has"} no score. Placings will use the scores entered so far.` : "Scores lock and the result goes into everyone's history.", "Finish night", () => act(() => sb.rpc("set_night_status", { p_session: b.dataset.s, p_status: "done" }), "Night finished"));
  },
  reopen: b => act(() => sb.rpc("set_night_status", { p_session: b.dataset.s, p_status: "live" }), "Reopened. Finish it again when scores are right.", b),
  undraw: b => act(() => sb.rpc("set_night_status", { p_session: b.dataset.s, p_status: "open" }), "Draw cancelled", b),
  results: b => { const s = D.S[b.dataset.s]; copySheet("Results for WhatsApp", L.resultsText(s, matchesOf(s), D.players, name, day(s.starts_at))); },
  invite: b => { const s = D.S[b.dataset.s], n = D.players.filter(p => att(s, p.id) === "in").map(p => p.name);
    copySheet("WhatsApp reminder", `*${s.name.toUpperCase()}* 🏸\n${day(s.starts_at)}, ${clockTime(s.starts_at)} to ${clockTime(addMin(s.starts_at, s.duration))}${s.venue ? " at " + s.venue : ""}\n\n${n.length ? `In so far (${n.length}): ${n.join(", ")}\n\n` : ""}Are you in? Reply here:\n${appUrl()}`); },
  sharelink: () => copySheet("App link for WhatsApp", `Shuttle Night now has an app. Say if you're in, see the teams, enter scores and check your record.\n\nSign up with the name we all know you by, and I'll approve you:\n${appUrl()}`),
  copy: async () => { const t = $("txt"); try { await navigator.clipboard.writeText(t.value); toast("Copied"); } catch (e) { t.focus(); t.select(); toast("Press copy on the selected text"); } }
};
document.addEventListener("click", e => {
  const b = e.target.closest("[data-do]");
  if (b && DO[b.dataset.do]) Promise.resolve(DO[b.dataset.do](b)).catch(x => toast(message(x)));
});
document.addEventListener("change", e => {
  const d = e.target.dataset;
  if (d.in) {
    const box = e.target, on = box.checked; box.disabled = true;
    act(() => sb.rpc("set_attendance", { p_session: d.s, p_status: on ? "in" : null, p_player: d.in })).then(good => {
      box.disabled = false; if (!good) box.checked = !on;
      if (good && draw && draw.id === d.s && !draw.teams) { on ? draw.pick.add(d.in) : draw.pick.delete(d.in); render(); }
    });
  }
  else if (e.target.id === "c-night") { chargeNight(); chargeSum(); }
  else if (d.who || e.target.id === "c-how") chargeSum();
  else if (d.pick) { e.target.checked ? draw.pick.add(d.pick) : draw.pick.delete(d.pick); draw.teams = draw.games = null; render(); }
  else if (d.set) { draw[d.set] = d.set === "ko" ? e.target.value : +e.target.value; plan(); render(); }
});
document.addEventListener("input", e => { if (e.target.id === "c-amt") chargeSum(); const x = sheet.open && sheet.querySelector(".err"); if (x) x.textContent = ""; });
const FORMS = {
  async guest(f) {
    const n = $("g-name").value.trim(), sid = f.dataset.s;
    if (!n) throw new Error("Enter their name.");
    ok(await sb.rpc("add_guest", { p_session: sid, p_name: n, p_level: +$("g-level").value }));
    await load().catch(() => {});
    const p = D.players.find(x => x.name.toLowerCase() === n.toLowerCase());
    if (p && draw && draw.id === sid) { draw.pick.add(p.id); draw.teams = draw.games = null; }
    toast(`${n} added`); render();
    const m = f.dataset.m && D.matches.find(x => x.id === f.dataset.m);
    m && p ? wildSheet(m, p.id) : sheet.close();
  },
  async wild(f) {
    ok(await sb.rpc("set_wildcard", { p_match: f.dataset.m, p_player: $("w-who").value, p_rest: $("w-rest").checked }));
    sheet.close(); toast("Wildcard saved"); refresh();
  },
  async perms(f) {
    ok(await sb.rpc("set_permissions", { p_player: f.dataset.p, p_nights: $("r-can_nights").checked, p_draws: $("r-can_draws").checked, p_money: $("r-can_money").checked }));
    sheet.close(); toast("Permissions saved"); refresh();
  },
  async charge() {
    const { who, each } = chargeParts();
    if (!each) throw new Error("Enter an amount, like 12.50.");
    if (!who.length) throw new Error("Tick at least one player.");
    ok(await sb.rpc("add_money", { p_kind: "charge", p_players: who, p_cents: each, p_note: $("c-note").value }));
    sheet.close(); toast(`${dollars(each)} added to ${who.length} player${who.length > 1 ? "s" : ""}`); refresh();
  },
  async pay(f) {
    const c = cents($("y-amt").value);
    if (!c) throw new Error("Enter an amount, like 12.50.");
    ok(await sb.rpc("add_money", { p_kind: "payment", p_players: [f.dataset.p], p_cents: c, p_note: $("y-note").value }));
    sheet.close(); toast("Payment saved"); refresh();
  },
  async auth() {
    const v = id => $(id) ? $(id).value.trim() : "", email = v("a-email"), err = t => { $("a-err").textContent = t; };
    if (!email) return err("Enter your email.");
    if (authMode === "reset") { ok(await sb.auth.resetPasswordForEmail(email, { redirectTo: appUrl() })); return toast("If that email has an account, a reset link is on its way."); }
    const password = $("a-pass").value;
    if (authMode === "up") {
      if (!v("a-name")) return err("Enter your name.");
      if (password.length < 8) return err("Use at least 8 characters for the password.");
      const d = ok(await sb.auth.signUp({ email, password, options: { data: { name: v("a-name") }, emailRedirectTo: appUrl() } }));
      if (!d.session) { authMode = "in"; authNote = `We sent a link to ${email}. Open it to confirm your email, then sign in here. It can land in junk.`; render(); scrollTo(0, 0); }
    } else ok(await sb.auth.signInWithPassword({ email, password }));
  },
  async notme() {
    const n = $("nm-name").value.trim();
    if (!n) throw new Error("Enter your name.");
    ok(await sb.rpc("confirm_name", { p_is_me: false, p_name: n })); notMe = false; toast("Sent to the organiser"); refresh();
  },
  async password() {
    const p = $("np").value;
    if (p.length < 8) return toast("Use at least 8 characters.");
    ok(await sb.auth.updateUser({ password: p })); recovering = false; if (sheet.open) sheet.close(); toast("Password changed"); refresh();
  },
  async score(f) {
    const a = $("s-a").value, b = $("s-b").value, err = t => { $("s-err").textContent = t; };
    if (a === "" || b === "") return err("Enter both scores.");
    if (![a, b].every(x => /^\d{1,2}$/.test(x))) return err("Scores must be whole numbers from 0 to 99.");
    if (+a === +b) return err("A game can't end level.");
    const now = ok(await sb.from("matches").select("*").eq("id", f.dataset.m))[0];
    if (now && `${now.sa}:${now.sb}` !== f.dataset.was && !f.dataset.sure) { f.dataset.sure = 1; return err(`Someone just saved ${now.sa == null ? "a change" : `${now.sa}-${now.sb}`} for this game. Save again to replace it.`); }
    ok(await sb.rpc("set_score", { p_match: f.dataset.m, p_a: +a, p_b: +b }));
    sheet.close(); toast("Score saved"); refresh();
  },
  async night(f) {
    const row = { name: $("n-name").value.trim(), starts_at: new Date($("n-at").value).toISOString(), venue: $("n-venue").value.trim(), duration: +$("n-length").value };
    ok(f.dataset.s ? await sb.from("sessions").update(row).eq("id", f.dataset.s) : await sb.from("sessions").insert(row));
    sheet.close(); toast("Night saved"); location.hash = "night"; refresh();
  },
  async player(f) {
    const row = { name: $("p-name").value.trim(), level: +$("p-level").value, active: $("p-active").checked && !$("p-guest").checked, is_guest: $("p-guest").checked };
    const r = f.dataset.p ? await sb.from("players").update(row).eq("id", f.dataset.p) : await sb.from("players").insert(row);
    if (r.error && r.error.code === "23505") return toast("There's already a player with that name.");
    ok(r); sheet.close(); toast("Player saved"); refresh();
  }
};
document.addEventListener("submit", async e => {
  e.preventDefault();
  const f = e.target, b = f.querySelector("button.go");
  if (b.disabled) return;
  b.disabled = true;
  try { await FORMS[f.dataset.form](f); }
  catch (x) { const t = message(x), el = f.querySelector(".err"); el ? el.textContent = t : toast(t); }
  finally { b.disabled = false; }
});

/* ---------- new versions ---------- */
// An app left open keeps its old code. Compare the version in index.html on return and every 5 minutes, and reload when nothing is half done.
const version = t => (t.match(/app\.js\?v=([\w-]+)/) || [])[1], running = version([...document.scripts].map(x => x.src).join(" "));
async function checkVersion() {
  if (document.hidden) return;
  try {
    const r = await fetch("./?check=" + Date.now(), { cache: "no-store" }), next = r.ok && version(await r.text());
    const typing = [...view.querySelectorAll("input:not([type=checkbox])")].some(e => e.value);
    if (!next || next === running || sheet.open || (draw && draw.teams) || typing) return;
    if (sessionStorage.getItem("shuttle-version") === next) return;   // one try per version, never a loop
    sessionStorage.setItem("shuttle-version", next);
    location.reload();
  } catch (e) { /* offline or storage off: try again later */ }
}
document.addEventListener("visibilitychange", checkVersion);
setInterval(checkVersion, 300000);

/* ---------- start ---------- */
sb.auth.onAuthStateChange((event, session) => {
  if (event === "PASSWORD_RECOVERY") recovering = true;
  const next = session ? session.user : null, changed = (next && next.id) !== (user && user.id);
  user = next;
  if (!user) { D = null; draw = null; lastRoute = ""; if (channel) { sb.removeChannel(channel); channel = null; } if (sheet.open) sheet.close(); render(); return; }
  if (changed || event === "PASSWORD_RECOVERY") { D = null; render(); setTimeout(() => { listen(); refresh(); }, 0); }  // the library asks for no calls inside this callback
});
})();
