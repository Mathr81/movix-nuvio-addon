/**
 * Turboembed (turboembed.com/<slug>), servi derriere les liens seekstreaming.
 *
 * Le lecteur chiffre le slug en AES-128-CBC (cle = points de code de caracteres Unicode
 * + numero du jour UTC, IV = emojis + nom d'hote), appelle `/api/stream/tracking?c=<hex>`
 * et lit les URL du flux, chiffrees de meme, dans l'en-tete `x-tracking` d'une reponse 204.
 * `stream.hls` est un master HLS direct qui n'exige que le Referer turboembed.
 */
const axios = require('axios');
const crypto = require('crypto');

const KEY_CHARS = ['𝕊', '𝔼', '𝕮', '𝚁', '𝔼', '𝚃', '𝓚', '𝓔', '𝓨', '𝟙', '𝟚', '𝟛'];
const SALT_CHARS = ['🔐', '🗝️', '🔑', '🚪', '🛡️', '⚡'];
const hexOf = (chars) => chars.map((c) => c.codePointAt(0).toString(16)).join('');

function key(now = Date.now()) {
  return Buffer.from((hexOf(KEY_CHARS) + Math.floor(now / 864e5).toString(16)).slice(0, 32).padEnd(32, '0'), 'hex');
}
function iv(host) {
  const t = hexOf(SALT_CHARS) + Buffer.from(host, 'utf8').toString('hex');
  return Buffer.from(t.length > 32 ? t.slice(0, 32) : t.padEnd(32, '0'), 'hex');
}
function encrypt(text, host, now) {
  const c = crypto.createCipheriv('aes-128-cbc', key(now), iv(host));
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('hex');
}
function decrypt(hex, host, now) {
  const d = crypto.createDecipheriv('aes-128-cbc', key(now), iv(host));
  return Buffer.concat([d.update(Buffer.from(hex, 'hex')), d.final()]).toString('utf8');
}

async function extract(embedUrl, userAgent) {
  const { origin, hostname, pathname } = new URL(embedUrl);
  const slug = pathname.split('/').filter(Boolean).pop();
  if (!slug) return { ok: false, reason: 'no-url-field' };
  const res = await axios.get(`${origin}/api/stream/tracking?c=${encrypt(slug, hostname)}`, {
    timeout: 8000,
    validateStatus: (s) => s < 500,
    headers: { 'User-Agent': userAgent, Referer: embedUrl },
  });
  const sealed = res.headers['x-tracking'];
  if (!sealed) return { ok: false, reason: res.status === 404 ? 'deleted' : 'no-url-field' };
  const stream = JSON.parse(decrypt(sealed, hostname))?.stream || {};
  const url = [stream.hls, stream.tiktok, stream.direct].find((u) => typeof u === 'string' && /^https?:\/\//.test(u));
  return url ? { ok: true, url, origin } : { ok: false, reason: 'no-url-field' };
}

module.exports = { extract, encrypt, decrypt };
