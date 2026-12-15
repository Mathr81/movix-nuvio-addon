const { mainApi } = require('../integrations/movixClient');
const streamProxy = require('../streaming/streamProxy');
const log = require('../core/log');

/**
 * VoltaFlux ("MiamMiam" dans l'appli tele Movix, app-tv VoltaFluxClient.kt): HLS 1080p,
 * le plus souvent multi-audio (VF + VO) avec sous-titres.
 *
 *   GET  /api/voltaflux/movie/:id | /tv/:id/season/:s?episode= -> { hls: { available, entries } }
 *   POST /api/voltaflux/tv/resolve { kind, tmdbId, season?, episode?, deviceId } -> { url }
 *
 * L'URL rendue doit etre ouverte dans la minute, et la PREMIERE lecture d'une playlist
 * de variante signe ses segments pour l'IP qui la lit (un /64 en IPv6). Le catalogue n'en
 * donne donc aucune: Nuvio recoit un lien vers /voltaflux/..., resolu au moment du clic et
 * redirige vers le master, que le telephone lit ensuite lui-meme (rien ne passe par le VPS).
 * Le lien est signe: sans ca, la route resoudrait n'importe quel titre pour n'importe qui.
 */
const ROUTE = '/voltaflux/:payload/master.m3u8';
const DEVICE_ID = 'movix-nuvio-addon';

function lazyUrl(target) {
  const payload = Buffer.from(JSON.stringify(target)).toString('base64url');
  return `${streamProxy.publicBase()}/voltaflux/${payload}/master.m3u8?s=${streamProxy.sign(payload)}`;
}

/** URL neuve du master pour `target` ({ k, t, s?, e? }). Une resolution = un appel limite par IP. */
async function resolve(target) {
  const { data } = await mainApi.post('/api/voltaflux/tv/resolve', {
    kind: target.k,
    tmdbId: target.t,
    ...(target.k === 'tv' ? { season: target.s, episode: target.e } : {}),
    deviceId: DEVICE_ID,
  });
  if (!data?.success || !/^https:\/\//.test(data.url || '')) throw new Error(data?.error || 'pas d\'URL');
  return data.url;
}

async function getStreams({ tmdbId, type, season, episode }) {
  const path = type === 'movie' ? `/api/voltaflux/movie/${tmdbId}` : `/api/voltaflux/tv/${tmdbId}/season/${season || 1}`;
  try {
    const { data } = await mainApi.get(path, { params: type === 'movie' ? {} : { episode: episode || 1 } });
    const entry = data?.hls?.available ? data.hls.entries?.[0] : null;
    if (!entry) {
      log.ok('VoltaFlux', tmdbId, data?.pending ? 'chargement en cours cote Movix' : 'rien');
      return [];
    }
    const target = type === 'movie'
      ? { k: 'movie', t: Number(tmdbId) }
      : { k: 'tv', t: Number(tmdbId), s: Number(season) || 1, e: Number(episode) || 1 };
    log.ok('VoltaFlux', tmdbId, `${type === 'movie' ? '' : `S${target.s}E${target.e}: `}${entry.quality || '?'}`);
    return [{
      url: lazyUrl(target),
      // Pour la sonde (debit, definition, pistes VF/VO): une URL neuve, demandee juste avant
      // la mesure car elle expire si personne ne l'ouvre dans la minute. La lire depuis le VPS
      // y verrouille ses segments, mais Nuvio en redemande une au clic.
      resolveProbeUrl: () => resolve(target),
      sourceName: 'VoltaFlux',
      player: 'VoltaFlux',
      // Sans langue annoncee, la sonde la lit dans les pistes audio (en general VF + VO =
      // MULTI); a defaut, VF comme l'appli tele.
      lang: entry.language || undefined,
      fallbackLang: 'VF',
      quality: entry.quality || undefined,
      direct: true,
      lazy: true,
    }];
  } catch (err) {
    log.fail('VoltaFlux', tmdbId, err);
    return [];
  }
}

async function play(req, res) {
  const { payload } = req.params;
  if (!streamProxy.signatureMatches(streamProxy.sign(payload), req.query.s)) return res.status(403).send('signature invalide');
  let target;
  try {
    target = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return res.status(400).send('lien illisible');
  }
  try {
    res.set('Cache-Control', 'no-store').redirect(302, await resolve(target));
  } catch (err) {
    const status = err.response?.status;
    console.warn(`[VoltaFlux] resolution refusee pour ${target.k} ${target.t}: ${status || ''} ${err.response?.data?.error || err.message}`);
    res.status(status === 429 ? 429 : 502).send('VoltaFlux indisponible');
  }
}

function mount(app) {
  app.get(ROUTE, play);
}

module.exports = { name: 'VoltaFlux', getStreams, mount, lazyUrl };
