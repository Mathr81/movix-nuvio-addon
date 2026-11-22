const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-'));
process.env.STATS_FILE = path.join(tmp, 'stats.jsonl');
const stats = require('../src/core/stats');

const NOW = Date.UTC(2026, 10, 22, 12);
const H = 3600e3;

function scan(t, src, st = [], ext = []) {
  return { t, k: 'scan', type: 'movie', id: '1', ms: 1000, src, st, ext };
}

test('summarize sur un historique vide: zeros, aucun NaN', () => {
  const s = stats.summarize([], { now: NOW, days: 7 });
  assert.strictEqual(s.health.requests, 0);
  assert.strictEqual(s.health.p50, null);
  assert.deepStrictEqual(s.sources, []);
  assert.ok(!JSON.stringify(s).includes('NaN'));
});

test('requetes: p50, p95, taux OK et cache', () => {
  const reqs = [100, 200, 300, 400, 5000].map((ms, i) => ({ t: NOW - i * H, k: 'req', ms, n: i === 4 ? 0 : 3, hit: i < 2, type: 'movie', id: String(i) }));
  const s = stats.summarize(reqs, { now: NOW, days: 1 });
  assert.strictEqual(s.health.requests, 5);
  assert.strictEqual(s.health.p50, 300);
  assert.strictEqual(s.health.p95, 5000);
  assert.strictEqual(s.health.okRate, 0.8);
  assert.strictEqual(s.health.hitRate, 0.4);
  assert.strictEqual(s.health.coldP50, 400);
});

test('sources: echec, timeout, lisibles, moyennes sans valeurs absentes, exclusivite', () => {
  const events = [
    scan(NOW - 3 * H, [{ n: 'A', ms: 100, links: 4 }, { n: 'B', ms: 45000, links: 0, err: 'pas de reponse', to: true }], [
      { s: 'A', h: 'voe', ht: 1080, br: 4e6, lang: 'VF' },
      { s: 'A', h: 'voe', ht: 720, lang: 'VOSTFR' },
      { s: 'A', h: 'veev', unr: 'timeout' },
    ]),
    scan(NOW - 2 * H, [{ n: 'A', ms: 300, links: 2 }, { n: 'B', ms: 200, links: 1 }], [
      { s: 'A', ht: 1080, br: 2e6, lang: 'VF' },
      { s: 'B', ht: 2160, br: 1e6, lang: 'MULTI' },
    ]),
  ];
  const s = stats.summarize(events, { now: NOW, days: 1 });
  const a = s.sources.find((x) => x.name === 'A');
  const b = s.sources.find((x) => x.name === 'B');
  assert.strictEqual(a.okRate, 1);
  assert.strictEqual(b.okRate, 0.5);
  assert.strictEqual(b.timeouts, 1);
  assert.strictEqual(a.playableAvg, 1.5); // 2 lisibles puis 1, l'injoignable ne compte pas
  assert.strictEqual(a.heightMed, 1080);
  assert.strictEqual(a.bitrateMed, 3e6); // le flux sans debit n'entre pas dans la mediane
  assert.strictEqual(a.exclusive, 1);
  assert.strictEqual(b.exclusive, 0);
  assert.strictEqual(a.vfShare, 2 / 3);
  assert.strictEqual(s.quality.lowBitrate.find((x) => x.source === 'B').count, 1);
});

test('alerte: source muette sur ses 5 derniers scans', () => {
  const events = [scan(NOW - 30 * H, [{ n: 'Obrigoz', ms: 50, links: 1 }], [{ s: 'Obrigoz', ht: 1080 }])];
  for (let i = 5; i >= 1; i--) events.push(scan(NOW - i * H, [{ n: 'Obrigoz', ms: 50, links: 0 }]));
  const s = stats.summarize(events, { now: NOW, days: 7 });
  assert.ok(s.alerts.some((x) => x.title.includes('Obrigoz')));
});

test('pas d alerte pour une source de niche rarement servie', () => {
  const events = [];
  for (let i = 10; i >= 1; i--) events.push(scan(NOW - i * H, [{ n: 'Voirdrama', ms: 50, links: i === 7 ? 3 : 0 }]));
  const s = stats.summarize(events, { now: NOW, days: 7 });
  assert.ok(!s.alerts.some((x) => x.title.includes('Voirdrama')));
});

test('alerte: hebergeur sous 50 % sur au moins 5 essais', () => {
  const ext = [true, false, false, false, false].map((ok) => ({ h: 'byse', ok, r: ok ? undefined : 'timeout', ms: 500, s: 'A' }));
  const s = stats.summarize([scan(NOW - H, [{ n: 'A', ms: 1, links: 5 }], [], ext)], { now: NOW, days: 1 });
  assert.strictEqual(s.hosters[0].okRate, 0.2);
  assert.strictEqual(s.hosters[0].reasons.timeout, 4);
  assert.ok(s.alerts.some((x) => x.detail.includes('byse')));
});

test('hebergeur sans extracteur: hors taux de reussite et sans alerte', () => {
  const ext = Array.from({ length: 6 }, () => ({ h: 'netu', ok: false, r: 'no-extractor', ms: 1, s: 'A' }));
  const s = stats.summarize([scan(NOW - H, [{ n: 'A', ms: 1, links: 6 }], [], ext)], { now: NOW, days: 1 });
  assert.strictEqual(s.hosters[0].okRate, null);
  assert.strictEqual(s.hosters[0].unsupported, 6);
  assert.strictEqual(s.alerts.length, 0);
});

test('record/readEvents: une ligne tronquee est ignoree, prune retire le vieux', () => {
  stats.record({ k: 'req', ms: 1, n: 1 });
  fs.appendFileSync(process.env.STATS_FILE, '{"k":"req","ms":\n');
  fs.appendFileSync(process.env.STATS_FILE, `${JSON.stringify({ t: Date.now() - 40 * 24 * H, k: 'req', ms: 9 })}\n`);
  assert.strictEqual(stats.readEvents(0).length, 2);
  stats.prune();
  assert.strictEqual(stats.readEvents(0).length, 1);
});
