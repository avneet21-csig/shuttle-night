/* Draw, schedule, standings and message text. No page or network code, so it can be tested on its own. */
(function (root) {
"use strict";
const COLORS = ["#1d6b52", "#d2632b", "#3b62b8", "#b0368a", "#8a7a12", "#5a4fb0", "#17838f", "#a3412a"];
const NAMES = ["Smash", "Drop Shot", "Clear", "Net Kill", "Drive", "Lob", "Flick", "Block"];
const LEVELS = ["Beginner", "Social", "Solid", "Strong", "Advanced"];
const MIN = 5, MAX = 16, MAXLAPS = 6;

function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const pairKey = (a, b) => [a, b].sort().join("|");
const average = ps => ps.reduce((s, p) => s + p.level, 0) / ps.length;

// players: [{id, level}], repeats: Set of pairKey from last night. Returns arrays of ids; an odd count leaves one solo team, last.
function drawTeams(players, repeats) {
  const avg = average(players), T = Math.ceil(players.length / 2), found = [];
  for (let k = 0; k < 5000; k++) {
    const o = shuffle(players), teams = [];
    let again = 0;
    for (let i = 0; i < T; i++) {
      const a = o[i * 2], b = o[i * 2 + 1];
      teams.push(b ? [a, b] : [a]);
      if (b && repeats && repeats.has(pairKey(a.id, b.id))) again++;
    }
    const str = teams.map(t => t[0].level + (t[1] ? t[1].level : avg));
    found.push({ teams, cost: Math.max(...str) - Math.min(...str) + again });
  }
  const best = Math.min(...found.map(c => c.cost)), ok = found.filter(c => c.cost <= best + 0.01);
  return ok[Math.floor(Math.random() * ok.length)].teams.map(t => t.map(p => p.id)).sort((a, b) => b.length - a.length);
}

// How many games can run at once. A solo team needs a partner from a resting team, so odd counts keep one team off.
const perRound = (T, courts, odd) => Math.max(1, Math.min(courts, Math.floor((odd ? T - 1 : T) / 2)));

function packLap(games, T, cap, start) {
  let best = null;
  for (let t = 0; t < 300; t++) {
    let rem = shuffle(games), streak = start.slice(), cost = 0;
    const rounds = [];
    while (rem.length) {
      const on = new Set(), round = [];
      const order = rem.map(g => [streak[g[0]] + streak[g[1]] + Math.random() * 0.9, g]).sort((x, y) => x[0] - y[0]);
      for (const [, g] of order) if (round.length < cap && !on.has(g[0]) && !on.has(g[1])) { round.push(g); on.add(g[0]); on.add(g[1]); }
      rem = rem.filter(g => !round.includes(g));
      // streak > 0: rounds played in a row. streak < 0: rounds rested in a row.
      for (let k = 0; k < T; k++) {
        streak[k] = on.has(k) ? Math.max(0, streak[k]) + 1 : Math.min(0, streak[k]) - 1;
        if (streak[k] > 2) cost += 3;
        if (streak[k] < -2) cost += 2;
      }
      rounds.push(round);
    }
    cost += rounds.length * 100;
    if (!best || cost < best.cost) best = { cost, rounds, streak };
  }
  return best;
}

// teams: arrays of ids. Returns [{round, slot, a, b, wildcard}].
function schedule(teams, courts, laps) {
  const T = teams.length, solo = teams.findIndex(t => t.length === 1), cap = perRound(T, courts, solo >= 0);
  const all = [];
  for (let a = 0; a < T; a++) for (let b = a + 1; b < T; b++) all.push([a, b]);
  let rounds = [], streak = Array(T).fill(0);
  for (let l = 0; l < laps; l++) {
    const r = packLap(l % 2 ? all.map(([a, b]) => [b, a]) : all, T, cap, streak);
    rounds = rounds.concat(r.rounds); streak = r.streak;
  }
  const used = {}, out = [];
  rounds.forEach((gs, ri) => {
    const on = new Set(gs.flat());
    gs.forEach(([a, b], slot) => {
      let wildcard = null;
      if (a === solo || b === solo) {
        const pool = shuffle(teams.flatMap((t, i) => on.has(i) ? [] : t)).sort((x, y) => (used[x] || 0) - (used[y] || 0));
        wildcard = pool[0] || null;
        used[wildcard] = (used[wildcard] || 0) + 1;
      }
      out.push({ round: ri + 1, slot, a, b, wildcard });
    });
  });
  return out;
}
// Rounds the knockouts need. They go one at a time on a single court, or when the wildcard partner has to come from the other semi.
function koRounds(ko, T, courts, odd) {
  if (ko === "none") return 0;
  if (ko === "final") return 1;
  return courts === 1 || (odd && T === 4) ? 4 : 2;
}
// Most times every pair can play every other pair inside the booking, at least once.
function fitLaps(T, courts, odd, ko, minutes, duration) {
  const perLap = T * (T - 1) / 2, spare = Math.floor(duration / minutes) - koRounds(ko, T, courts, odd);
  return Math.max(1, Math.min(MAXLAPS, Math.floor(spare * perRound(T, courts, odd) / perLap)));
}
const defaultLaps = T => T <= 4 ? 3 : T === 5 ? 2 : 1;
const countRounds = ms => new Set(ms.map(m => m.round)).size;

// Same order as the database: wins, difference, points, then wins against teams level on all three.
function standings(teamCount, matches) {
  const t = Array.from({ length: teamCount }, (_, team) => ({ team, p: 0, w: 0, l: 0, pf: 0, pa: 0 }));
  const rr = matches.filter(m => m.stage === "rr" && m.sa != null);
  rr.forEach(m => {
    const A = t[m.team_a], B = t[m.team_b];
    A.p++; B.p++; A.pf += m.sa; A.pa += m.sb; B.pf += m.sb; B.pa += m.sa;
    if (m.sa > m.sb) { A.w++; B.l++; } else { B.w++; A.l++; }
  });
  const level = (x, y) => x !== y && x.w === y.w && x.pf === y.pf && x.pa === y.pa;
  t.forEach(x => {
    x.hh = rr.filter(m => {
      const win = m.sa > m.sb ? m.team_a : m.team_b, lose = m.sa > m.sb ? m.team_b : m.team_a;
      return win === x.team && level(x, t[lose]);
    }).length;
  });
  return t.sort((x, y) => y.w - x.w || (y.pf - y.pa) - (x.pf - x.pa) || y.pf - x.pf || y.hh - x.hh || x.team - y.team);
}

const signed = n => (n > 0 ? "+" : "") + n;

// WhatsApp text. name(id) gives a player's name.
function resultsText(s, matches, players, name, when) {
  const who = (i, wc) => {
    const ids = s.teams[i].players;
    return ids.map(name).concat(ids.length === 1 ? [wc ? name(wc) : "wildcards"] : []).join(" & ");
  };
  const score = m => m.sa > m.sb
    ? `${who(m.team_a, m.wildcard)} ${m.sa}-${m.sb} ${who(m.team_b, m.wildcard)}`
    : `${who(m.team_b, m.wildcard)} ${m.sb}-${m.sa} ${who(m.team_a, m.wildcard)}`;
  const done = matches.filter(m => m.sa != null), get = st => done.filter(m => m.stage === st);
  const n = s.teams.reduce((x, t) => x + t.players.length, 0), out = [`*${s.name.toUpperCase()}* 🏸`, `${when} · ${n} players`];
  const pl = s.placings;
  if (pl) {
    out.push("", `🏆 *Champions: ${who(pl[0])}*`);
    if (pl[1] != null) out.push(`🥈 ${who(pl[1])}`);
    if (pl[2] != null) out.push(`🥉 ${who(pl[2])}`);
  }
  if (get("final").length) out.push("", "*Final*", ...get("final").map(score));
  if (get("third").length) out.push("", "*3rd place*", ...get("third").map(score));
  if (get("semi").length) out.push("", "*Semis*", ...get("semi").map(score));
  out.push("", "*Round robin*", ...standings(s.teams.length, matches).map((r, i) => `${i + 1}. ${who(r.team)} ${r.w}-${r.l} (${signed(r.pf - r.pa)})`));
  out.push("", "*Ratings*");
  for (let l = 5; l >= 1; l--) {
    const at = players.filter(p => p.active && p.level === l).map(p => p.name);
    if (at.length) out.push(`Level ${l}: ${at.join(", ")}`);
  }
  return out.join("\n");
}

const api = { COLORS, NAMES, LEVELS, MIN, MAX, pairKey, average, drawTeams, schedule, perRound, koRounds, fitLaps, MAXLAPS, defaultLaps, countRounds, standings, signed, resultsText };
if (typeof module !== "undefined") module.exports = api; else root.Logic = api;
})(this);
