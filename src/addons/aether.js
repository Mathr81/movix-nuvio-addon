const config = require('../core/config');
const log = require('../core/log');
const kit = require('./kit');

/**
 * Aether (aether.ist, ex aether.bar) -- plusieurs serveurs derriere le meme site, chacun
 * avec sa propre facon de rendre le flux:
 *
 *  - aurora (tik.<domaine>)    : liste `streams` (m3u8), comme gallic;
 *  - love   (love.<domaine>)   : renvoie une URL de fichier mp4 (c.ravenflix.st);
 *  - lul    (lul.<domaine>)    : renvoie une URL intermediaire qui repond 302 vers le master;
 *  - lil, meridian              : une URL de flux sur un CDN tiers, qui n'accepte que
 *                                l'Origin de son propre lecteur (cf. cdnHeaders);
 *  - gallic (AETHER_GALLIC_API): la source VF du site. Seul serveur a ne pas etre sur le
 *                                domaine d'API des autres, et seul a rendre PLUSIEURS flux
 *                                d'un coup, un par fournisseur.
 *
 * Point commun: les segments ne sortent que si la requete porte l'Origin du site
 * et le Referer de la page du media. C'est le proxy de flux qui s'en charge.
 *
 * Films ET series: la seule difference est la forme de l'URL, `/movie/<tmdbId>` d'un cote,
 * `/tv/<tmdbId>/<saison>/<episode>` de l'autre -- tous les serveurs partagent ce schema.
 */

const API_TIMEOUT_MS = 10000;

function siteOrigin() {
  return config.AETHER_SITE_ORIGIN.replace(/\/+$/, '');
}

/**
 * Chemin d'API du titre demande. Les numeros de saison et d'episode s'y ecrivent tels
 * quels, comme le site le fait: `/tv/273240/1/1` pour S01E01.
 */
function mediaPath({ type, tmdbId, season, episode }) {
  return type === 'series' ? `/tv/${tmdbId}/${season}/${episode}` : `/movie/${tmdbId}`;
}

/**
 * URL de la page du media, telle que le site l'affiche -- c'est elle le Referer attendu.
 * Pour une serie, la page descend jusqu'a l'episode, designe par les ids TMDB internes
 * (et non par ses numeros): `/media/tmdb-tv-273240-off-campus/421523/7061243`.
 */
function mediaPageUrl({ type, tmdbId, slug, seasonId, episodeId }) {
  const kind = type === 'series' ? 'tv' : 'movie';
  const page = `${siteOrigin()}/media/tmdb-${kind}-${tmdbId}-${slug || kind}`;
  return type === 'series' && seasonId && episodeId ? `${page}/${seasonId}/${episodeId}` : page;
}

function apiHeaders(refererUrl) {
  return { accept: '*/*', origin: siteOrigin(), referer: refererUrl };
}

/** Corps JSON d'un appel d'API reussi, `null` sinon (404 = rien pour ce titre). */
async function apiGet(http, url, refererUrl) {
  const { data, status } = await http.get(url, { headers: apiHeaders(refererUrl), validateStatus: () => true });
  return status === 200 && data && typeof data === 'object' ? data : null;
}

