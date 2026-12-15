const config = require('../core/config');
const cache = require('../core/cache');
const log = require('../core/log');
const kit = require('./kit');

/**
 * Obrigoz (obrigoz.com, puis dokimov.com...) -- source sans API d'identifiants: elle ne connait ni TMDB ni
 * IMDB, seulement des titres. La resolution se fait donc en trois temps:
 *
 *   1. TMDB donne le titre francais et l'annee du tmdbId demande;
 *   2. une recherche sur le site rend une grille de fiches -> on retient celle dont
 *      l'annee correspond (a defaut, la premiere: le moteur classe deja par pertinence);
 *   3. la page de la fiche contient un iframe, dont le HTML porte le bloc `sources: [...]`
 *      d'un JWPlayer -- c'est la qu'on lit les URLs et leurs libelles de qualite.
 *
 * Le CDN qui sert ces flux exige le Referer de la page iframe: on ne le devine pas, on le
 * derive de l'URL de l'iframe reellement rencontree, et le proxy le rejoue ensuite.
 *
 * Films uniquement: la grille de recherche du site est une grille de films
 * (`#search-film-grid`), sans notion de saison ni d'episode.
 */

const HTTP_TIMEOUT_MS = 8000;

/**
 * Le site change de domaine, de prefixe ET de nom: `https://dokimov.com/174e409/home/dokimov`
 * a remplace `https://obrigoz.com/2662df1/home/obrigoz`. Tout se deduit donc de l'URL de
 * l'accueil, a recopier telle quelle dans OBRIGOZ_URL. Quand l'ancien domaine annonce le
 * nouveau ("yadlov devient purdav.com"), l'addon le suit seul (cf. followMove).
 */
const HOME_KEY = 'obrigoz:home';
const HOME_PATH = /^\/[^/]+\/home\/[^/]+\/?$/;

function site() {
  const url = new URL(cache.get(HOME_KEY) || config.OBRIGOZ_URL);
  const [prefix, , name] = url.pathname.split('/').filter(Boolean);
  return { origin: url.origin, home: url.toString(), prefix, name };
}

function baseUrl() {
  return site().origin;
}

/**
 * Le moteur du site ne tolere pas les titres decores: il ne trouve "Spider-Man: No Way
 * Home" qu'en cherchant "Spider-Man". On retire donc les parentheses et tout ce qui suit
 * un deux-points ou un tiret separateur.
 */
function cleanTitle(rawTitle) {
  // TMDB laisse parfois des marques invisibles (U+200E) qui font echouer la recherche.
  let title = String(rawTitle || '').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\([^)]*\)/g, '');
  if (title.includes(':')) [title] = title.split(':');
  // TMDB ecrit souvent le separateur en tiret long ("Drive – The Pretenders").
  [title] = title.split(/\s[-\u2013\u2014]\s/);
  return title.trim();
}

function attribute(tag, name) {
  const match = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag);
  return match ? match[1] : '';
}

function innerText(html, className) {
  const match = new RegExp(`class=["'][^"']*${className}[^"']*["'][^>]*>([^<]*)<`, 'i').exec(html);
  return match ? match[1].trim() : '';
}

/**
 * Extrait les fiches de la grille de resultats. Un `<a class="film-card">` ne contient
 * jamais d'autre lien, on peut donc decouper la grille sur les fermetures d'ancre.
 */
