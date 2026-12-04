// Fielder — bot de mise à jour des matchs du GRAND EST (N1, N2, R1–R3, D1–D8, seniors masculins)
// Source : API TheFootData. Tourne sur GitHub Actions toutes les heures.
// Sortie : data/index.json + data/d/<département>.json (lus par l'app)
// Cache interne : data/cache/*.json (réutilisé d'un passage à l'autre)

import fs from 'node:fs/promises';
import path from 'node:path';

const API = 'https://api.thefootdata.com/v1';
const KEY = process.env.TFD_KEY || '';
const OUT = process.argv[2] || 'data';
const SEASON = Number(process.env.SEASON || seasonOf(new Date()));
const WINDOW_DAYS = 14;          // matchs d'aujourd'hui à +14 jours
const KEEP_PAST_DAYS = 3;        // + les résultats des 3 derniers jours (pour repérer les classements à mettre à jour)
const RESERVE = 15;              // requêtes gardées en réserve sur le quota horaire
const MAX_STANDINGS = 350;       // classements rafraîchis au maximum par passage
const MAX_TERRAINS = 500;        // stades cherchés au maximum par passage (le quota limite de toute façon)
const WEEK = 7 * 24 * 3600e3;
const CONCURRENCY = 1;          // l'API limite aussi la vitesse (requêtes par seconde)
const PAUSE_MS = 120;            // petite pause entre deux requêtes

// Ligue du Grand Est (body 62) et ses 10 districts
const LIGUE_BODY = 62;
const DEPTS = ['08', '10', '51', '52', '54', '55', '57', '67', '68', '88'];