/** Lil et Meridian nomment les series `show`: `/show/<id>/<saison>/<episode>`. */
function showPath(path) {
  return path.replace(/^\/tv\//, '/show/');
}

/** En-tetes de lecture pour un CDN tiers qui n'accepte que l'Origin de son lecteur. */
function cdnHeaders(origin) {
  const base = String(origin).replace(/\/+$/, '');
  return {
    accept: '*/*',
    'accept-language': kit.ACCEPT_LANGUAGE,
    origin: base,
    referer: `${base}/`,
    'user-agent': kit.BROWSER_UA,
    ...kit.chromeHints(),
  };
}

/**
 * En-tetes de LECTURE, rejoues par le proxy sur la playlist puis sur chaque segment.
 * Plus complets que ceux des appels d'API: les CDN filtrent aussi sur les Client Hints.
 */
function playbackHeaders(refererUrl) {
  return {
    accept: '*/*',
    'accept-language': kit.ACCEPT_LANGUAGE,
    origin: siteOrigin(),
    referer: refererUrl,
    'user-agent': kit.BROWSER_UA,
    ...kit.chromeHints(),
  };
}

const PROXY_SPEC_RULES = [
  {
    // Aurora sert ses segments deguises en images TikTok, precedees de 8 octets d'amorce
    // qu'aucun demuxeur ne sait lire: on les retire et on retablit le vrai type MIME.
    match: 'tiktokcdn\\.com|origin\\.image',
    skipBytes: 8,
    contentType: 'video/mp2t',
  },
  {
    // Meridian (CDN kaxate): segments MPEG-TS intacts mais etiquetes image/jpeg.
    match: 'kaxate\\.[a-z]+/.*\\.jpe?g(\\?|$)',
    contentType: 'video/mp2t',
  },
];

/** Premiere URL .m3u8 trouvee dans un JSON, quelle que soit la cle utilisee. */
function findM3u8(data, rawBody) {
  for (const key of ['url', 'file', 'src', 'stream', 'link']) {
    const value = data?.[key];
    if (typeof value === 'string' && value.includes('.m3u8')) return value.replace(/\\\//g, '/');
  }
  const match = /(https?:\/\/[^\s"']+\.m3u8[^\s"']*)/.exec(String(rawBody || '').replace(/\\\//g, '/'));
  return match ? match[1] : null;
}

/** Resolution annoncee dans un libelle libre ("Full HD 1080p", "VF 720p"). */
function resolutionIn(label) {
  return /\b(2160p?|1440p?|1080p?|720p?|480p?|360p?|4k)\b/i.exec(String(label || ''))?.[1];
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Extensions a deux niveaux: dans "example.co.uk", le nom du service est "example".
const SECOND_LEVEL = /^(co|com|net|org|ac|gov|edu)$/i;

/** Nom du service derriere une URL: "sfy-01-fr.vidsonic.net" -> "Vidsonic". */
function hostLabel(url) {
  try {
    const parts = new URL(url).hostname.replace(/^www\./, '').split('.');
    let index = Math.max(parts.length - 2, 0);
    if (index > 0 && SECOND_LEVEL.test(parts[index])) index -= 1;
    return capitalize(parts[index]);
  } catch {
    return undefined;
  }
}

/**
 * De quel fournisseur vient ce flux. Gallic en agrege plusieurs: sans cette etiquette,
 * deux liens de qualites voisines sont indiscernables dans la liste, et l'elagage des
 * redondants supprimerait un repli au lieu d'un doublon.
 *
 * L'API ne nomme pas toujours ses fournisseurs: elle les NUMEROTE ("1", "2", "3"). Un rang
 * ne distingue rien pour qui lit la liste -- le domaine qui sert le flux, lui, nomme le
 * service. On ne retient donc le champ `provider` que s'il porte un vrai nom.
 */
function providerOf(stream) {
  const named = String(stream.provider ?? '').trim();
  if (/[a-z]{3}/i.test(named)) return capitalize(named.slice(0, 24));
  return hostLabel(stream.url);
}

/** Liste `streams` commune a gallic et aurora: `{success, streams:[{url, title, provider}]}`. */
function streamList(data) {
  if (!data?.success || !Array.isArray(data.streams)) return null;
  return data.streams
    .filter((stream) => typeof stream?.url === 'string' && /^https?:\/\//i.test(stream.url))
    .map((stream) => ({
      url: stream.url,
      variant: providerOf(stream),
      // Le libelle annonce parfois la resolution: elle sert de repli si la mesure de debit
      // n'aboutit pas (elle est sinon lue dans le master HLS, plus sure).
      quality: resolutionIn(stream.title),
    }));
}

const SERVERS = {
  aurora: {
    label: 'Aurora',
    lang: () => config.AETHER_LANG,
    async resolve({ http, path, refererUrl }) {
      const { data, status } = await http.get(`https://tik.${config.AETHER_API_DOMAIN}${path}`, {
        headers: apiHeaders(refererUrl),
        validateStatus: () => true,
      });
      // Un seul flux, nomme "TIK" par l'API: le nom du serveur suffit.
      return status === 200 ? streamList(data)?.map(({ url }) => url) : null;
    },
  },

  love: {
    label: 'Love',
    lang: () => config.AETHER_LANG,
    async resolve({ http, path, refererUrl }) {
      const { data, status } = await http.get(`https://love.${config.AETHER_API_DOMAIN}${path}`, {
        headers: apiHeaders(refererUrl),
        validateStatus: () => true,
      });
      return status === 200 && typeof data?.stream === 'string' ? data.stream : null;
    },
  },

  lul: {
    label: 'Lul',
    lang: () => config.AETHER_LANG,
    async resolve({ http, path, refererUrl }) {
      const { data, status } = await http.get(`https://lul.${config.AETHER_API_DOMAIN}${path}`, {
        headers: apiHeaders(`${refererUrl}?r=%2Fsettings%2Fsource%2Fembeds`),
        validateStatus: () => true,
      });
      if (status !== 200 || !data?.stream) return null;

      // L'URL intermediaire ne sert qu'a porter une redirection: c'est sa cible qu'il faut
      // remettre au lecteur, pas elle (le 302 ne survit pas au passage dans le proxy HLS).
      const redirect = await http.get(data.stream, {
        headers: apiHeaders(refererUrl),
        maxRedirects: 0,
        validateStatus: () => true,
      });
      return redirect.headers?.location || (redirect.status < 400 ? data.stream : null);
    },
  },

  // Lil et Meridian: une URL de flux, sur un CDN tiers qui attend l'Origin de
  // son propre lecteur. Le site l'encapsule dans son proxy HLS (un navigateur ne peut ni
  // forger un Origin ni echapper au CORS); nous posons ces en-tetes directement.
  lil: {
    label: 'Lil',
    lang: () => config.AETHER_LANG,
    async resolve({ http, path, refererUrl }) {
      const data = await apiGet(http, `https://lil.${config.AETHER_API_DOMAIN}${showPath(path)}`, refererUrl);
      // CDN sans contrainte d'en-tetes: ceux du site suffisent.
      return typeof data?.stream?.url === 'string' ? data.stream.url : null;
    },
  },

  // 12/2026: le site lit `gh` en premier, mais son CDN est injoignable depuis le VPS;
  // lul, meridian, love, ly et link repondent 502.
  rock: {
    label: 'Rock',
    lang: () => config.AETHER_LANG,
    async resolve({ http, path, refererUrl }) {
      const data = await apiGet(http, `https://rock.${config.AETHER_API_DOMAIN}${path}`, refererUrl);
      return typeof data?.stream === 'string' ? { url: data.stream, headers: cdnHeaders('https://vidrock.to') } : null;
    },
  },

  meridian: {
    label: 'Meridian',
    lang: () => config.AETHER_LANG,
    async resolve({ http, path, refererUrl }) {
      const data = await apiGet(http, `https://meridian.${config.AETHER_API_DOMAIN}${showPath(path)}`, refererUrl);
      if (typeof data?.url !== 'string') return null;
      // La playlist n'a ni extension .m3u8 ni bon type MIME (text/html): sans indice, le
      // proxy la relayait telle quelle et le lecteur allait chercher les segments en
      // direct, sans en-tetes -- 403. Seule la playlist porte `token1=`, pas ses segments.
      return { url: data.url, headers: cdnHeaders(new URL(data.url).origin), playlistHints: ['token1='] };
    },
  },

  gallic: {
    label: 'Gallic',
    lang: () => config.AETHER_GALLIC_LANG,
    async resolve({ http, path, refererUrl }) {
      const base = config.AETHER_GALLIC_API.replace(/\/+$/, '');
      const { data, status } = await http.get(`${base}${path}`, {
        headers: {
          ...apiHeaders(`${refererUrl}?r=%2Fsettings%2Fsource%2Fembeds`),
          'accept-language': kit.ACCEPT_LANGUAGE,
          ...kit.chromeHints(),
        },
        validateStatus: () => true,
      });
      // Un seul appel, plusieurs fournisseurs: on les rend tous et on laisse le tri et
      // l'elagage communs decider lesquels valent la peine d'etre affiches.
      return status === 200 ? streamList(data) : null;
    },
  },
};

function selectedServers() {
  return config.AETHER_SERVERS.map((name) => [name.toLowerCase(), SERVERS[name.toLowerCase()]]).filter(
    ([name, server]) => {
      if (!server) console.warn(`[aether] serveur inconnu ignore: "${name}"`);
      return !!server;
    },
  );
}

// Un .env ecrit avant l'ajout d'un serveur fige AETHER_SERVERS sur une liste plus courte
// que ce qui est installe. Le serveur manquant disparait alors sans qu'aucune erreur ne le
// signale -- c'est exactement le cas de la source VF, qui se voit seulement a l'usage.
// Hors defaut par choix: love (CDN reserve a l'extension), aurora et gallic (vides en 11/2026).
const OPTIONAL = new Set(['love', 'aurora', 'gallic', 'lul', 'meridian']);
const unlisted = Object.keys(SERVERS).filter((name) => !OPTIONAL.has(name)).filter(
  (name) => !config.AETHER_SERVERS.some((listed) => listed.toLowerCase() === name),
);
if (unlisted.length > 0) {
  console.warn(`[aether] serveur(s) installes mais absents de AETHER_SERVERS: ${unlisted.join(', ')}`);
}

async function getStreams({ tmdbId, type, season, episode }) {
  if (type !== 'movie' && type !== 'series') return [];
  if (type === 'series' && (season == null || episode == null)) {
    log.ok('Aether', tmdbId, 'serie sans saison/episode: rien a demander');
    return [];
  }

  const { slug } = await kit.titleOf(type, tmdbId).catch(() => ({ slug: null }));

  // Les ids TMDB de la saison et de l'episode ne servent qu'a batir le Referer. Leur
  // absence ne doit donc pas empecher la resolution: on retombe sur la page du titre.
  const ref =
    type === 'series'
      ? await kit.episodeRef(tmdbId, season, episode).catch(() => ({ seasonId: null, episodeId: null }))
      : {};

  const refererUrl = mediaPageUrl({ type, tmdbId, slug, ...ref });
  const path = mediaPath({ type, tmdbId, season, episode });
  const label = type === 'series' ? `${tmdbId} S${season}E${episode}` : tmdbId;
  const http = kit.createHttp({ timeout: API_TIMEOUT_MS });

  const servers = selectedServers();
  const settled = await Promise.allSettled(servers.map(([, server]) => server.resolve({ http, path, refererUrl })));

  const results = [];
  let served = 0;
  settled.forEach((outcome, index) => {
    const [, server] = servers[index];
    if (outcome.status === 'rejected') {
      log.ok('Aether', label, `${server.label}: echec (${outcome.reason?.message || outcome.reason})`);
      return;
    }
    // Un resolveur rend une URL seule (en-tetes communs), un {url, headers} quand SON CDN
    // en attend d'autres -- c'est le cas de "link", dont le flux vient d'un tiers et n'a
    // rien a faire des en-tetes du site -- ou une LISTE quand un seul appel rapporte
    // plusieurs fournisseurs, comme chez gallic.
    const found = [].concat(outcome.value).filter(Boolean);
    if (found.length === 0) {
      log.ok('Aether', label, `${server.label}: aucun flux`);
      return;
    }
    served += 1;

    for (const item of found) {
      const resolved = typeof item === 'string' ? { url: item } : item;
      results.push({
        url: kit.proxied(resolved.url, {
          headers: resolved.headers || playbackHeaders(refererUrl),
          rules: PROXY_SPEC_RULES,
          playlistHints: resolved.playlistHints,
        }),
        direct: true,
        sourceName: `Aether · ${server.label}`,
        variant: resolved.variant,
        quality: resolved.quality,
        lang: server.lang() || undefined,
      });
    }
  });

  log.ok(
    'Aether',
    label,
    `${served}/${servers.length} serveur(s) ont rendu un flux (${results.length} lien(s))`,
  );
  return results;
}

module.exports = {
  id: 'aether',
  name: 'Aether',
  supports: { movie: true, series: true },
  available: () => selectedServers().length > 0,
  getStreams,
  // Reglages effectifs, exposes par /debug/addons: un .env qui traine peut contredire un
  // defaut change depuis, et rien ne le montrait.
  settings: () => ({
    serveurs: config.AETHER_SERVERS,
    serveursInstalles: Object.keys(SERVERS),
    apiGallic: config.AETHER_GALLIC_API,
    langue: config.AETHER_LANG,
    langueGallic: config.AETHER_GALLIC_LANG,
  }),
};
