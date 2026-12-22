// Fielder — « modérateur des saisies » : repère les saisies de score douteuses.
// Usage : node scripts/moderation.mjs <saisies.json> <dossier d/ des matchs> <sortie.json>
//   - saisies.json : résultat de la fonction Supabase fielder_moderation() (voir supabase/moderation.sql)
//   - d/*.json     : fichiers de matchs publiés par le bot (horaires, stades, résultats officiels)
// Le modérateur ne fait que SIGNALER : il ne supprime rien, ne bloque personne. Hugo tranche.
// Sortie : un résumé + une liste d'alertes, chiffré ensuite dans status.json (jamais publié en clair).

import fs from 'node:fs';
import path from 'node:path';

const [, , EVENTS = 'moderation.json', DIR = 'out/data/d', OUT = 'moderation-out.json'] = process.argv;

// ---------- Réglages des règles
const NEED = 2;                 // supporters pour confirmer un but (même règle que l'app, live.js)
const SAME_GOAL = 10, OLD_SAME_GOAL = 5;
// L'app n'ouvre la saisie que pendant le match : du coup d'envoi à +115 min (api.js, statusFrom),
// fermée si l'horaire est inconnu ou le match reporté (app v0.84 et base). Une saisie en dehors = app contournée
// (appel direct à la base, horloge du téléphone modifiée…). Petite marge pour les horloges décalées.
const BEFORE_KO_MIN = 10;      // même marge que la base (windows.sql : −10 min)
const AFTER_KO_MIN = 125;
// (horaire inconnu ou match reporté : saisie fermée, voir R2)
const FAR_KM = 3;               // deux stades à plus de 3 km…
const SAME_TIME_MIN = 45;       // … avec des saisies à moins de 45 min d'écart = impossible d'être aux deux
const SOLO_GOALS = 3;           // buts jamais confirmés par personne d'autre
const BURST_EVENTS = 12;        // saisies d'un même téléphone sur un même match
const MANY_UNDOS = 4;           // corrections d'un même téléphone sur un même match
const PAIR_GOALS = 3;           // deux téléphones qui se confirment toujours entre eux…
const PAIR_MATCHES = 2;         // … sur au moins 2 matchs, sans personne d'autre
const MAX_GOALS_TEAM = 9;       // score confirmé à partir duquel on vérifie

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const short = (u) => String(u || '').slice(0, 8);
const km = (a1, o1, a2, o2) => {
  const R = 6371, r = Math.PI / 180;
  const x = Math.sin(((a2 - a1) * r) / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(((o2 - o1) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
const hm = (iso) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

// ---------- Score à partir des saisies : copie de aggregate() de l'app (C:\Dev\fielder\live.js), à garder identique
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
function aggregate(events) {
  const sorted = events.slice().sort((a, b) => (new Date(a.created_at) - new Date(b.created_at)) || (a.id - b.id));
  const goals = [];
  const near = (g, minute, gap) => Math.abs(median(g.minutes) - minute) <= gap;
  for (const e of sorted) {
    const active = goals.filter((x) => !x.removed && x.team === e.team);
    if (e.kind === 'goal') {
      const g = e.seq
        ? active.find((x) => x.seq === e.seq && !x.users.has(e.user_id) && near(x, e.minute, SAME_GOAL))
        : active.find((x) => !x.users.has(e.user_id) && near(x, e.minute, OLD_SAME_GOAL));
      if (g) { g.users.add(e.user_id); g.minutes.push(e.minute); }
      else {
        const seq = e.seq || (Math.max(0, ...active.map((x) => x.seq)) + 1);
        goals.push({ team: e.team, seq, users: new Set([e.user_id]), minutes: [e.minute], undo: new Set(), removed: false });
      }
    } else {
      const byMinute = active.slice().sort((x, y) => median(x.minutes) - median(y.minutes));
      const target = (e.seq && active.find((x) => x.seq === e.seq)) || byMinute[byMinute.length - 1];
      if (!target) continue;
      if (target.users.size === 1 && target.users.has(e.user_id)) { target.removed = true; continue; }
      target.undo.add(e.user_id);
      if (target.undo.size >= NEED) target.removed = true;
    }
  }
  return goals;
}

// ---------- Données
const events = readJson(EVENTS, []);
const matches = {};
if (fs.existsSync(DIR)) for (const f of fs.readdirSync(DIR)) {
  if (!f.endsWith('.json')) continue;
  for (const m of readJson(path.join(DIR, f), { matches: [] }).matches || []) matches[String(m.id)] = m;
}
const label = (id) => { const m = matches[id]; return m ? `${m.h[1]} – ${m.a[1]} (${m.lvl})` : `match ${id}`; };

const alerts = [];
const add = (niveau, regle, detail, extra = {}) => alerts.push({ niveau, regle, detail, ...extra });

const byMatch = {};
const byUser = {};
for (const e of events) {
  e.match_id = String(e.match_id);
  (byMatch[e.match_id] ||= []).push(e);
  (byUser[e.user_id] ||= []).push(e);
}

// R1 — un même téléphone sur deux stades éloignés en même temps (impossible d'être au stade des deux)
for (const [u, list] of Object.entries(byUser)) {
  const seen = new Set();
  const withVenue = list.filter((e) => matches[e.match_id]?.v);
  for (const a of withVenue) for (const b of withVenue) {
    if (a.match_id >= b.match_id) continue;
    const key = `${a.match_id}|${b.match_id}`;
    if (seen.has(key)) continue;
    const va = matches[a.match_id].v, vb = matches[b.match_id].v;
    const dist = km(va[4], va[5], vb[4], vb[5]);
    const gap = Math.abs(new Date(a.created_at) - new Date(b.created_at)) / 60e3;
    if (dist > FAR_KM && gap < SAME_TIME_MIN) {
      seen.add(key);
      add('fort', 'deux stades en même temps',
        `Le téléphone ${short(u)} a saisi sur ${label(a.match_id)} et ${label(b.match_id)}, à ${Math.round(dist)} km l'un de l'autre, à ${Math.round(gap)} min d'écart.`,
        { telephone: short(u), matchs: [a.match_id, b.match_id] });
    }
  }
}

// R2 — saisies en dehors de la fenêtre où l'app autorise la saisie
for (const [mid, list] of Object.entries(byMatch)) {
  const m = matches[mid];
  if (!m) continue;
  // depuis l'app v0.84 et la base : saisie fermée si l'horaire est inconnu ou le match reporté
  const faux = m.st === 'termine' && !m.ko && m.hs === 0 && m.as === 0;
  if (!m.ko || m.st === 'reporte' || m.sp || faux) {
    for (const u of [...new Set(list.map((e) => e.user_id))]) {
      const mine = list.filter((e) => e.user_id === u);
      add('moyen', 'match sans horaire ou reporté',
        `${mine.length} saisie(s) du téléphone ${short(u)} sur ${label(mid)}, un match ${m.ko ? 'reporté' : 'sans horaire publié'} où la saisie est fermée (première le ${hm(mine[0].created_at)}). Ancienne version de l'app, ou app contournée.`,
        { telephone: short(u), matchs: [mid] });
    }
    continue;
  }
  const ko = m.ko;
  const t0 = new Date(ko).getTime();
  const out = list.filter((e) => { const d = (new Date(e.created_at) - t0) / 60e3; return d < -BEFORE_KO_MIN || d > AFTER_KO_MIN; });
  const users = [...new Set(out.map((e) => e.user_id))];
  for (const u of users) {
    const mine = out.filter((e) => e.user_id === u);
    add('fort', 'saisie en dehors du match',
      `${mine.length} saisie(s) du téléphone ${short(u)} sur ${label(mid)} hors de la fenêtre où l'app autorise la saisie (coup d'envoi ${m.ko ? '' : 'supposé '}${hm(ko)}), la première à ${hm(mine[0].created_at)}. L'app a été contournée (appel direct ou horloge du téléphone modifiée).`,
      { telephone: short(u), matchs: [mid] });
  }
}

// R3 — score confirmé différent du résultat officiel, et score confirmé anormal
const solo = {};   // buts jamais confirmés, par téléphone
const pairs = {};  // duos de téléphones qui ont confirmé un but à eux deux seulement
for (const [mid, list] of Object.entries(byMatch)) {
  const goals = aggregate(list);
  const kept = goals.filter((g) => !g.removed);
  const confirmed = [0, 1].map((t) => kept.filter((g) => g.team === t && g.users.size >= NEED).length);
  const m = matches[mid];
  if (m && m.st === 'termine' && m.hs != null && m.as != null && !(!m.ko && m.hs === 0 && m.as === 0) && (confirmed[0] !== m.hs || confirmed[1] !== m.as)) {
    // téléphones qui ont saisi des buts en trop pour une équipe
    const over = [0, 1].filter((t) => confirmed[t] > (t === 0 ? m.hs : m.as));
    const who = [...new Set(kept.filter((g) => over.includes(g.team) && g.users.size >= NEED).flatMap((g) => [...g.users]))].map(short);
    add(over.length ? 'moyen' : 'faible', 'différent du résultat officiel',
      `${label(mid)} : ${confirmed[0]}-${confirmed[1]} confirmé dans Fielder, ${m.hs}-${m.as} officiel.${who.length ? ` Buts en trop confirmés par ${who.join(', ')}.` : ' Il manque des buts (pas forcément une triche).'}`,
      { matchs: [mid] });
  }
  if (Math.max(...confirmed) >= MAX_GOALS_TEAM) {
    add('moyen', 'score anormal', `${label(mid)} : ${confirmed[0]}-${confirmed[1]} confirmé.`, { matchs: [mid] });
  }
  for (const g of kept) {
    if (g.users.size === 1) { const [u] = g.users; (solo[u] ||= new Set()).add(mid); solo[u].n = (solo[u].n || 0) + 1; }
    if (g.users.size === 2) { const k = [...g.users].sort().join('|'); (pairs[k] ||= { goals: 0, matchs: new Set() }); pairs[k].goals++; pairs[k].matchs.add(mid); }
  }
  // R5 — rafales et corrections en série sur un match
  const perUser = {};
  for (const e of list) { const p = (perUser[e.user_id] ||= { n: 0, undo: 0 }); p.n++; if (e.kind === 'undo') p.undo++; }
  for (const [u, p] of Object.entries(perUser)) {
    if (p.n >= BURST_EVENTS) add('faible', 'beaucoup de saisies', `Le téléphone ${short(u)} a fait ${p.n} saisies sur ${label(mid)}.`, { telephone: short(u), matchs: [mid] });
    if (p.undo >= MANY_UNDOS) add('faible', 'corrections en série', `Le téléphone ${short(u)} a fait ${p.undo} corrections sur ${label(mid)}.`, { telephone: short(u), matchs: [mid] });
  }
}

// R4 — buts que personne d'autre n'a jamais confirmés
for (const [u, s] of Object.entries(solo)) {
  if (s.n >= SOLO_GOALS) add('faible', 'buts jamais confirmés',
    `Le téléphone ${short(u)} a saisi ${s.n} buts que personne d'autre n'a confirmés (${s.size} match(s)).`, { telephone: short(u), matchs: [...s] });
}

// R6 — deux téléphones qui se confirment toujours entre eux (une même personne avec deux téléphones ?)
for (const [k, p] of Object.entries(pairs)) {
  if (p.goals >= PAIR_GOALS && p.matchs.size >= PAIR_MATCHES) {
    const [a, b] = k.split('|');
    add('moyen', 'duo qui se confirme toujours',
      `Les téléphones ${short(a)} et ${short(b)} ont confirmé ${p.goals} buts à eux deux seulement, sur ${p.matchs.size} matchs.`,
      { telephone: `${short(a)}+${short(b)}`, matchs: [...p.matchs] });
  }
}

const order = { fort: 0, moyen: 1, faible: 2 };
alerts.sort((a, b) => order[a.niveau] - order[b.niveau]);
const last = events.length ? events.reduce((m, e) => (e.created_at > m ? e.created_at : m), events[0].created_at) : null;
const result = {
  genere_le: new Date().toISOString(),
  periode_heures: 192,
  saisies: events.length,
  matchs: Object.keys(byMatch).length,
  telephones: Object.keys(byUser).length,
  derniere_saisie: last,
  alertes: alerts.slice(0, 40),
  alertes_total: alerts.length,
};
fs.writeFileSync(OUT, JSON.stringify(result));
console.log(`Modération : ${events.length} saisies · ${result.matchs} matchs · ${alerts.length} alerte(s)` +
  (alerts.length ? ` (${alerts.filter((a) => a.niveau === 'fort').length} fortes)` : ''));
