const fs = require('fs');
const path = require('path');
const paths = require('./paths');

/**
 * Statistiques de l'addon, au format JSONL (un evenement par ligne), lues par l'onglet
 * Stats de la WebUI.
 *
 *   req   chaque appel /stream: duree, nombre de flux rendus, cache touche ou non;
 *   scan  chaque resolution reelle, une fois les sondes finies: timings par source,
 *         extractions par hebergeur, et chaque flux final avec sa definition et son debit;
 *   px    toutes les 10 min: octets relayes par le proxy de flux, par source.
 *
 * Append-only comme le journal du hub: un process tue en pleine ecriture laisse au pire
 * une ligne tronquee, que la lecture ignore. L'agregation se fait a la lecture (quelques
 * Mo sur 30 jours), memoisee une minute.
 *
 * Ne JAMAIS laisser une erreur d'ici remonter: une stat perdue ne doit pas couter un flux.
 */
const FILE = process.env.STATS_FILE || paths.inData('stats.jsonl');
const DAY_MS = 24 * 3600e3;
const RETENTION_MS = 30 * DAY_MS;
const PROXY_FLUSH_MS = 10 * 60e3;
const MEMO_MS = 60e3;

function record(event) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, `${JSON.stringify({ t: Date.now(), ...event })}\n`);
  } catch (err) {
    console.warn(`[stats] ecriture impossible: ${err.message}`);
  }
}

function readEvents(sinceMs) {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (event.t >= sinceMs) out.push(event);
    } catch {
      // ligne tronquee par un arret brutal
    }
  }
  return out;
}

function prune() {
  try {
    if (!fs.existsSync(FILE)) return;
    const kept = readEvents(Date.now() - RETENTION_MS);
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, kept.map((e) => `${JSON.stringify(e)}\n`).join(''));
    fs.renameSync(tmp, FILE);
  } catch (err) {
    console.warn(`[stats] purge impossible: ${err.message}`);
  }
}

// --- Trafic du proxy: cumule en memoire, un evenement toutes les 10 minutes -------------
let traffic = { by: {}, req: 0 };
function proxyTraffic(source, bytes) {
  const key = source || 'autre';
  traffic.by[key] = (traffic.by[key] || 0) + bytes;
}
function proxyRequest() {
  traffic.req += 1;
}
function flushTraffic() {
  if (traffic.req === 0 && Object.keys(traffic.by).length === 0) return;
  record({ k: 'px', ...traffic });
  traffic = { by: {}, req: 0 };
}

// --- Agregation ---------------------------------------------------------------------------
function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
const ratio = (part, total) => (total > 0 ? part / total : null);
const playable = (st) => !st.unr && !st.ext;

function langGroup(lang) {
  const text = String(lang || '').toUpperCase();
  if (/VOST/.test(text)) return 'VOSTFR';
  if (/VF|FR|MULTI/.test(text)) return 'VF';
  return text ? 'VO' : 'inconnue';
}

function tierOf(height) {
  if (!height) return 'inconnue';
  if (height >= 2000) return '4K';
  if (height >= 1400) return '1440p';
  if (height >= 1000) return '1080p';
  if (height >= 700) return '720p';
  return 'SD';
}

const BITRATE_BUCKETS = [
  ['< 1 Mb/s', 1e6], ['1–2', 2e6], ['2–4', 4e6], ['4–8', 8e6], ['8–15', 15e6], ['15+', Infinity],
];

// Une source est "muette" quand ses N derniers scans n'ont rien rendu.
const SILENT_SCANS = 5;
const HOSTER_MIN_TRIES = 5;
const NOT_ATTEMPTED = new Set(['no-extractor', 'server-only']);