function parseSearchResults(html) {
  const grid = /id=["']search-film-grid["'][^>]*>([\s\S]*)/i.exec(html);
  const scope = grid ? grid[1] : html;

  const results = [];
  const cardRegex = /<a\b([^>]*class=["'][^"']*film-card[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = cardRegex.exec(scope)) !== null) {
    const [, attrs, body] = match;
    const href = attribute(attrs, 'href');
    const id = /\/([^/]+)\/?$/.exec(href)?.[1];
    if (!id) continue;

    results.push({
      id,
      title: innerText(body, 'film-card-title') || 'Sans titre',
      year: innerText(body, 'trend-card-date'),
      vostfr: /film-card-vostfr/.test(body),
    });
  }
  if (results.length > 0) return results;

  // Refonte de 12/2026 (zagziv): `<div class="c c1">` par fiche, titre dans `a.c__titre`,
  // annee en premier `<span>` de `span.note`, badge `span.vo` pour la VOSTFR.
  for (const card of html.split(/<div class=["']c c\d/).slice(1)) {
    const link = /<a class=["']c__titre["'] href=["']([^"']+)["'][^>]*>([^<]*)<\/a>/.exec(card);
    const id = link && /\/([^/]+)\/?$/.exec(link[1])?.[1];
    if (!id) continue;
    results.push({
      id,
      title: decodeEntities(link[2]) || 'Sans titre',
      year: /class=["']note["'][^>]*>\s*<span>(\d{4})/.exec(card)?.[1] || '',
      vostfr: /class=["']vo["']/.test(card),
    });
  }
  return results;
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
    .trim();
}

/** Bloc `sources: [{file: "...", label: "1080p"}, ...]` d'un JWPlayer. */
function parseJwPlayerSources(html) {
  const block = /sources\s*:\s*\[([\s\S]*?)\]/.exec(html);
  if (!block) return [];

  return [...block[1].matchAll(/\{([\s\S]*?)\}/g)]
    .map((entry) => {
      const file = /file\s*:\s*["'](https?:\/\/[^"']+)["']/.exec(entry[1])?.[1];
      const label = /label\s*:\s*["']([^"']+)["']/.exec(entry[1])?.[1];
      return file ? { url: file, label } : null;
    })
    .filter(Boolean);
}

function normalize(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * La recherche du site est floue ("Coco" rend "Cocorico 2", "Avengers : Doomsday" rend un
 * LEGO Marvel): prendre le premier resultat servait un autre film. On n'accepte donc
 * qu'une fiche au titre identique (complet, ou raccourci comme la requete) et d'annee
 * egale -- a un an pres, les sorties a cheval sur deux annees variant selon le pays.
 */
function pickResult(found, titles, year) {
  const wanted = new Set(titles.flatMap((t) => [normalize(t), normalize(cleanTitle(t))]).filter(Boolean));
  const sameTitle = found.filter((item) => wanted.has(normalize(item.title)) || wanted.has(normalize(cleanTitle(item.title))));
  if (!year) return sameTitle[0] || null;
  const gap = (item) => Math.abs(Number(item.year) - Number(year));
  return sameTitle.find((item) => gap(item) === 0) || sameTitle.find((item) => gap(item) <= 1) || null;
}

/** Nouveau domaine annonce par la page de l'ancien ("yadlov devient purdav.com"), ou null. */
function movedTo(html) {
  const text = String(html || '');
  const domain = /\bdevient\s+([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(text)?.[1]
    || /maintenant sur\s+([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(text)?.[1];
  return domain ? domain.toLowerCase().replace(/\.$/, '') : null;
}

/** Prefixe d'accueil lie depuis la racine du nouveau domaine (`href="1ac2060"`), ou null. */
function homePrefix(html) {
  return /href=["']\/?([a-z0-9]{5,12})\/?["']/i.exec(String(html || ''))?.[1] || null;
}

let following = null;

/** Suit l'annonce de demenagement: racine du nouveau domaine -> prefixe -> accueil. */
function followMove(http, html) {
  const domain = movedTo(html);
  if (!domain || domain === new URL(site().home).hostname) return Promise.resolve(false);
  following ||= (async () => {
    const root = await http.get(`https://${domain}/`, { validateStatus: () => true });
    const prefix = homePrefix(root.data);
    if (!prefix) return false;
    const home = await http.get(`https://${domain}/${prefix}`, { validateStatus: () => true });
    const final = new URL(home.request?.res?.responseUrl || `https://${domain}/${prefix}`);
    if (home.status !== 200 || final.hostname !== domain || !HOME_PATH.test(final.pathname)) return false;
    const url = `${final.origin}${final.pathname.replace(/\/$/, '')}`;
    cache.set(HOME_KEY, url, 365 * 24 * 60 * 60 * 1000);
    console.warn(`[Obrigoz] le site a demenage: ${url} (a reporter dans OBRIGOZ_URL)`);
    return true;
  })()
    .catch((err) => {
      console.warn(`[Obrigoz] demenagement vers ${domain} non suivi: ${err.message}`);
      return false;
    })
    .finally(() => { following = null; });
  return following;
}

async function search(http, query, retry = true) {
  const { data, status } = await http.post(
    site().home,
    new URLSearchParams({ searchword: query }).toString(),
    {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${baseUrl()}/` },
      validateStatus: () => true,
    },
  );
  if (status !== 200 && retry && (await followMove(http, data))) return search(http, query, false);
  if (status !== 200 || typeof data !== 'string') return [];
  return parseSearchResults(data);
}

async function extractSources(http, videoId) {
  const { origin, prefix, name } = site();
  const page = await http.get(`${origin}/${prefix}/b/${name}/${videoId}`, {
    headers: { Referer: `${origin}/` },
    validateStatus: () => true,
  });
  if (page.status !== 200 || typeof page.data !== 'string') return [];

  const iframeUrl = /<iframe\s+[^>]*src=["']([^"']+)["']/i.exec(page.data)?.[1];
  if (!iframeUrl) return [];

  const absoluteIframeUrl = new URL(iframeUrl, baseUrl()).toString();
  const iframe = await http.get(absoluteIframeUrl, {
    headers: { Referer: `${baseUrl()}/` },
    validateStatus: () => true,
  });
  if (iframe.status !== 200 || typeof iframe.data !== 'string') return [];

  const sources = parseJwPlayerSources(iframe.data);
  // Le CDN veut le Referer du lecteur qui l'integre, pas le sien: on remonte l'origine de
  // l'iframe avec les sources pour que le proxy la rejoue telle quelle.
  return sources.map((source) => ({ ...source, playerOrigin: new URL(absoluteIframeUrl).origin }));
}

async function getStreams({ tmdbId, type }) {
  if (type !== 'movie') return [];

  const { title, originalTitle, year } = await kit.titleOf(type, tmdbId);
  // Le site range certains films sous leur titre original ("War of the Worlds"): on le
  // tente quand le titre francais ne mene a aucune fiche.
  const queries = [...new Set([cleanTitle(title), cleanTitle(originalTitle)])].filter(Boolean);
  if (queries.length === 0) {
    log.ok('Obrigoz', tmdbId, 'pas de titre exploitable cote TMDB');
    return [];
  }

  // Referer pose a chaque requete: le domaine peut changer en cours de route (followMove).
  const http = kit.createHttp({ timeout: HTTP_TIMEOUT_MS });

  let selected = null;
  for (const query of queries) {
    selected = pickResult(await search(http, query), [title, originalTitle], year);
    if (selected) break;
  }
  if (!selected) {
    log.ok('Obrigoz', tmdbId, `aucune fiche pour "${queries.join('" / "')}" (${year || '?'})`);
    return [];
  }
  const sources = await extractSources(http, selected.id);
  if (sources.length === 0) {
    log.ok('Obrigoz', tmdbId, `"${selected.title}" (${selected.year}): aucune source dans l'iframe`);
    return [];
  }

  const results = sources.map((source) => ({
    url: kit.proxied(source.url, {
      headers: {
        accept: '*/*',
        'accept-language': kit.ACCEPT_LANGUAGE,
        origin: source.playerOrigin,
        referer: `${source.playerOrigin}/`,
        'user-agent': kit.BROWSER_UA,
      },
    }),
    direct: true,
    sourceName: 'Obrigoz',
    quality: source.label,
    lang: selected.vostfr ? 'VOSTFR' : config.OBRIGOZ_LANG || undefined,
  }));

  log.ok(
    'Obrigoz',
    tmdbId,
    `${results.length} source(s) pour "${selected.title}" (${selected.year || 'annee inconnue'})` +
      `${year && selected.year !== year ? ` -- ATTENTION: annee TMDB ${year}, correspondance approximative` : ''}`,
  );
  return results;
}

module.exports = {
  cleanTitle,
  parseSearchResults,
  pickResult,
  movedTo,
  homePrefix,
  id: 'obrigoz',
  name: 'Obrigoz',
  supports: { movie: true, series: false },
  available: () => !!config.OBRIGOZ_URL,
  getStreams,
};
