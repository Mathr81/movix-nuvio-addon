const axios = require('axios');
const zlib = require('zlib');
const { promisify } = require('util');
const config = require('../../core/config');
const cache = require('../../core/cache');
const { decodeSubtitle, toCleanVtt } = require('./vtt');

const gunzip = promisify(zlib.gunzip);

const PROVIDERS = [require('./vdrk'), require('./opensubtitles')];

/**
 * Sous-titres de plusieurs fournisseurs (cf. mergeTracks). SUBTITLE_PROVIDERS donne
 * l'ordre: le premier fournit, les suivants servent de repli, langue par langue.
 */
function activeProviders() {
  const order = config.SUBTITLE_PROVIDERS;
  return order
    .map((id) => PROVIDERS.find((p) => p.id === id.toLowerCase()))
    .filter(Boolean);
}

/**
 * En-tetes attendus par l'hote qui sert le fichier: chaque fournisseur a les siens, et la
 * route de conversion ne recoit qu'une URL, sans savoir d'ou elle vient.
 */
function headersFor(url) {
  const provider = PROVIDERS.find((p) => p.host && String(url).includes(p.host));
  return (provider || PROVIDERS[PROVIDERS.length - 1]).headers;
}

/**
 * Hotes vers lesquels la route de conversion accepte de relayer.
 *
 * Sans cette borne, `/subtitle/<url>` serait un proxy HTTP ouvert. La liste est DERIVEE
 * des fournisseurs: elle etait auparavant ecrite en dur dans server.js, et ajouter vdrk
 * s'y heurtait a un 403 sans rapport apparent avec le nouveau fournisseur.
 */
function isAllowedHost(hostname) {
  const host = String(hostname).toLowerCase();
  return PROVIDERS.some((p) => p.host && (host === p.host || host.endsWith(`.${p.host}`)));
}

/**
 * Telecharge une piste et renvoie du WebVTT propre.
 *
 * Trois formes possibles a l'entree: du WebVTT (vdrk), du SRT, ou un .gz contenant du SRT
 * (OpenSubtitles). Stremio/Nuvio ne savent lire que la premiere, d'ou ce passage par
 * notre propre serveur.
 */
