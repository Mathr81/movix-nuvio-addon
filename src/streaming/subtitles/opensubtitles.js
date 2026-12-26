const axios = require('axios');
const config = require('../../core/config');
const tmdbClient = require('../../integrations/tmdb');

/**
 * OpenSubtitles -- le seul des deux qui dit ce que vaut une piste (auteur, note,
 * telechargements, release, malentendants). Il coute plus cher a chaque etape: un detour par `/external_ids`
 * pour obtenir l'id IMDb (le seul qu'il indexe), une requete PAR LANGUE, puis un .gz
 * contenant du SRT dont l'encodage n'est pas annonce.
 */
const OS_BASE = 'https://rest.opensubtitles.org';
const HEADERS = { 'User-Agent': 'Movix/1.0' };

/**
 * Cherche les sous-titres d'un titre pour UNE langue.
 *
 * Une seule langue par requete, comme le fait le lecteur du site
 * (HLSPlayer.tsx:4537-4547): l'API ne documente pas de liste separee par virgules, et
 * `sublanguageid-fre,eng` se solde par un 400 -- donc par une absence totale de
 * sous-titres, sans que rien n'indique pourquoi.
 */
async function searchLang({ bareImdb, lang, type, season, episode }) {
  const path =
    type === 'series' && season !== undefined && episode !== undefined
      ? `/search/episode-${episode}/imdbid-${bareImdb}/season-${season}/sublanguageid-${lang}`
      : `/search/imdbid-${bareImdb}/sublanguageid-${lang}`;

  const { data } = await axios.get(`${OS_BASE}${path}`, { headers: HEADERS, timeout: 12000 });
  return Array.isArray(data) ? data : [];
}

async function search({ type, tmdbId, season, episode, langs }) {
  const imdbId = await tmdbClient.getImdbId(type, tmdbId);
  if (!imdbId) return [];

  // OpenSubtitles attend l'id IMDB sans le prefixe "tt".
  const bareImdb = imdbId.replace(/^tt/, '');
  const wanted = langs && langs.length > 0 ? langs : config.SUBTITLE_LANGS;

  // Une langue en echec ne doit pas emporter les autres.
  const settled = await Promise.allSettled(
    wanted.map((lang) => searchLang({ bareImdb, lang, type, season, episode })),
  );

  settled.forEach((result, index) => {
    if (result.status === 'rejected') {
      const status = result.reason?.response?.status;
      console.warn(
        `[subtitles] opensubtitles "${wanted[index]}" a echoue (imdb=${bareImdb}): ` +
          `status=${status ?? 'n/a'} ${result.reason?.message || ''}`,
      );
    }
  });

  const rows = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  return rows.map((row) => toTrack(row, { type, season, episode })).filter(Boolean);
}

const flag = (value) => String(value) === '1';

/**
 * Fichier range sous le bon episode mais qui en nomme un autre: mesure sur l'audio,
 * la piste 2 de Severance S01E01 etait "Severance - 01x08" (des deux fournisseurs).
 * Les metadonnees d'OpenSubtitles disent S01E01: seul le nom trahit l'erreur.
 */
function wrongEpisode(text, { type, season, episode }) {
  if (type !== 'series' || season === undefined || episode === undefined) return false;
  const m = /\bs(\d{1,2})[ ._-]?e(\d{1,3})\b/i.exec(text) || /\b(\d{1,2})x(\d{2,3})\b/.exec(text);
  return !!m && (Number(m[1]) !== Number(season) || Number(m[2]) !== Number(episode));
}

/** Release filmee en salle (CAM, TS...): calee sur une copie que personne ne regarde plus (+4 s sur Inception). */
const CAM = new Set(['cam', 'camrip', 'hdcam', 'ts', 'hdts', 'telesync', 'tc', 'telecine']);
const isCam = (release) => String(release || '').toLowerCase().split(/[^a-z0-9]+/).some((token) => CAM.has(token));

/**
 * Une ligne de l'API -> piste, ou null si elle ne vaut pas d'etre proposee.
 *
 * Ecartees: les sous-titres en plusieurs CD (le premier fichier ne couvre que la moitie du
 * film), les "forced" (seulement les passages en langue etrangere), les traductions
 * automatiques et ceux signales mauvais. Le classement reprend le `Score` d'OpenSubtitles,
 * qui pese deja le statut de l'auteur (trusted, gold...), la note et les telechargements.
 */
function toTrack(sub, wanted = {}) {
  // Memes champs de repli que le lecteur du site (HLSPlayer.tsx:4592): tous les
  // miroirs ne renseignent pas SubDownloadLink.
  const url = sub.SubDownloadLink || sub.SubDownloadLinkForBrowser || sub.DownloadLink || sub.Link;
  if (!sub.SubLanguageID || !url) return null;
  if (Number(sub.SubSumCD || 1) > 1 || flag(sub.SubForeignPartsOnly) || flag(sub.SubAutoTranslation) || flag(sub.SubBad)) {
    return null;
  }
  if (wrongEpisode(`${sub.MovieReleaseName} ${sub.SubFileName}`, wanted) || isCam(sub.MovieReleaseName)) return null;
  return {
    lang: sub.SubLanguageID,
    url,
    name: sub.SubFileName || sub.SubLanguageID,
    // Deux pistes du meme release sont calees pareil: en proposer deux n'offre aucun choix.
    release: String(sub.MovieReleaseName || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '.'),
    hi: flag(sub.SubHearingImpaired),
    score: Number(sub.Score) || Number(sub.SubDownloadsCnt || 0) / 1e6,
  };
}

module.exports = { id: 'opensubtitles', name: 'OpenSubtitles', host: 'opensubtitles.org', search, toTrack, wrongEpisode, headers: HEADERS };
