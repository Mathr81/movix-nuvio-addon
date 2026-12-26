const test = require('node:test');
const assert = require('node:assert');
const { detectHoster, unpackPacker } = require('../src/streaming/hosterExtract');

test('unpackPacker substitue les mots sans executer le script', () => {
  const packed = `eval(function(p,a,c,k,e,d){}('0 1={2:"3://4.5/6.7"}',8,8,'var|p|file|https|cdn|org|master|m3u8'.split('|'),0,{}))`;
  assert.strictEqual(unpackPacker(packed), 'var p={file:"https://cdn.org/master.m3u8"}');
  assert.strictEqual(unpackPacker('<html></html>'), null);
});

test('les redirecteurs FStream passent avant le libelle du lecteur', () => {
  assert.strictEqual(detectHoster('https://trakx.lol/dood/newPlayer.php?id=x', 'Dood'), 'redirector');
  assert.strictEqual(detectHoster('https://kokoflix.lol/rosewood_go.php?id=x', 'Voe'), 'redirector');
  assert.strictEqual(detectHoster('https://luluvid.com/e/abc'), 'lulustream');
});

test('Byse: la cle est faite des key_parts `version` et `31 - version`', () => {
  const crypto = require('crypto');
  const { decryptPlayback } = require('../src/streaming/hosterByse');
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update('{"sources":[{"url":"https://cdn/x.m3u8"}]}'), cipher.final(), cipher.getAuthTag()]);
  const parts = Array.from({ length: 30 }, () => crypto.randomBytes(16).toString('base64url'));
  parts[2] = key.subarray(0, 16).toString('base64url');
  parts[27] = key.subarray(16).toString('base64url');
  const playback = { version: '3', key_parts: parts, iv: iv.toString('base64url'), payload: body.toString('base64url') };
  assert.strictEqual(decryptPlayback(playback).sources[0].url, 'https://cdn/x.m3u8');
});

test('Filemoon et ses miroirs vont a Byse', () => {
  assert.strictEqual(detectHoster('https://filemoon.sx/e/abc'), 'byse');
  assert.strictEqual(detectHoster('https://bysebuho.com/e/abc'), 'byse');
  assert.strictEqual(detectHoster('https://mxdrop.to/e/abc'), 'mixdrop');
});

test('upns et frvideosrc sont reconnus, y compris sur leurs domaines de rechange', () => {
  assert.strictEqual(detectHoster('https://flemmix.upns.pro/#abc'), 'upns');
  assert.strictEqual(detectHoster('https://coflix.upn.one/#abc'), 'upns');
  assert.strictEqual(detectHoster('https://frvideosrc.co/film/1375666'), 'frvideosrc');
  assert.strictEqual(detectHoster('https://vidsonic.net/e/abc'), 'vidsonic');
});

test('embedorigin (Stream Origin) est reconnu', () => {
  assert.strictEqual(detectHoster('https://embedorigin.cc/e/xm07m7q2zn73'), 'streamorigin');
});

test('lien resolu par Movix: extraction locale prioritaire si l\'hebergeur est connu', () => {
  const { apply } = require('../src/sources/resolved');
  const table = new Map([
    ['https://voe.sx/e/a2ubyfi9relu', { m3u8: 'https://proxiesembed/voe-proxy?url=x' }],
    ['https://video.sibnet.ru/shell.php?videoid=1', { m3u8: 'https://proxiesembed/sibnet-proxy?url=y' }],
  ]);
  const voe = apply({ url: 'https://voe.sx/e/a2ubyfi9relu' }, table);
  assert.strictEqual(voe.url, 'https://voe.sx/e/a2ubyfi9relu');
  assert.strictEqual(voe.serverFallback.url, 'https://proxiesembed/voe-proxy?url=x');
  const sibnet = apply({ url: 'https://video.sibnet.ru/shell.php?videoid=1' }, table);
  assert.strictEqual(sibnet.direct, true);
  assert.strictEqual(sibnet.url, 'https://proxiesembed/sibnet-proxy?url=y');
});

test('seekstreaming a un extracteur local', () => {
  const { hasLocalExtractor } = require('../src/streaming/hosterExtract');
  assert.ok(hasLocalExtractor('https://neocine.embedseek.com/#sqvki'));
});