async function fetchAsVtt(downloadUrl) {
  const cacheKey = `sub:${downloadUrl}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const { data } = await axios.get(downloadUrl, {
    headers: headersFor(downloadUrl),
    responseType: 'arraybuffer',
    timeout: 15000,
  });

  let buffer = Buffer.from(data);
  // Magic number gzip (1f 8b) -- certains miroirs servent le .srt deja decompresse.
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
    buffer = await gunzip(buffer);
  }

  const { vtt, removed } = toCleanVtt(decodeSubtitle(buffer));
  if (removed > 0) {
    console.log(`[subtitles] ${removed} replique(s) publicitaire(s) retiree(s) de ${downloadUrl.slice(0, 80)}`);
  }
  cache.set(cacheKey, vtt, config.CACHE_TTL_MS);
  return vtt;
}

/**
 * URL de notre route de conversion pour une piste.
 *
 * La source voyage dans le CHEMIN, encodee en base64url, et l'URL se termine par ".vtt".
 * Elle transitait auparavant par un parametre de requete (`?src=...`), ce qui la rendait
 * tributaire de tout ce qui touche a la query en route -- lecteur qui la tronque, proxy
 * inverse qui la reecrit -- et se soldait par un 400 sans explication. Un chemin opaque
 * ne peut pas etre mal interprete, et l'extension rassure les lecteurs qui la verifient.
 *
 * Les pistes vdrk sont deja du WebVTT et seraient jouables en direct; elles passent quand
 * meme par ici, pour le retrait des publicites et pour ne dependre que d'un seul chemin
 * eprouve (PUBLIC_URL, cache, en-tetes).
 */
function subtitleUrl(publicBaseUrl, downloadUrl) {
  return `${publicBaseUrl}/subtitle/${Buffer.from(downloadUrl, 'utf8').toString('base64url')}.vtt`;
}

/**
 * Lit ce qu'une URL `/subtitle/<...>.vtt` transporte.
 * Les liens emis du temps du calage portaient `[url, kind, ref]`: ils sont encore dans des
 * lecteurs, on en garde l'URL.
 */
function readPayload(encoded) {
  let decoded;
  try {
    decoded = Buffer.from(String(encoded).replace(/\.vtt$/i, ''), 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!decoded.startsWith('[')) return { url: decoded };
  try {
    const [url] = JSON.parse(decoded);
    return { url };
  } catch {
    return null;
  }
}

/** Recherche chez un fournisseur, memoisee et tolerante a l'echec. */
async function searchWith(provider, { type, tmdbId, season, episode, langs }) {
  const key = `subs:${provider.id}:${type}:${tmdbId}:${season ?? '-'}:${episode ?? '-'}`;
  return cache.wrap(key, config.CACHE_TTL_MS, config.CACHE_EMPTY_TTL_MS, () =>
    provider.search({ type, tmdbId, season, episode, langs }).catch((err) => {
      console.warn(`[subtitles] ${provider.name} a echoue tmdbId=${tmdbId}: ${err.message}`);
      return [];
    }),
  );
}

/**
 * Pistes disponibles pour un titre, deja triees et bornees par langue.
 *
 * Separee de la mise en forme Stremio parce que les MEMES pistes doivent pouvoir etre
 * servies sous plusieurs habillages: une fois pour la ressource `subtitles`, une fois
 * rattachees a chaque flux (chacune portant alors l'identifiant de SON flux).
 */
async function collectTracks({ type, tmdbId, season, episode }) {
  if (!config.SUBTITLES_ENABLED) return [];

  const wanted = config.SUBTITLE_LANGS;
  const providers = activeProviders();
  // Tous en parallele: le repli est deja la si le premier n'a rien dans une langue.
  const results = await Promise.all(
    providers.map((provider) => searchWith(provider, { type, tmdbId, season, episode, langs: wanted })),
  );

  const tracks = mergeTracks(
    providers.map((provider, i) => ({ provider, found: results[i] })),
    wanted,
    Math.max(config.SUBTITLES_PER_LANG, 1),
  );
  const origine = providers
    .map((provider) => `${provider.name}:${tracks.filter((t) => t.provider === provider.name).length}`)
    .join(', ');
  console.log(`[subtitles] tmdbId=${tmdbId} ${tracks.length} piste(s) (${origine})`);
  return tracks;
}

/**
 * Par langue: chaque fournisseur trie ses pistes (malentendants en dernier, puis son
 * score), une seule par release. La langue est servie par le PREMIER fournisseur de
 * SUBTITLE_PROVIDERS qui en a; les suivants ne servent que s'il n'a rien dans cette langue.
 *
 * Ni alternance ni complement: mesure sur l'audio de 5 titres (2026-12-15), chaque piste
 * vdrk etait soit la copie d'un fichier OpenSubtitles (meme calage, meme nombre de
 * repliques), soit inutilisable (fichier tronque, decale de 20 s, autre episode), et vdrk
 * ne dit rien qui permette de les trier. Completer avec lui ajoutait doublons et erreurs.
 */
function mergeTracks(byProvider, wanted, perLang) {
  const tracks = [];
  for (const lang of wanted) {
    const lists = byProvider.map(({ provider, found }) => {
      const seen = new Set();
      return found
        .filter((item) => item.lang === lang)
        .sort((a, b) => (a.hi === b.hi ? b.score - a.score : a.hi ? 1 : -1))
        .filter((item) => !item.release || (!seen.has(item.release) && seen.add(item.release)))
        .map((item) => ({ ...item, provider }));
    });
    const picked = (lists.find((list) => list.length > 0) || []).slice(0, perLang);
    // Malentendants: apres toutes les pistes normales, quel que soit le fournisseur.
    picked.sort((a, b) => (a.hi === b.hi ? 0 : a.hi ? 1 : -1));
    picked.forEach((entry, index) => {
      tracks.push({
        id: `movix-${lang}-${index + 1}-${entry.provider.id}`,
        lang,
        url: entry.url,
        provider: entry.provider.name,
      });
    });
  }
  return tracks;
}

/**
 * Pistes au format Stremio.
 *
 * Le champ `lang` est un CODE. La specification dit qu'un libelle libre est affiche tel
 * quel, mais Nuvio, lui, normalise et rend "inconnu" tout ce qu'il ne reconnait pas --
 * c'est ce qui arrivait quand on suffixait les pistes ("fre (2)"). D'ou le defaut a un
 * code pur, et le libelle du fournisseur derriere un reglage.
 */
function toStremio(tracks, publicBaseUrl) {
  return tracks.map((track) => ({
    id: track.id,
    lang: config.SUBTITLE_PROVIDER_LABEL ? `${track.lang} · ${track.provider}` : track.lang,
    url: subtitleUrl(publicBaseUrl, track.url),
  }));
}

/** Liste de sous-titres au format Stremio, pour la ressource `subtitles`. */
async function buildSubtitles({ type, tmdbId, season, episode, publicBaseUrl }) {
  return toStremio(await collectTracks({ type, tmdbId, season, episode }), publicBaseUrl);
}

module.exports = { PROVIDERS, buildSubtitles, collectTracks, mergeTracks, fetchAsVtt, readPayload, subtitleUrl, isAllowedHost };
