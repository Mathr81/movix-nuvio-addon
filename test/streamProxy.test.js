process.env.STREAM_PROXY_ENABLED = 'true';
process.env.STREAM_PROXY_SECRET = 'test';
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const streamProxy = require('../src/streaming/streamProxy');

test('playlist redirigee: ses URI relatives partent de l adresse finale', async (t) => {
  const app = express();
  app.get('/clic/master.m3u8', (_req, res) => res.redirect('/cdn/master.m3u8'));
  app.get('/cdn/master.m3u8', (_req, res) => res.type('application/vnd.apple.mpegurl').send('#EXTM3U\n#EXTINF:4,\nseg.ts\n'));
  app.get('/cdn/seg.ts', (_req, res) => res.type('video/mp2t').send('SEGMENT'));
  streamProxy.mount(app);
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const local = (url) => base + new URL(url).pathname + new URL(url).search;

  const playlist = await (await fetch(local(streamProxy.proxyUrl(`${base}/clic/master.m3u8`)))).text();
  const segment = playlist.split('\n').find((line) => line && !line.startsWith('#'));
  assert.strictEqual(await (await fetch(local(segment))).text(), 'SEGMENT');
});
