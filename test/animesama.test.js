const test = require('node:test');
const assert = require('node:assert');
const { matchEpisode, matchMovie, language } = require('../src/sources/animesama');
const { solve, heightOf } = require('../src/sources/vodix');
const crypto = require('crypto');

// Decoupages releves le 2026-11-24 par l'amont (app-tv AnimeMatchTest.kt).
const season = (path, n) => ({ path, episodes: Array.from({ length: n }, (_, i) => ({ index: i + 1 })) });
const work = (...seasons) => ({ slug: 'oeuvre', seasons });
const counts = (...c) => ({ 0: 10, ...Object.fromEntries(c.map((n, i) => [i + 1, n])) });
const at = (hit) => hit && `${hit.season.path}:${hit.episode.index}`;

test('meme decoupage: meme saison, meme rang (Attaque des Titans)', () => {
  const aot = work(season('saison1', 25), season('saison2', 12), season('saison3', 22), season('saison4', 30), season('film', 1), season('oav', 8));
  assert.strictEqual(at(matchEpisode(aot, counts(25, 12, 22, 28), 4, 28)), 'saison4:28');
  assert.strictEqual(at(matchEpisode(aot, counts(25, 12, 22, 28), 2, 1)), 'saison2:1');
});

test('une saison TMDB: numero absolu (Jujutsu Kaisen)', () => {
  const jjk = work(season('saison1', 24), season('film', 1), season('saison2', 23), season('saison3', 12));
  assert.strictEqual(at(matchEpisode(jjk, counts(59), 1, 25)), 'saison2:1');
  assert.strictEqual(at(matchEpisode(jjk, counts(59), 1, 59)), 'saison3:12');
  assert.strictEqual(matchEpisode(jjk, counts(59), 1, 60), null);
});

test('saisons decoupees dans l\'ordre du site (Bleach)', () => {
  const bleach = work(season('saison1', 366), season('saison1hs', 203), season('saison2', 13), season('saison2-2', 13), season('saison2-3', 14), season('saison2-4', 10), season('film', 4));
  assert.strictEqual(at(matchEpisode(bleach, counts(366, 50), 2, 14)), 'saison2-2:1');
  assert.strictEqual(at(matchEpisode(bleach, counts(366, 50), 2, 50)), 'saison2-4:10');
});

test('hors-serie compte quand il complete le decoupage (Demon Slayer)', () => {
  const ds = work(season('saison1', 26), season('film1', 1), season('saison1hs', 7), season('saison2', 11), season('saison3', 11), season('saison4', 8));
  assert.strictEqual(at(matchEpisode(ds, counts(26, 7, 11, 11, 8), 2, 3)), 'saison1hs:3');
  assert.strictEqual(at(matchEpisode(ds, counts(26, 7, 11, 11, 8), 5, 8)), 'saison4:8');
});

test('film: un seul episode, sinon rien', () => {
  assert.strictEqual(at(matchMovie(work(season('film', 1)))), 'film:1');
  assert.strictEqual(matchMovie(work(season('film', 3))), null);
  assert.strictEqual(matchEpisode({ seasons: [season('saison1', 3)] }, counts(3), 1, 1), null);
});

test('versions: VF2 et VA gardees en variante', () => {
  assert.deepStrictEqual(language('vostfr'), { lang: 'VOSTFR', variant: undefined });
  assert.deepStrictEqual(language('vf'), { lang: 'VF', variant: undefined });
  assert.deepStrictEqual(language('vf2'), { lang: 'VF', variant: 'VF2' });
  assert.deepStrictEqual(language('va'), { lang: 'VO', variant: 'VA' });
});

test('Vodix: preuve de travail valide et tri par definition', async () => {
  const nonce = await solve('abc.def', 12);
  assert.ok(crypto.createHash('sha256').update(`abc.def:${nonce}`).digest().readUInt32BE(0) < 2 ** 20);
  assert.strictEqual(await solve('x', 0), '0');
  assert.strictEqual(heightOf('2160p'), 2160);
  assert.strictEqual(heightOf('1080p'), 1080);
});
