const config = require('../core/config');
const cache = require('../core/cache');
const tmdbClient = require('../integrations/tmdb');
const { mainApi } = require('../integrations/movixClient');
const resolved = require('./resolved');
const log = require('../core/log');

/**
 * Anime-Sama, par les routes `/anime` de la Main API (Mainapi/routes/animeSama.js), comme
 * l'appli tele (app-tv AnimeSources.kt / AnimeMatch.kt):
 *
 *  - `/anime/tmdb/{tv|movie}/{id}`: oeuvres d'anime-sama reliees a l'ID TMDB;
 *  - `/anime/episode/{slug}?season=<path>&episode=<index>`: lecteurs a jour de l'episode,
 *    avec `m3u8ByPlayer` quand on joint `resolve=1` et la cle VIP.
 *
 * Seuls les titres du genre Animation sont demandes. Les lecteurs (Vidmoly sous le nom
 * `ansembed`, Voe sous des domaines anonymes, Uqload, Sibnet) sont ensuite extraits comme
 * ceux des autres sources.
 */
const ANIMATION_GENRE = 16;
const MAIN_SEASON = /^saison\d+(-\d+)?$/;
const MAIN_OR_SPECIAL = /^saison\d+(-\d+)?(hs)?$/;
// Une oeuvre jamais lue par le serveur: il attend jusqu'a 12 s sa premiere lecture.
const SLOW = { timeout: 30000 };

const nonEmpty = (s) => Array.isArray(s.episodes) && s.episodes.length > 0;

/**
 * Episode d'anime-sama de l'episode TMDB season/episode. `tmdbCounts`: episodes de chaque
 * saison TMDB (saison 0 exclue).
 *
 * Les decoupages different presque toujours (One Piece: 23 saisons TMDB, 12 sagas). Meme
 * nombre de saisons (hors-series compris au besoin, cas Demon Slayer): meme saison, meme
 * rang. Sinon: numero absolu compte dans la suite principale saison1, saison2, saison2-2...
 */
function matchEpisode(work, tmdbCounts, season, episode) {
  if (!work?.slug || season < 1 || episode < 1) return null;
  const seasons = Array.isArray(work.seasons) ? work.seasons : [];
  const main = seasons.filter((s) => MAIN_SEASON.test(String(s.path).toLowerCase()) && nonEmpty(s));
  if (main.length === 0) return null;
  const withSpecials = seasons.filter((s) => MAIN_OR_SPECIAL.test(String(s.path).toLowerCase()) && nonEmpty(s));
  const counts = Object.entries(tmdbCounts || {}).filter(([n]) => Number(n) > 0);

  let sameShape = null;
  if (counts.length === 0 || counts.length === main.length) sameShape = main;
  else if (counts.length === withSpecials.length) sameShape = withSpecials;
  if (sameShape) {
    const s = sameShape[season - 1];
    const e = s?.episodes[episode - 1];
    return e ? { slug: work.slug, season: s, episode: e } : null;
  }

  let left = counts.filter(([n]) => Number(n) < season).reduce((sum, [, c]) => sum + c, 0) + episode;
  for (const s of main) {
    if (left <= s.episodes.length) return { slug: work.slug, season: s, episode: s.episodes[left - 1] };
    left -= s.episodes.length;
  }
  return null;
}

/** Film: l'oeuvre ne doit compter qu'un episode, sinon c'est ambigu. */
function matchMovie(work) {
  if (!work?.slug) return null;
  const all = (work.seasons || []).flatMap((s) => (s.episodes || []).map((e) => ({ season: s, episode: e })));
  return all.length === 1 ? { slug: work.slug, ...all[0] } : null;
}

/** `vostfr` -> VOSTFR; `vf`, `vf1`, `vf2`, `vqc` -> VF; autres doublages (`va`, `vj`...) -> VO. La version exacte reste en `variant`. */
function language(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const lang = s.startsWith('vostfr') ? 'VOSTFR' : s.startsWith('vf') || s === 'vqc' ? 'VF' : 'VO';
  const tag = s.toUpperCase();
  return { lang, variant: tag && tag !== lang && tag !== 'VF1' ? tag : undefined };
}

async function target({ tmdbId, type, season, episode }) {
  const details = await cache.wrap(`meta:${type}:${tmdbId}`, config.CACHE_TTL_MS, config.CACHE_EMPTY_TTL_MS, () => tmdbClient.details(type, tmdbId));
  if (!(details?.genres || []).some((g) => g.id === ANIMATION_GENRE)) return null;

  const kind = type === 'movie' ? 'movie' : 'tv';
  const works = await cache.wrap(`animesama:${kind}:${tmdbId}`, config.CACHE_TTL_MS, config.CACHE_EMPTY_TTL_MS, async () => {
    const { data } = await mainApi.get(`/anime/tmdb/${kind}/${tmdbId}`, SLOW);
    return Array.isArray(data) ? data : [];
  });
  const counts = Object.fromEntries((details.seasons || []).map((s) => [s.season_number, s.episode_count || 0]));
  for (const work of works) {
    const hit = kind === 'movie' ? matchMovie(work) : matchEpisode(work, counts, Number(season) || 1, Number(episode) || 1);
    if (hit) return hit;
  }
  return null;
}

async function getStreams(request) {
  const { tmdbId } = request;
  try {
    const hit = await target(request);
    if (!hit) return [];
    const { data: fresh } = await mainApi
      .get(`/anime/episode/${encodeURIComponent(hit.slug)}`, {
        ...SLOW,
        params: resolved.params({ season: hit.season.path, episode: hit.episode.index }),
      })
      .catch(() => ({ data: null }));
    // Adresses a jour d'abord; a defaut, celles de l'oeuvre (peut-etre perimees).
    const links = (fresh?.streaming_links || []).some((l) => l.players?.length) ? fresh.streaming_links : hit.episode.streaming_links || [];

    const seen = new Set();
    const collected = links.flatMap((l) =>
      (l.players || [])
        .filter((url) => typeof url === 'string' && url.startsWith('http') && !seen.has(url) && seen.add(url))
        .map((url) => ({ url, sourceName: 'Anime-Sama', ...language(l.language) })),
    );
    const { items, resolved: count } = resolved.applyAll(collected, resolved.collect(fresh));
    log.ok('Anime-Sama', tmdbId, `${hit.slug} ${hit.season.path} n°${hit.episode.index}: ${resolved.summary(items.length, count)}`);
    return items;
  } catch (err) {
    log.fail('Anime-Sama', tmdbId, err);
    return [];
  }
}

module.exports = { name: 'Anime-Sama', getStreams, matchEpisode, matchMovie, language };