function summarize(allEvents, { now = Date.now(), days = 1 } = {}) {
  const since = now - days * DAY_MS;
  const events = allEvents.filter((e) => e.t >= since && e.t <= now);
  const reqs = events.filter((e) => e.k === 'req');
  const scans = events.filter((e) => e.k === 'scan').sort((a, b) => a.t - b.t);
  const streams = scans.flatMap((s) => (s.st || []).filter(playable));

  const reqMs = reqs.map((r) => r.ms);
  const health = {
    requests: reqs.length,
    scans: scans.length,
    p50: median(reqMs),
    p95: quantile(reqMs, 0.95),
    okRate: ratio(reqs.filter((r) => r.n > 0).length, reqs.length),
    hitRate: ratio(reqs.filter((r) => r.hit).length, reqs.length),
    coldP50: median(reqs.filter((r) => !r.hit).map((r) => r.ms)),
  };

  // --- Sources
  const bySource = new Map();
  const sourceOf = (name) => {
    if (!bySource.has(name)) {
      bySource.set(name, { name, runs: [], streams: [], exclusive: 0, lastOk: null, trend: Array(7).fill(0) });
    }
    return bySource.get(name);
  };
  for (const scan of scans) {
    const lisibles = (scan.st || []).filter(playable);
    for (const run of scan.src || []) {
      const entry = sourceOf(run.n);
      const ok = run.links > 0 && !run.err;
      entry.runs.push({ ...run, ok, playable: lisibles.filter((st) => st.s === run.n).length, t: scan.t });
      if (ok) entry.lastOk = scan.t;
    }
    for (const st of lisibles) sourceOf(st.s).streams.push(st);
    const providers = new Set(lisibles.map((st) => st.s));
    if (providers.size === 1) sourceOf([...providers][0]).exclusive += 1;
  }
  // Tendance: liens lisibles par jour sur les 7 derniers jours, quelle que soit la fenetre.
  for (const scan of allEvents.filter((e) => e.k === 'scan' && e.t <= now && e.t > now - 7 * DAY_MS)) {
    const day = 6 - Math.floor((now - scan.t) / DAY_MS);
    for (const st of (scan.st || []).filter(playable)) sourceOf(st.s).trend[day] += 1;
  }

  const sources = [...bySource.values()]
    .filter((s) => s.runs.length > 0 || s.streams.length > 0)
    .map((s) => {
      const ms = s.runs.map((r) => r.ms);
      const langs = s.streams.map((st) => langGroup(st.lang));
      return {
        name: s.name,
        scans: s.runs.length,
        okRate: ratio(s.runs.filter((r) => r.ok).length, s.runs.length),
        p50: median(ms),
        p95: quantile(ms, 0.95),
        timeouts: s.runs.filter((r) => r.to).length,
        errors: s.runs.filter((r) => r.err && !r.to).length,
        rawAvg: ratio(s.runs.reduce((n, r) => n + (r.links || 0), 0), s.runs.length),
        playableAvg: ratio(s.runs.reduce((n, r) => n + r.playable, 0), s.runs.length),
        heightMed: median(s.streams.filter((st) => st.ht).map((st) => st.ht)),
        bitrateMed: median(s.streams.filter((st) => st.br).map((st) => st.br)),
        vfShare: ratio(langs.filter((l) => l === 'VF').length, langs.length),
        exclusive: s.exclusive,
        lastOk: s.lastOk,
        lastError: [...s.runs].reverse().find((r) => r.err)?.err || null,
        trend: s.trend,
        recent: s.runs.slice(-SILENT_SCANS).map((r) => r.ok),
        // Taux AVANT ces derniers scans: une source de niche (Voirdrama, que les dramas)
        // est vide la plupart du temps sans etre cassee pour autant.
        earlierOkRate: ratio(s.runs.slice(0, -SILENT_SCANS).filter((r) => r.ok).length, Math.max(0, s.runs.length - SILENT_SCANS)),
      };
    })
    .sort((a, b) => (b.playableAvg || 0) - (a.playableAvg || 0));

  // --- Hebergeurs
  const byHoster = new Map();
  for (const scan of scans) {
    for (const ext of scan.ext || []) {
      if (!byHoster.has(ext.h)) byHoster.set(ext.h, []);
      byHoster.get(ext.h).push(ext);
    }
  }
  const hosters = [...byHoster.entries()]
    .map(([name, tries]) => {
      const reasons = {};
      for (const t of tries) if (!t.ok) reasons[t.r || 'inconnue'] = (reasons[t.r || 'inconnue'] || 0) + 1;
      // Sans extracteur local ou reserve a Movix: pas une tentative ratee, un hebergeur
      // qu'on ne sait pas lire ici. Compte a part, hors taux de reussite.
      const attempts = tries.filter((t) => !NOT_ATTEMPTED.has(t.r));
      return {
        name,
        tries: tries.length,
        attempts: attempts.length,
        unsupported: tries.length - attempts.length,
        okRate: ratio(attempts.filter((t) => t.ok).length, attempts.length),
        p50: median(tries.map((t) => t.ms)),
        bitrateMed: median(streams.filter((st) => st.h === name && st.br).map((st) => st.br)),
        reasons,
      };
    })
    .sort((a, b) => b.attempts - a.attempts || b.tries - a.tries);

  // --- Qualite livree
  const tiers = {};
  const langs = {};
  for (const st of streams) {
    tiers[tierOf(st.ht)] = (tiers[tierOf(st.ht)] || 0) + 1;
    langs[langGroup(st.lang)] = (langs[langGroup(st.lang)] || 0) + 1;
  }
  const bitrateBuckets = BITRATE_BUCKETS.map(([label]) => ({ label, count: 0 }));
  for (const st of streams.filter((x) => x.br)) {
    bitrateBuckets[BITRATE_BUCKETS.findIndex(([, max]) => st.br < max)].count += 1;
  }
  const low = {};
  for (const st of streams) if (st.ht >= 1000 && st.br && st.br < 1.5e6) low[st.s] = (low[st.s] || 0) + 1;
  const quality = {
    total: streams.length,
    measured: streams.filter((st) => st.br && !st.est).length,
    estimated: streams.filter((st) => st.br && st.est).length,
    tiers,
    langs,
    bitrateBuckets,
    bitrateMed: median(streams.filter((st) => st.br).map((st) => st.br)),
    lowBitrate: Object.entries(low).map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count),
  };

  // --- Usage
  const perHour = Array(24).fill(0);
  const perDay = Array(days).fill(0);
  const titles = new Map();
  for (const r of reqs) {
    perHour[new Date(r.t).getHours()] += 1;
    perDay[Math.min(days - 1, days - 1 - Math.floor((now - r.t) / DAY_MS))] += 1;
    const key = `${r.type}:${r.id}`;
    const entry = titles.get(key) || { title: r.title || key, type: r.type, id: r.id, count: 0 };
    entry.count += 1;
    titles.set(key, entry);
  }
  const proxyBy = {};
  let proxyRequests = 0;
  for (const px of events.filter((e) => e.k === 'px')) {
    proxyRequests += px.req || 0;
    for (const [source, bytes] of Object.entries(px.by || {})) proxyBy[source] = (proxyBy[source] || 0) + bytes;
  }
  const usage = {
    perHour,
    perDay,
    topTitles: [...titles.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    proxyRequests,
    proxyBytes: Object.values(proxyBy).reduce((a, b) => a + b, 0),
    proxyByHost: Object.entries(proxyBy).map(([host, bytes]) => ({ host, bytes })).sort((a, b) => b.bytes - a.bytes),
  };

  // --- Alertes
  const alerts = [];
  for (const s of sources) {
    const silent = s.recent.length >= SILENT_SCANS && s.recent.every((ok) => !ok);
    // Muette = n'a jamais rien rendu sur la periode, ou rendait souvent quelque chose avant.
    if (silent && (!s.lastOk || (s.earlierOkRate ?? 0) >= 0.5)) {
      alerts.push({
        tone: 'error',
        title: `${s.name} muette`,
        detail: `aucun lien sur ses ${SILENT_SCANS} derniers scans${s.lastOk ? '' : ' (jamais sur la période)'}${s.lastError ? ` — ${s.lastError}` : ''}`,
        lastOk: s.lastOk,
      });
    } else if (s.scans >= 10 && s.timeouts / s.scans > 0.3) {
      alerts.push({ tone: 'warn', title: `${s.name} expire souvent`, detail: `${s.timeouts} timeouts sur ${s.scans} scans` });
    }
  }
  // Une seule alerte pour tous les hebergeurs en difficulte: une ligne chacun noyait le reste.
  const failing = hosters.filter((h) => h.attempts >= HOSTER_MIN_TRIES && h.okRate < 0.5);
  if (failing.length) {
    alerts.push({
      tone: 'warn',
      title: `${failing.length} hébergeur${failing.length > 1 ? 's' : ''} sous 50 % d'extraction`,
      detail: failing.map((h) => {
        const top = Object.entries(h.reasons).filter(([r]) => !NOT_ATTEMPTED.has(r)).sort((a, b) => b[1] - a[1])[0];
        return `${h.name} ${Math.round(h.okRate * 100)} %${top ? ` (${top[0]})` : ''}`;
      }).join(' · '),
    });
  }

  return { window: { days, since, now }, health, alerts, sources, hosters, quality, usage };
}

const memo = new Map();
function summary(days) {
  const hit = memo.get(days);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.value;
  const now = Date.now();
  const value = summarize(readEvents(now - Math.max(days, 7) * DAY_MS), { now, days });
  memo.set(days, { at: now, value });
  return value;
}

setTimeout(prune, 30e3).unref();
setInterval(prune, DAY_MS).unref();
setInterval(flushTraffic, PROXY_FLUSH_MS).unref();

module.exports = { record, readEvents, prune, summarize, summary, proxyTraffic, proxyRequest, flushTraffic, FILE };
