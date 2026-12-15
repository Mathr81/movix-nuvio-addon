const crypto = require('crypto');
const config = require('../core/config');
const { mainApi } = require('../integrations/movixClient');
const streamProxy = require('../streaming/streamProxy');
const { fetchText } = require('../streaming/hosterImpit');
const log = require('../core/log');

/**
 * Vodix: les videos hebergees par Movix lui-meme (HLS, sans pub, jusqu'a la 4K).
 * Meme parcours que l'appli tele (app-tv VodixSources.kt):
 *
 *  1. `GET /api/vodix/movie/:id` ou `/tv/:id/:s/:e` -> `{ base, sources: [{ code, quality, language }] }`;
 *  2. `GET <base>/e/<code>/challenge` -> `{ challenge, bits, url }`;
 *  3. preuve de travail: le nombre dont le SHA-256 de "challenge:nombre" commence par
 *     `bits` bits a zero;
 *  4. `POST <url>` -> adresse du manifeste, valable 8 h et LIEE A L'IP qui a fait l'echange.
 *
 * Vodix refuse (403) un Origin hors des domaines Movix: on rejoue SPOOFED_ORIGIN, comme
 * pour la Main API. Le manifeste etant lie a l'IP du VPS, tout passe par notre proxy.
 * Cloudflare refuse aussi (403) l'empreinte TLS de Node sur vodix.top: defi, echange et
 * playlists passent par impit (Chrome). Les segments, sur un autre CDN, n'en ont pas besoin.
 */
const MAX_SOURCES = 8; // comme le site
const MAX_BITS = 24; // au-dela, le calcul bloquerait la fiche (le site plafonne a 32)
const CODE = /^[A-Za-z0-9_-]{4,64}$/;
const LANGUAGE_RANK = ['MULTI', 'VFF', 'TRUEFRENCH', 'VF', 'FRENCH', 'VFQ', 'VOSTFR', 'VO'];
const SUB_LANGS = { fre: 'fre', fra: 'fre', fr: 'fre', eng: 'eng', en: 'eng', spa: 'spa', es: 'spa', ita: 'ita', it: 'ita', ger: 'ger', deu: 'ger', de: 'ger', por: 'por', pt: 'por', ara: 'ara', ar: 'ara', jpn: 'jpn', ja: 'jpn', kor: 'kor', ko: 'kor' };

const origin = () => config.SPOOFED_ORIGIN.replace(/\/+$/, '');

function heightOf(quality) {
  const text = String(quality || '').toLowerCase();
  if (/2160|4k|uhd/.test(text)) return 2160;
  return Number(text.match(/(\d{3,4})p/)?.[1]) || 0;
}

function rankOf(language) {
  const i = LANGUAGE_RANK.indexOf(String(language || '').toUpperCase());
  return i < 0 ? LANGUAGE_RANK.length : i;
}

/** Adresse de `path` sur l'hote de `base`, ou null si elle mene ailleurs. */
function sameOrigin(base, path) {
  try {
    const url = new URL(path, base);
    return url.origin === new URL(base).origin ? url : null;
  } catch {
    return null;
  }
}

/** Nonce dont le SHA-256 de "challenge:nonce" commence par `bits` bits a zero. Rend la main toutes les 20 000 tentatives. */
async function solve(challenge, bits) {
  const want = Math.max(0, Math.min(MAX_BITS, Number(bits) || 0));
  if (want === 0) return '0';
  const limit = 2 ** (32 - want);
  for (let nonce = 0; ; nonce += 1) {
    if (crypto.createHash('sha256').update(`${challenge}:${nonce}`).digest().readUInt32BE(0) < limit) return String(nonce);
    if (nonce % 20000 === 19999) await new Promise((resolve) => setImmediate(resolve));
  }
}

/** JSON d'une URL de vodix.top, en TLS Chrome. */
async function getJson(url, headers, init) {
  const { status, text } = await fetchText(url, headers, init);
  if (status >= 400) throw new Error(`Request failed with status code ${status}`);
  return JSON.parse(text);
}