test('fsvid/vidzy: m3u8 tire du packer, leurre /troll/ ignore', () => {
  const { packedSource } = require('../src/streaming/hosterImpit');
  const packed = `<script>eval(function(p,a,c,k,e,d){}('0:[{1:"2://3/4/5.6"},{1:"2://3/7/8.6"}]',9,9,'sources|src|https|cdn|troll|x|m3u8|hls2|master'.split('|'),0,{}))</script>`;
  assert.strictEqual(packedSource(packed, unpackPacker), 'https://cdn/hls2/master.m3u8');
  assert.strictEqual(packedSource('<html></html>', unpackPacker), null);
  // Lecteur Vidzy de 12/2026: URL en clair, barres echappees.
  assert.strictEqual(
    packedSource('<script>var TOK="a",SRC="https:\\/\\/u14.vidzy.org\\/hls\\/x\\/master.m3u8?s=a&e=1";</script>', unpackPacker),
    'https://u14.vidzy.org/hls/x/master.m3u8?s=a&e=1',
  );
});

test('DoodStream: pass_md5, jeton et URL finale', () => {
  const { doodPass, doodVideoUrl } = require('../src/streaming/hosterImpit');
  const pass = doodPass(`$.get('/pass_md5/123-45-6/abcTOKEN', function(d){ ... '?token=tok9&expiry=' })`);
  assert.deepStrictEqual(pass, { path: '/pass_md5/123-45-6/abcTOKEN', token: 'tok9' });
  assert.strictEqual(doodPass('<html>File not found</html>'), null);
  assert.match(doodVideoUrl('https://x.cdn/abc~', 'tok9', 42), /^https:\/\/x\.cdn\/abc~[a-z0-9]{10}\?token=tok9&expiry=42$/);
  assert.strictEqual(doodVideoUrl('https://b.r2.cloudflarestorage.com/v.mp4?sig', 't'), 'https://b.r2.cloudflarestorage.com/v.mp4?sig');
  assert.strictEqual(detectHoster('https://dsvplay.com/e/abc'), 'doodstream');
});

test('turboembed: chiffrement du slug identique au lecteur, aller-retour', () => {
  const turbo = require('../src/streaming/hosterTurbo');
  const day = Date.UTC(2026, 10, 22, 12);
  // Valeur relevee dans le navigateur le 2026-11-22 pour /1h1i.
  assert.strictEqual(turbo.encrypt('1h1i', 'turboembed.com', day), 'cec023d1e003a8ab0568ded4bef57900');
  assert.strictEqual(turbo.decrypt(turbo.encrypt('{"stream":{}}', 'turboembed.com', day), 'turboembed.com', day), '{"stream":{}}');
  assert.strictEqual(detectHoster('https://turboembed.com/1h1i'), 'turboembed');
});

test('vidmoly: domaines parques ou bugues lus sur vidmoly.biz, miroirs reconnus', () => {
  const { vidmolyPage } = require('../src/streaming/hosterExtract');
  assert.strictEqual(vidmolyPage('http://vidmoly.me/embed-abc.html'), 'https://vidmoly.biz/embed-abc.html');
  assert.strictEqual(vidmolyPage('https://vidmoly.to/embed-abc.html'), 'https://vidmoly.biz/embed-abc.html');
  assert.strictEqual(vidmolyPage('https://voembed.net/embed-abc.html'), 'https://voembed.net/embed-abc.html');
  assert.strictEqual(detectHoster('https://voembed.net/embed-abc.html'), 'vidmoly');
});

test('Earnvids et ses domaines anonymes ont un extracteur local', () => {
  const { hasLocalExtractor } = require('../src/streaming/hosterExtract');
  assert.strictEqual(detectHoster('https://morencius.com/embed/abc'), 'earnvids');
  assert.strictEqual(detectHoster('https://callistanise.com/v/abc'), 'earnvids');
  assert.ok(hasLocalExtractor('https://smoothpre.com/embed/abc'));
});

test('Stream Origin: donnees du lecteur lues dans la page', () => {
  const { streamOriginData } = require('../src/streaming/hosterExtract');
  const page = (json) => `<script id="so-play" type="application/json">${json}</script>`;
  assert.deepStrictEqual(streamOriginData(page('{"data":{"ad":"j","view":"v","hls":""}}')), { ad: 'j', view: 'v', hls: '' });
  assert.strictEqual(streamOriginData(page('{"error":"No file"}')), null);
  assert.strictEqual(streamOriginData('<html></html>'), null);
});
