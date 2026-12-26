const test = require('node:test');
const assert = require('node:assert');
const { mergeTracks } = require('../src/streaming/subtitles');
const { toTrack, wrongEpisode } = require('../src/streaming/subtitles/opensubtitles');
const { parseLabel } = require('../src/streaming/subtitles/langs');

const os = { id: 'opensubtitles', name: 'OpenSubtitles' };
const vdrk = { id: 'vdrk', name: 'vdrk' };
const row = (over) => ({ SubLanguageID: 'fre', SubDownloadLink: 'https://dl.opensubtitles.org/x', Score: 10, SubSumCD: '1', ...over });

test('OpenSubtitles: ecarte multi-CD, forced, auto, mauvais', () => {
  assert.ok(toTrack(row({})));
  for (const bad of [{ SubSumCD: '2' }, { SubForeignPartsOnly: '1' }, { SubAutoTranslation: '1' }, { SubBad: '1' }]) {
    assert.strictEqual(toTrack(row(bad)), null);
  }
  assert.strictEqual(toTrack(row({ MovieReleaseName: 'Inception.2010.CAM.XviD-LKRG' })), null);
  assert.ok(toTrack(row({ MovieReleaseName: 'Inception.2010.1080p.BluRay.DTS.x264' })), 'dts ne doit pas passer pour du TS');
});

test('OpenSubtitles: fichier d un autre episode', () => {
  const ep = { type: 'series', season: 1, episode: 1 };
  assert.ok(wrongEpisode('Severance - 01x08 - Whats for Dinner', ep));
  assert.ok(wrongEpisode('game.of.thrones.s03e01.french', ep));
  assert.ok(!wrongEpisode('Severance.S01E01.Good.News.About.Hell.2160p', ep));
  assert.ok(!wrongEpisode('Severance.1080p.WEB', ep));
  assert.ok(!wrongEpisode('Movie.S03E01', { type: 'movie' }));
});

test('vdrk: "English Hi4" -> eng malentendants', () => {
  assert.deepStrictEqual(parseLabel('English Hi4'), { code: 'eng', variant: 4, name: 'english', hi: true });
  assert.strictEqual(parseLabel('French2').hi, false);
});

test('mergeTracks: premier fournisseur qui a la langue, repli sinon, un par release, malentendants en dernier', () => {
  const osFound = [
    { lang: 'fre', url: 'a', release: 'bluray', score: 30 },
    { lang: 'fre', url: 'b', release: 'bluray', score: 20 },
    { lang: 'fre', url: 'c', release: 'web', score: 10 },
    { lang: 'fre', url: 'hi', release: 'x', score: 99, hi: true },
    { lang: 'eng', url: 'e', release: 'web', score: 5 },
  ];
  const vdrkFound = [
    { lang: 'fre', url: 'v2', score: -2 },
    { lang: 'fre', url: 'v1', score: -1 },
    { lang: 'eng', url: 've', score: -1 },
  ];
  const both = [{ provider: os, found: osFound }, { provider: vdrk, found: vdrkFound }];
  const tracks = mergeTracks(both, ['fre', 'eng'], 4);
  assert.deepStrictEqual(tracks.filter((t) => t.lang === 'fre').map((t) => t.url), ['a', 'c', 'hi']);
  assert.deepStrictEqual(tracks.filter((t) => t.lang === 'eng').map((t) => t.url), ['e']);
  assert.strictEqual(new Set(tracks.map((t) => t.id)).size, tracks.length);
  assert.deepStrictEqual(mergeTracks(both, ['fre'], 2).map((t) => t.url), ['a', 'c']);
  const osDown = [{ provider: os, found: [] }, { provider: vdrk, found: vdrkFound }];
  assert.deepStrictEqual(mergeTracks(osDown, ['fre'], 4).map((t) => t.url), ['v1', 'v2']);
});