async function manifest(base, code) {
  const headers = { Origin: origin(), Referer: `${origin()}/` };
  const gateUrl = sameOrigin(base, `/e/${code}/challenge`);
  const gate = await getJson(gateUrl.href, headers);
  const exchange = gate?.url && sameOrigin(base, gate.url);
  if (!gate?.challenge || !exchange) throw new Error('defi illisible');
  if (Number(gate.bits) > MAX_BITS) throw new Error(`defi trop couteux (${gate.bits} bits)`);
  const nonce = await solve(gate.challenge, gate.bits);
  const answer = await getJson(exchange.href, { ...headers, 'Content-Type': 'application/json' }, {
    method: 'POST',
    body: JSON.stringify({ challenge: gate.challenge, nonce }),
  });
  const url = answer?.url && sameOrigin(base, answer.url);
  if (!url) throw new Error('reponse sans adresse de lecture');
  return url;
}

const proxied = (url, spec) => (config.STREAM_PROXY_ENABLED ? streamProxy.proxyUrl(url, spec) : url);
const playHeaders = () => ({ referer: `${origin()}/` });

/** Pistes texte de `subtitles.json` et `external-subtitles`, servies a cote du manifeste (meme jeton). */
async function subtitles(manifestUrl) {
  const lists = await Promise.all(
    ['subtitles.json', 'external-subtitles'].map((name) =>
      getJson(new URL(name, manifestUrl).href, playHeaders()).catch(() => null),
    ),
  );
  const tracks = lists
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter((t) => typeof t?.url === 'string' && t.format !== 'bitmap')
    .map((t) => ({ track: t, url: sameOrigin(manifestUrl.href, t.url) }))
    .filter(({ url }) => url)
    // Le francais d'abord, les "forces" apres les complets.
    .sort((a, b) => (SUB_LANGS[a.track.language] === 'fre' ? 0 : 1) - (SUB_LANGS[b.track.language] === 'fre' ? 0 : 1) || !!a.track.forced - !!b.track.forced);
  return tracks.map(({ track, url }, index) => ({
    id: `vodix-${index}`,
    url: proxied(url.href, { headers: playHeaders(), rules: [{ match: '.', contentType: 'text/vtt', chromeTls: true }] }),
    lang: SUB_LANGS[String(track.language || '').toLowerCase()] || 'und',
  }));
}

async function open(base, item) {
  const url = await manifest(base, item.code);
  return {
    url: proxied(url.href, { headers: playHeaders(), chromeTls: true }),
    sourceName: 'Vodix',
    player: 'Vodix',
    lang: item.language,
    quality: item.quality || undefined,
    direct: true,
    subtitles: await subtitles(url).catch(() => []), // un echec des sous-titres ne retire pas la source
  };
}

async function getStreams({ tmdbId, type, season, episode }) {
  const path = type === 'movie' ? `/api/vodix/movie/${tmdbId}` : `/api/vodix/tv/${tmdbId}/${season || 1}/${episode || 1}`;
  try {
    const { data } = await mainApi.get(path);
    const base = data?.base;
    if (!/^https:\/\//.test(base || '')) return [];
    const listed = (Array.isArray(data.sources) ? data.sources : [])
      .filter((s) => CODE.test(s?.code || ''))
      .sort((a, b) => heightOf(b.quality) - heightOf(a.quality) || rankOf(a.language) - rankOf(b.language))
      .slice(0, MAX_SOURCES);
    if (listed.length === 0) {
      log.ok('Vodix', tmdbId, 'rien');
      return [];
    }
    const settled = await Promise.allSettled(listed.map((item) => open(base, item)));
    const items = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const failed = settled.filter((r) => r.status === 'rejected').map((r) => r.reason?.message);
    log.ok('Vodix', tmdbId, `${type === 'movie' ? '' : `S${season}E${episode}: `}${items.length}/${listed.length} video(s)${failed.length ? ` (${failed.join(', ')})` : ''}`);
    return items;
  } catch (err) {
    log.fail('Vodix', tmdbId, err);
    return [];
  }
}

module.exports = { name: 'Vodix', getStreams, solve, heightOf };
