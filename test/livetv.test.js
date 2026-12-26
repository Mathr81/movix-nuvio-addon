const test = require('node:test');
const assert = require('node:assert');
const { playableLinks } = require('../src/livetv');

test('match FCTV: le lien direct sur l API Movix (403 pour un lecteur) cede la place au proxy', () => {
  const api = 'https://api.movix.fun/api/livetv/fctv/playlist?matchId=1';
  const proxy = 'https://proxiesembed.movix.ninja/proxy?url=x';
  assert.deepStrictEqual(playableLinks({ url: api, proxyUrl: proxy }), { direct: null, fallback: proxy });
  // Sans proxy (pas de cle VIP), le lien direct reste le seul a proposer.
  assert.deepStrictEqual(playableLinks({ url: api }), { direct: api, fallback: null });
  assert.deepStrictEqual(playableLinks({ url: 'http://cdn/a.m3u8', proxyUrl: proxy }), { direct: 'http://cdn/a.m3u8', fallback: proxy });
});
