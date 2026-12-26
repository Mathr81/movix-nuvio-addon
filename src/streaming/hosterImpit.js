/**
 * Hebergeurs qui refusent un client HTTP "Node" sur son empreinte TLS (JA3/JA4): fsvid,
 * vidzy, DoodStream. `impit` (Rust, napi) rejoue la poignee de main TLS et HTTP/2 de Chrome.
 *
 *  - fsvid / vidzy: page lisible depuis le VPS avec l'empreinte Chrome; le m3u8 est dans un
 *    script "packer" (`sources:[{src:"..."}]`), a cote d'un leurre `/troll/`. Vidzy l'ecrit en
 *    clair depuis 12/2026 (`SRC="https:\/\/..."`); sa signature `s=&e=` doit suivre chaque
 *    playlist et segment, ce que fait deja le proxy de flux (resolveChild).
 *  - DoodStream: la page ne repond qu'a une IP residentielle -> tunnel NAS (SIMKL_PROXY_URL),
 *    et la video est liee a cette IP: la lecture passe donc aussi par le tunnel (allVia).
 */
const config = require('../core/config');

const PASS_MD5 = /\/pass_md5\/[\w-]+\/([\w-]+)/;
const DS_PLAYER = /dsplayer\.hotkeys[^']+'(\/[^']+)'/;

const clients = new Map();
function client(viaNas) {
  const proxy = viaNas ? config.SIMKL_PROXY_URL : '';
  if (viaNas && !proxy) throw Object.assign(new Error('SIMKL_PROXY_URL absent'), { reason: 'no-tunnel' });
  if (!clients.has(proxy)) {
    const { Impit } = require('impit');
    // impit ne connait pas `socks5h`: la resolution DNS distante est de toute facon la sienne.
    const proxyUrl = proxy ? proxy.replace(/^socks5h:/, 'socks5:') : undefined;
    clients.set(proxy, new Impit({ browser: 'chrome', ignoreTlsErrors: true, timeout: 12000, ...(proxyUrl ? { proxyUrl } : {}) }));
  }
  return clients.get(proxy);
}

async function get(url, { referer, viaNas } = {}) {
  const res = await client(viaNas).fetch(url, { headers: referer ? { Referer: referer } : {} });
  const text = await res.text();
  if (res.status === 404 || res.status === 410) throw Object.assign(new Error(`HTTP ${res.status}`), { deleted: true });
  if (res.status >= 400) throw Object.assign(new Error(`HTTP ${res.status}`), { response: { status: res.status } });
  return { text, url: res.url || url };
}

/** Texte brut d'une URL avec l'empreinte Chrome, en-tetes donnes (proxy de flux, Vodix). */
async function fetchText(url, headers = {}, { method = 'GET', body } = {}) {
  const res = await client(false).fetch(url, { method, headers, ...(body ? { body } : {}) });
  return { status: res.status, text: await res.text() };
}

/** m3u8 d'une page fsvid/vidzy: premier `src`/`file` en .m3u8 des scripts packer, leurre exclu. */
function packedSource(html, unpackPacker) {
  const blocks = [html, ...[...html.matchAll(/eval\(function\(p,a,c,k[\s\S]*?<\/script>/g)].map((m) => unpackPacker(m[0]) || '')];
  for (const js of blocks) {
    for (const m of js.matchAll(/(?:(?:src|file)\s*:|\bSRC\s*=)\s*["']([^"']+\.m3u8[^"']*)["']/g)) {
      const url = m[1].replace(/\\\//g, '/');
      if (!/\/troll\//i.test(url)) return url;
    }
  }
  return null;
}

async function extractPacked(embedUrl, unpackPacker) {
  const origin = new URL(embedUrl).origin;
  const { text } = await get(embedUrl, { referer: `${origin}/` });
  const url = packedSource(text, unpackPacker);
  return url ? { ok: true, url, origin } : { ok: false, reason: 'no-url-field' };
}

/** Chemin `/pass_md5/...` et jeton d'une page DoodStream, ou null. */
function doodPass(html) {
  const path = html.match(PASS_MD5)?.[0] || html.match(DS_PLAYER)?.[1];
  if (!path) return null;
  const token = html.match(/[?&]token=([\w-]+)/)?.[1] || path.replace(/\/$/, '').split('/').pop();
  return { path, token };
}

/** URL video finale, comme le lecteur: base + 10 caracteres + jeton (sauf stockage R2). */
function doodVideoUrl(base, token, now = Date.now()) {
  if (base.includes('cloudflarestorage.')) return base;
  return `${base}${Math.random().toString(36).slice(2, 12).padEnd(10, 'x')}?token=${token}&expiry=${now}`;
}

async function extractDood(embedUrl) {
  let page = await get(embedUrl, { referer: `${new URL(embedUrl).origin}/`, viaNas: true });
  let pass = doodPass(page.text);
  // Depuis 2026-12, Dood pose un captcha Turnstile avant la lecture: rien a lire sans humain.
  if (!pass && /turnstile/i.test(page.text)) return { ok: false, reason: 'captcha' };
  if (!pass) {
    // Miroirs: la page d'accueil n'est qu'un cadre vers le vrai lecteur.
    const iframe = page.text.match(/<iframe[^>]*\ssrc=["']([^"']+)["']/i)?.[1];
    if (!iframe) return { ok: false, reason: /File not found|not found|deleted/i.test(page.text) ? 'deleted' : 'no-url-field' };
    page = await get(new URL(iframe, page.url).href, { referer: embedUrl, viaNas: true });
    pass = doodPass(page.text);
    if (!pass) return { ok: false, reason: 'no-url-field' };
  }
  const origin = new URL(page.url).origin;
  const base = (await get(new URL(pass.path, origin).href, { referer: page.url, viaNas: true })).text.trim();
  if (!/^https?:\/\//.test(base)) return { ok: false, reason: 'no-url-field' };
  return { ok: true, url: doodVideoUrl(base, pass.token), origin };
}

module.exports = { fetchText, extractPacked, extractDood, packedSource, doodPass, doodVideoUrl };