function seasonOf(d) { return d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1; }
function parisDate(d) { return new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(d); } // AAAA-MM-JJ
const addDays = (d, n) => new Date(d.getTime() + n * 86400e3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- appels API avec suivi du quota ----------
const stats = { sent: 0, remaining: Infinity, limit: null, stopped: false, logged429: false };
class QuotaStop extends Error {}
async function get(p) {
  if (stats.remaining <= RESERVE) { stats.stopped = true; throw new QuotaStop(); }
  for (let attempt = 0; attempt < 6; attempt++) {
    await sleep(PAUSE_MS);
    const r = await fetch(API + p, { headers: { Accept: 'application/json', ...(KEY ? { 'X-API-Key': KEY } : {}) } });
    stats.sent++;
    const rem = r.headers.get('x-ratelimit-remaining');
    if (rem != null) stats.remaining = Number(rem);
    stats.limit = Number(r.headers.get('x-ratelimit-limit')) || stats.limit;
    if (r.status === 429) {
      // 429 = trop de requêtes : soit le quota horaire est épuisé, soit on va trop vite (limite par seconde)
      const ra = Number(r.headers.get('retry-after')) || 0;
      if (!stats.logged429) { stats.logged429 = true; console.log(`429 sur ${p} · retry-after=${ra}s · reste=${rem} · ${(await r.text()).slice(0, 200)}`); }
      if (ra <= 90 && attempt < 5 && stats.remaining > RESERVE) { await sleep(Math.max(ra, 1) * 1000 + 300); continue; }
      stats.remaining = 0; stats.stopped = true; throw new QuotaStop();
    }
    if (r.status === 404) return null;
    if (r.status >= 500) { if (attempt >= 2) break; await sleep(1500 * (attempt + 1)); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${p}`);
    return r.json();
  }
  throw new Error(`HTTP 5xx ${p}`);
}
async function getAll(p) { // pagination (limit 200)
  const items = [];
  for (let off = 0; off <= 10000; off += 200) {
    const sep = p.includes('?') ? '&' : '?';
    const r = await get(`${p}${sep}limit=200&offset=${off}`);
    if (!r) break;
    items.push(...(r.items || []));
    const total = r.pagination?.total ?? 0;
    if (off + 200 >= total) break;
  }
  return items;
}
async function pool(list, fn, n = CONCURRENCY) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < list.length && !stats.stopped) {
      const x = list[i++];
      try { await fn(x); } catch (e) { if (!(e instanceof QuotaStop)) console.warn('!', e.message); }
    }
  }));
}

// ---------- fichiers ----------
async function readJson(f, def) { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return def; } }
async function writeJson(f, v) { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, JSON.stringify(v)); }
const C = (n) => path.join(OUT, 'cache', n);

// ---------- niveaux ----------
const NAT = { 'national-1': 'N1', 'national-2': 'N2' };
function levelOf(c) {
  const key = c.competition_key || '';
  if (NAT[key]) return NAT[key];
  if (key.startsWith('regional-')) {
    const m = (c.name || '').match(/R[ÉE]GIONAL[E]?\s*(\d)/i) || (c.name || '').match(/\bR(\d)\b/);
    const n = m ? m[1] : key.split('-')[1];
    return Number(n) >= 1 && Number(n) <= 3 ? `R${n}` : null; // pas de R4 dans le Grand Est
  }
  if (key.startsWith('departemental-')) {
    const n = Number(key.split('-')[1]);
    return n >= 1 && n <= 8 ? `D${n}` : null;
  }
  return null; // réserves, matin, critérium, coupes, pros… exclus
}
function wanted(c) {
  return c.competition_gender === 'masculin' && c.competition_age_category === 'senior'
    && c.competition_practice === 'football' && levelOf(c);
}

async function main() {
  const now = new Date();
  const from = parisDate(addDays(now, -KEEP_PAST_DAYS));
  const to = parisDate(addDays(now, WINDOW_DAYS));
  console.log(`Saison ${SEASON} · fenêtre ${from} → ${to} · clé API : ${KEY ? 'oui' : 'NON (100 req/h)'}`);

  // 1) compétitions (1 fois par semaine)
  let comps = await readJson(C('competitions.json'), null);
  if (!comps || comps.season !== SEASON || now - new Date(comps.updated) > WEEK) {
    try {
      const list = [];
      for (const sc of ['F', 'L', 'D']) {
        const items = await getAll(`/competitions?season=${SEASON}&kind=championnat&level_scope_code=${sc}`);
        items.filter(wanted).forEach((c) => list.push({ id: c.cp_no, lvl: levelOf(c), name: c.name }));
      }
      // ne garder que les compétitions de la Ligue du Grand Est et de ses districts (+ nationales)
      const bodies = [LIGUE_BODY, ...(await getAll(`/bodies?parent_body_id=${LIGUE_BODY}`)).map((b) => b.body_id)];
      const local = new Set();
      for (const b of bodies) (await getAll(`/groups?body_id=${b}&season=${SEASON}`)).forEach((g) => local.add(g.competition_edition_id));
      for (let i = list.length - 1; i >= 0; i--) if (!list[i].lvl.startsWith('N') && !local.has(list[i].id)) list.splice(i, 1);
      comps = { updated: now.toISOString(), season: SEASON, list };
      await writeJson(C('competitions.json'), comps);
      console.log(`Compétitions : ${list.length}`);
    } catch (e) { if (!comps) throw e; }
  }

  // 2) clubs avec coordonnées (1 fois par semaine, par département car offset max 10 000)
  let clubs = await readJson(C('clubs.json'), { updated: null, clubs: {} });
  if (!clubs.updated || now - new Date(clubs.updated) > WEEK) {
    const fresh = {};
    let complete = true;
    await pool(DEPTS, async (d) => {
      try {
        const items = await getAll(`/clubs?department_code=${d}`);
        for (const c of items) fresh[c.club_id] = slimClub(c);
      } catch (e) { complete = false; throw e; }
    });
    clubs = { updated: complete && !stats.stopped ? now.toISOString() : clubs.updated, clubs: { ...clubs.clubs, ...fresh } };
    await writeJson(C('clubs.json'), clubs);
    console.log(`Clubs : ${Object.keys(clubs.clubs).length}`);
  }

  // Ordre des priorités : 1) matchs et horaires  2) stades  3) classements et forme
  // 3) matchs de la fenêtre, compétition par compétition
  //    les horaires bougent peu : on recharge toutes les 12 h en semaine, 6 h le vendredi,
  //    et à chaque passage le week-end (résultats)
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short' }).format(now);
  const MATCH_TTL = day === 'Sat' || day === 'Sun' ? 50 * 60e3 : day === 'Fri' ? 6 * 3600e3 : 12 * 3600e3;
  const matchCache = await readJson(C('matches.json'), {});
  // (anciens caches sans rang d'équipe « ho » : rechargés une fois)
  const oldFormat = (c) => matchCache[c.id]?.items?.length && !('ho' in matchCache[c.id].items[0]);
  const stale = comps.list
    .filter((c) => !matchCache[c.id] || oldFormat(c) || now - new Date(matchCache[c.id].updated) > MATCH_TTL)
    .sort((a, b) => new Date(matchCache[a.id]?.updated || 0) - new Date(matchCache[b.id]?.updated || 0));
  await pool(stale, async (c) => {
    const items = await getAll(`/matches?competition_edition_id=${c.id}&date_from=${from}&date_to=${to}`);
    matchCache[c.id] = { updated: now.toISOString(), items: items.map(slimMatch) };
  });
  await writeJson(C('matches.json'), matchCache);
  const fresh = comps.list.filter((c) => matchCache[c.id]).length;
  console.log(`Matchs : ${stale.length ? `${Object.values(matchCache).filter((x) => x.updated === now.toISOString()).length} compétitions rechargées` : 'à jour'} · ${fresh}/${comps.list.length} connues`);

  // clubs manquants (nouveaux clubs) : fiche individuelle
  const compById = Object.fromEntries(comps.list.map((c) => [c.id, c]));
  const all = [];
  for (const [cid, v] of Object.entries(matchCache)) {
    if (!compById[cid]) continue;
    for (const m of v.items) if (m.d >= from && m.d <= to) all.push({ ...m, c: Number(cid) });
  }
  const missing = [...new Set(all.flatMap((m) => [m.h, m.a]))].filter((id) => id && !clubs.clubs[id]).slice(0, 60);
  await pool(missing, async (id) => { const c = await get(`/clubs/${id}`); if (c) clubs.clubs[id] = slimClub(c); });
  if (missing.length) await writeJson(C('clubs.json'), clubs);

  // 4) stades (terrains) des clubs qui reçoivent — gardés pour toujours une fois trouvés
  const terrains = await readJson(C('terrains.json'), {});
  // anciens choix tombés sur une salle (gymnase…) : on les recherche avec la nouvelle règle
  // règle de choix v3 (salle évitée + stade de la commune du club) : on refait les anciens choix une fois
  for (const [id, t] of Object.entries(terrains)) if (!t || t[6] !== 3) delete terrains[id];
  const hosts = [...new Set(all.map((m) => m.h))].filter((id) => id && !(id in terrains) && DEPTS.includes(clubs.clubs[id]?.dep)).slice(0, MAX_TERRAINS);
  await pool(hosts, async (id) => {
    const r = await get(`/clubs/${id}/terrains`);
    const list = Array.isArray(r) ? r : r?.items || [];
    const t = pickTerrain(list, clubs.clubs[id]);
    terrains[id] = t ? [t.name || '', t.address || '', t.postal_code || '', t.city_name || '', t.latitude, t.longitude, 3] : null;
  });
  await writeJson(C('terrains.json'), terrains);
  const hostTotal = new Set(all.map((m) => m.h).filter((id) => DEPTS.includes(clubs.clubs[id]?.dep))).size;
  console.log(`Stades : ${[...new Set(all.map((m) => m.h))].filter((id) => id in terrains).length}/${hostTotal} clubs traités`);

  // 5) classements et forme : seulement s'ils n'existent pas encore, ou s'il y a eu
  //    un nouveau résultat dans la poule depuis la dernière mise à jour (sinon 1 fois par semaine)
  const standings = await readJson(C('standings.json'), {});
  // nombre de résultats connus par poule : s'il augmente, le classement a changé
  const results = {};
  for (const m of all) if (m.st === 'termine' && m.g) results[m.g] = (results[m.g] || 0) + 1;
  const gids = [...new Set(all.map((m) => m.g).filter(Boolean))]
    .filter((g) => {
      const s = standings[g];
      if (!s || s.v !== 2) return true; // v2 : rang d'équipe dans les lignes
      return (results[g] || 0) > (s.results || 0) || now - new Date(s.updated) > WEEK;
    })
    .sort((a, b) => new Date(standings[a]?.updated || 0) - new Date(standings[b]?.updated || 0))
    .slice(0, MAX_STANDINGS);
  await pool(gids, async (g) => {
    const s = await get(`/groups/${g}/standings`);
    standings[g] = {
      v: 2,
      updated: now.toISOString(),
      results: results[g] || 0,
      rows: (s?.items || []).map((r) => [r.position, r.club_name || r.team_name || '', r.club_id, r.played, r.points, r.goal_diff, (r.form || []).slice(0, 5), ordinalOf(r.team_id)]),
    };
  });
  await writeJson(C('standings.json'), standings);
  const gAll = new Set(all.map((m) => m.g).filter(Boolean));
  console.log(`Classements : ${[...gAll].filter((g) => standings[g]).length}/${gAll.size} poules`);

  // clubs qui ont plusieurs équipes seniors (une équipe n° 2 ou plus vue dans les matchs ou les classements) :
  // l'app affiche alors « Entzheim FC 1 », « Entzheim FC 2 »… ; un club à une seule équipe garde son nom seul
  const multi = new Set();
  for (const v of Object.values(matchCache)) for (const m of v.items || []) {
    if (m.ho > 1) multi.add(m.h);
    if (m.ao > 1) multi.add(m.a);
  }
  for (const s of Object.values(standings)) for (const r of s.rows || []) if (r[7] > 1) multi.add(r[2]);

  // 6) fichiers pour l'app : un par département (celui du club qui reçoit)
  const byDep = {};
  for (const m of all) {
    const hc = clubs.clubs[m.h];
    const t = terrains[m.h];
    const lat = t?.[4] ?? hc?.lat; const lng = t?.[5] ?? hc?.lng;
    if (lat == null || lng == null) continue;
    const dep = hc?.dep || 'xx';
    if (!DEPTS.includes(dep)) continue; // N1/N2 : seulement les matchs joués dans le Grand Est
    const comp = compById[m.c];
    const venue = t ? [t[0], t[1], t[2], t[3], lat, lng] : [`Stade de ${hc.city || ''}`.trim(), '', hc.cp || '', hc.city || '', lat, lng];
    (byDep[dep] ||= { matches: [], groups: {} }).matches.push({
      id: m.id, lvl: comp.lvl, comp: comp.name, g: m.g, md: m.md, ko: m.ko || null, d: m.d, st: m.st, sp: m.sp,
      hs: m.hs, as: m.as,
      // [id du club, nom, logo (plus affiché par l'app), n° d'équipe, 1 si le club a plusieurs équipes]
      h: [m.h, m.hn, clubs.clubs[m.h]?.logo || null, m.ho ?? null, multi.has(m.h) ? 1 : 0],
      a: [m.a, m.an, clubs.clubs[m.a]?.logo || null, m.ao ?? null, multi.has(m.a) ? 1 : 0],
      v: venue,
    });
    if (m.g && standings[m.g]) byDep[dep].groups[m.g] = standings[m.g].rows;
  }
  await fs.rm(path.join(OUT, 'd'), { recursive: true, force: true });
  const index = { generated_at: now.toISOString(), season: SEASON, from, to, departments: {} };
  for (const [dep, v] of Object.entries(byDep)) {
    v.matches.sort((a, b) => (a.ko || a.d || '').localeCompare(b.ko || b.d || ''));
    await writeJson(path.join(OUT, 'd', `${dep}.json`), { generated_at: now.toISOString(), ...v });
    const pts = v.matches.map((m) => m.v);
    index.departments[dep] = {
      n: v.matches.length,
      lat: +(pts.reduce((s, p) => s + p[4], 0) / pts.length).toFixed(4),
      lng: +(pts.reduce((s, p) => s + p[5], 0) / pts.length).toFixed(4),
      r: Math.ceil(Math.max(...pts.map((p) => km(p[4], p[5], pts.reduce((s, q) => s + q[4], 0) / pts.length, pts.reduce((s, q) => s + q[5], 0) / pts.length)))),
    };
  }
  await writeJson(path.join(OUT, 'index.json'), index);
  const total = Object.values(byDep).reduce((s, v) => s + v.matches.length, 0);
  console.log(`Publié : ${total} matchs dans ${Object.keys(byDep).length} départements · ${stats.sent} requêtes${stats.limit ? ` · reste ${stats.remaining}/${stats.limit}` : ''}${stats.stopped ? ' · ARRÊT QUOTA (reprise au prochain passage)' : ''}`);
}

// Terrain principal : un vrai terrain de foot plutôt qu'une salle (gymnase, COSEC…), le « 1 » en priorité
const INDOOR = /GYMNASE|SALLE|\bHALL\b|COSEC|DOJO|PALAIS DES SPORTS/i;
function pickTerrain(list, club) {
  // la liste contient aussi des terrains où le club a joué ailleurs : on privilégie sa commune
  const norm = (x) => (x || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z]/g, '');
  const ok = list.filter((x) => x.latitude && x.longitude);
  const score = (x) => {
    const n = (x.name || '').toUpperCase();
    let s = 0;
    if (INDOOR.test(n)) s -= 100;
    if (club && norm(x.city_name) === norm(club.city)) s += 30;
    if (club?.lat != null) s -= Math.min(30, km(x.latitude, x.longitude, club.lat, club.lng)); // plus c'est loin du club, moins c'est probable
    if (/STADE|TERRAIN|PARC DES SPORTS|COMPLEXE|PLAINE/.test(n)) s += 10;
    if (/\b1$|HONNEUR|PRINCIPAL/.test(n)) s += 3;
    if (/SYNTH|ENTRAINEMENT|ANNEXE/.test(n)) s -= 1;
    return s;
  };
  return ok.sort((a, b) => score(b) - score(a))[0] || null;
}

function slimClub(c) {
  return { n: c.display_name, dep: c.department_code, city: c.city_name, cp: c.postal_code, lat: c.latitude, lng: c.longitude, logo: c.logo_url || null };
}
function slimMatch(m) {
  return {
    id: m.match_id, g: m.competition_group_id, md: m.matchday, d: m.kickoff_local_date || (m.kickoff_at || '').slice(0, 10),
    ko: m.kickoff_at, st: m.status, sp: !!m.seems_postponed,
    h: m.home_club_id, hn: m.home_name, a: m.away_club_id, an: m.away_name,
    // rang de l'équipe dans le club (1 = fanion, 2 = réserve…), lu dans l'identifiant d'équipe « 2088-SEM-2 ».
    // (le numéro FFF « team_number » change d'une saison à l'autre : pas fiable pour l'affichage)
    ho: ordinalOf(m.home_team_id), ao: ordinalOf(m.away_team_id),
    hs: m.home_score, as: m.away_score,
  };
}
function ordinalOf(teamId) {
  const n = Number(String(teamId || '').split('-').pop());
  return Number.isInteger(n) && n >= 1 ? n : null;
}
function km(a1, o1, a2, o2) {
  const R = 6371, r = Math.PI / 180;
  const x = Math.sin(((a2 - a1) * r) / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(((o2 - o1) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

main().catch((e) => { console.error(e); process.exit(1); });
