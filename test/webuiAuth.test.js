const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/core/config');
const auth = require('../src/webui/auth');

test('session: jeton valide, falsifie, expire, ou signe avec un autre mot de passe', () => {
  config.WEBUI_PASSWORD = 'secret-1';
  const token = auth.makeToken(1000);
  assert.ok(auth.readToken(token, 2000));
  assert.strictEqual(auth.readToken(token.replace(/^1000/, '1001'), 2000), null);
  assert.strictEqual(auth.readToken(token, 1000 + 181 * 86400000), null);
  assert.strictEqual(auth.readToken('n.importe.quoi', 2000), null);
  config.WEBUI_PASSWORD = 'secret-2';
  assert.strictEqual(auth.readToken(token, 2000), null);
});

test('retour apres connexion: chemins locaux seulement', () => {
  assert.strictEqual(auth.safeNext('/ui/#/logs'), '/ui/#/logs');
  assert.strictEqual(auth.safeNext('//evil.example/'), '/ui/');
  assert.strictEqual(auth.safeNext('/\\evil.example'), '/ui/');
  assert.strictEqual(auth.safeNext('https://evil.example'), '/ui/');
  assert.strictEqual(auth.safeNext(undefined), '/ui/');
});
