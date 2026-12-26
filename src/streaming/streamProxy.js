const crypto = require('crypto');
const https = require('https');
const { Transform } = require('stream');
const axios = require('axios');
const stats = require('../core/stats');
const config = require('../core/config');

/**
 * Proxy de flux interne -- l'equivalent local de proxiesembed, mais pilote par les addons.
 *
 * Le probleme qu'il resout: les CDN de ces sources ne servent leurs segments que si la
 * requete porte l'Origin/le Referer de la page de lecture officielle (et parfois un
 * User-Agent de navigateur). Nuvio et Stremio ne savent pas poser d'en-tetes arbitraires
 * sur un flux HLS -- ils demandent une URL, point. On leur donne donc une URL a NOUS, et
 * c'est ce module qui rejoue la signature attendue vers l'amont.
 *
 * Ce que fait la route, dans l'ordre:
 *  1. verifie la signature (sans elle, /proxy/stream serait un relais HTTP ouvert);
 *  2. rejoue les en-tetes declares par l'addon, en relayant le Range du lecteur;
 *  3. si la reponse est une playlist m3u8, reecrit CHAQUE URI (segments, sous-playlists,
 *     cles AES, EXT-X-MAP) pour qu'elle repasse par ici -- sinon le lecteur irait
 *     chercher les segments en direct et se ferait refuser;
 *  4. applique les regles par URL de l'addon (octets d'amorce a jeter, Content-Type a
 *     forcer) pour les CDN qui deguisent leurs segments.
 *
 * Tout le reste est un passe-plat en streaming: aucun octet de video n'est bufferise.
 */

const ROUTE = '/proxy/stream';

// Les CDN de hosters ont regulierement des certificats invalides (meme constat que dans
// probe.js, ou le proxy du site lui-meme utilise verify=False).
const insecureAgent = new https.Agent({ rejectUnauthorized: false });

const SECRET =
  config.STREAM_PROXY_SECRET || crypto.randomBytes(32).toString('hex');

if (config.STREAM_PROXY_ENABLED && !config.STREAM_PROXY_SECRET) {
  console.warn(
    '[streamProxy] STREAM_PROXY_SECRET absent -- un secret aleatoire est genere a chaque ' +
      'demarrage, donc les liens deja ouverts dans Nuvio cesseront de fonctionner apres un restart.',
  );
}

// Duree de vie d'un ticket. Elle borne une session de lecture: au-dela, le lecteur
// redemande la playlist a l'addon, qui reforge des tickets neufs.
const TICKET_TTL_MS = 6 * 60 * 60 * 1000;
const tickets = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of tickets) {
    if (now > entry.expiresAt) tickets.delete(id);
  }
}, 30 * 60 * 1000).unref();

function b64urlEncode(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function b64urlDecode(value) {
  return Buffer.from(String(value), 'base64url').toString('utf8');
}

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url').slice(0, 32);
}

function signatureMatches(expected, received) {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(received || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function publicBase() {
  return (config.PUBLIC_URL || `http://127.0.0.1:${config.PORT}`).replace(/\/+$/, '');
}

/**
 * Une "recette d'acces": ce que l'addon sait de la facon de joindre SES CDN.
 *  - headers: rejoues tels quels sur chaque requete sortante;
 *  - rules: [{match, skipBytes, contentType, chromeTls}] appliquees quand l'URL cible
 *    matche (`chromeTls`: petit fichier texte lu d'un bloc en TLS Chrome, ex. sous-titres);
 *  - playlistHints: fragments d'URL qui trahissent une playlist sans extension .m3u8,
 *    pour les CDN qui servent les leurs sur un chemin opaque.
 *  - playlistVia: NOM de la variable de config qui porte un proxy SOCKS (ex.
 *    'MOVY_PROXY_URL') par lequel aller chercher les playlists -- pour les CDN qui ne les
 *    servent qu'a l'IP qui a obtenu le lien. Les segments restent en direct. Le nom, pas
 *    l'URL: l'adresse interne du proxy n'a pas a voyager dans les liens remis au lecteur.
 *  - allVia: les SEGMENTS passent eux aussi par ce proxy -- pour les CDN qui refusent
 *    l'IP du VPS sur tout (toute la video transite alors par le tunnel).
 *  - chromeTls: playlists lues avec l'empreinte TLS de Chrome (impit) -- pour les CDN
 *    (fsvid, vidzy) qui servent une fausse playlist en boucle aux autres clients.
 */
function normalizeSpec(spec = {}) {
  return {
    h: spec.headers || {},
    r: Array.isArray(spec.rules) ? spec.rules : [],
    p: Array.isArray(spec.playlistHints) ? spec.playlistHints : [],
    ...(spec.playlistVia ? { v: spec.playlistVia } : {}),
    ...(spec.playlistVia && spec.allVia ? { a: 1 } : {}),
    ...(spec.chromeTls ? { t: 1 } : {}),
  };
}

const viaAgents = new Map();

/** Agents axios pour joindre l'amont d'une playlist: le proxy nomme par la recette, sinon direct. */
function playlistAgents(spec) {
  const url = spec.v && config[spec.v];
  if (!url) return { httpsAgent: insecureAgent };
  if (!viaAgents.has(url)) {
    const { SocksProxyAgent } = require('socks-proxy-agent');
    viaAgents.set(url, new SocksProxyAgent(url, { rejectUnauthorized: false }));
  }
  const agent = viaAgents.get(url);
  return { httpAgent: agent, httpsAgent: agent, proxy: false };
}

/**
 * URL "scellee": la recette entiere voyage dans le lien signe. C'est celle qu'on remet a
 * Nuvio, et elle survit donc a un redemarrage (a condition que STREAM_PROXY_SECRET soit fixe).
 */
function proxyUrl(targetUrl, spec) {
  const normalized = normalizeSpec(spec);
  const payload = b64urlEncode(JSON.stringify({ ...normalized, u: targetUrl }));
  return `${publicBase()}${routeFor(looksLikePlaylist(String(targetUrl), normalized))}?p=${payload}&s=${sign(payload)}`;
}

/**
 * Route du lien remis au lecteur: `.m3u8` quand la cible est une playlist. Nuvio Enhanced
 * n'inspecte le master (menu de qualite) que si l'URL contient `.m3u8`, et ExoPlayer en
 * deduit le type de flux. Jamais sur un fichier: il le prendrait alors pour du HLS.
 */
function routeFor(isPlaylist) {
  return isPlaylist ? `${ROUTE}.m3u8` : ROUTE;
}


/**
 * Variante "playlist synthetique": le corps m3u8 est fourni par l'addon (ex: un mini-master
 * filtre sur une seule variante video + ses pistes audio), au lieu d'etre recupere en
 * amont. Le proxy le reecrit comme n'importe quelle playlist -- chaque URI enfant (variante,
 * audio, segments) repasse donc par lui. `baseUrl` sert a resoudre d'eventuelles URI
 * relatives (nos mini-masters portent des URI absolues, mais on garde la base par surete).
 */
function proxyInlinePlaylist(body, baseUrl, spec) {
  const payload = b64urlEncode(JSON.stringify({ ...normalizeSpec(spec), pl: body, base: baseUrl || '' }));
  return `${publicBase()}${routeFor(true)}?p=${payload}&s=${sign(payload)}`;
}

/**
 * URL "a reference": la cible ET sa recette restent en memoire, seul un identifiant court
 * circule.
 *
 * Une playlist compte des centaines d'URI. Y recopier la recette complete, puis l'URL
 * cible encodee, donnait des lignes de 800 caracteres et des playlists de plusieurs
 * centaines de kilo-octets -- pour un flux dont les URL sont deja longues (un proxy HLS
 * encapsule une URL dans une URL), c'est le genre de taille qui met les lecteurs en
 * difficulte.
 * Une reference les ramene a une quarantaine de caracteres.
 *
 * L'identifiant est derive par HMAC: il n'est pas devinable, et il est deterministe, donc
 * reecrire deux fois la meme playlist reutilise les memes references.
 */
function childUrl(targetUrl, spec, isPlaylist = false) {
  // `f` marque une URI dont la playlist parente GARANTIT qu'elle en designe une autre.
  const entry = { url: targetUrl, spec: isPlaylist ? { ...spec, f: 1 } : spec };
  const id = sign(JSON.stringify(entry)).slice(0, 22);
  tickets.set(id, { ...entry, expiresAt: Date.now() + TICKET_TTL_MS });
  return `${publicBase()}${routeFor(isPlaylist)}?c=${id}`;
}

function isProxied(url) {
  return typeof url === 'string' && url.includes(ROUTE);
}

/**
 * URL d'origine cachee derriere un lien proxifie. Sert a raisonner sur la NATURE du flux
 * (une playlist se reconnait a son extension .m3u8, que l'URL de proxy n'a plus) sans
 * cesser de passer par le proxy pour y acceder.
 */
function targetOf(url) {
  if (!isProxied(url)) return null;
  try {
    const { searchParams } = new URL(url);
    const ref = searchParams.get('c');
    if (ref) return tickets.get(ref)?.url || null;
    const ticket = searchParams.get('u');
    if (ticket) return b64urlDecode(ticket);
    const payload = searchParams.get('p');
    return payload ? JSON.parse(b64urlDecode(payload)).u : null;
  } catch {
    return null;
  }
}

/**
 * En-tetes que le proxy rejouerait pour ce lien.
 *
 * Ils permettent de joindre l'amont SANS passer par le proxy: c'est ce que fait la sonde de
 * debit, qui n'a aucune raison de faire un aller-retour reseau par PUBLIC_URL (et de faire
 * reecrire une playlist entiere au passage) alors qu'elle tourne dans ce process et peut
 * poser ces en-tetes elle-meme.
 */
function headersOf(url) {
  if (!isProxied(url)) return null;
  try {
    const { searchParams } = new URL(url);
    const ref = searchParams.get('c');
    if (ref) return tickets.get(ref)?.spec?.h || null;
    const payload = searchParams.get('p');
    return payload ? JSON.parse(b64urlDecode(payload)).h || null : null;
  } catch {
    return null;
  }
}

/**
 * Ramene une URL proxifiee sur la boucle locale. PUBLIC_URL vise l'appareil de lecture
 * (une IP Tailscale, typiquement); pour la sonde de debit, qui tourne dans ce process,
 * passer par cette adresse serait un detour reseau inutile -- et un echec si l'hote ne
 * s'atteint pas lui-meme par cette IP.
 */
/**
 * URL AMONT que ce lien de proxy represente, playlists synthetiques comprises.
 *
 * `targetOf` ne repond rien pour un mini-master fabrique par un addon -- il n'a pas d'amont,
 * son corps est fourni. Sa base, elle, designe bien le master d'origine. Fonction distincte a dessein: `targetOf` sert a
 * COURT-CIRCUITER le proxy (probe.js), et rediriger la sonde d'un mini-master vers le master
 * complet lui ferait mesurer une autre variante que celle qu'on sert.
 */
function sourceOf(url) {
  const target = targetOf(url);
  if (target) return target;
  if (!isProxied(url)) return null;
  try {
    const payload = new URL(url).searchParams.get('p');
    return payload ? JSON.parse(b64urlDecode(payload)).base || null : null;
  } catch {
    return null;
  }
}

/**
 * Corps d'une playlist SYNTHETIQUE portee par le lien (mini-master d'un addon).
 *
 * Le lien ne designe alors aucun amont a interroger: la playlist EST dans le lien. La
 * connaitre evite un aller-retour par notre propre proxy, et surtout evite de prendre ce
 * lien pour un fichier -- son URL n'a ni extension ni cible (cf. probe.js, ou un mini-master
 * pese ainsi 1 ko et donnait un debit de 1 bit/s).
 */
function inlineOf(url) {
  if (!isProxied(url)) return null;
  try {
    const payload = new URL(url).searchParams.get('p');
    if (!payload) return null;
    const { pl, base } = JSON.parse(b64urlDecode(payload));
    return pl ? { text: pl, base: base || '' } : null;
  } catch {
    return null;
  }
}

function localize(url) {
  if (!isProxied(url)) return url;
  const base = publicBase();
  return url.startsWith(base) ? `http://127.0.0.1:${config.PORT}${url.slice(base.length)}` : url;
}

/** Resout une URI de playlist, en heritant au besoin des query params du parent. */
function resolveChild(parentUrl, childUri) {
  const resolved = new URL(childUri, parentUrl);
  // Les CDN a jeton signent la playlist ET ses segments avec la meme query. Quand le
  // segment est reference sans query (cas frequent), la reprendre du parent est la seule
  // facon de ne pas se faire refuser.
  //
  // Uniquement pour les URI RELATIVES: une URL absolue vise un autre service (souvent un
  // autre domaine), et lui recopier la query du parent n'a aucun sens -- c'est ainsi qu'un
  // segment se retrouverait affuble du "?url=...&headers=..." d'un proxy HLS parent.
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(childUri.trim());
  if (!isAbsolute && !resolved.search) resolved.search = new URL(parentUrl).search;
  return resolved.toString();
}

function ruleFor(targetUrl, spec) {
  for (const rule of spec.r || []) {
    try {
      if (new RegExp(rule.match, 'i').test(targetUrl)) return rule;
    } catch {
      // Un motif invalide ne doit pas casser la lecture: on l'ignore.
    }
  }
  return null;
}

function looksLikePlaylist(targetUrl, spec) {
  // Certitude: la playlist parente a designe cette URI par un tag qui ne peut en referencer
  // qu'une autre. Aucune extension a deviner -- et beaucoup de CDN n'en mettent pas.
  if (spec.f) return true;
  if (/\.m3u8(\?|$)/i.test(targetUrl)) return true;
  return (spec.p || []).some((hint) => targetUrl.toLowerCase().includes(String(hint).toLowerCase()));
}

/**
 * Lit les premiers octets d'un flux puis les remet en tete, pour pouvoir decider de sa
 * nature sans rien consommer.
 *
 * L'URL ne suffit pas a distinguer une playlist d'un segment: un proxy HLS sert les DEUX
 * sur le meme chemin (.../m3u8-proxy?url=...). Trancher sur l'URL seule
 * revenait a decoder des segments video en texte UTF-8, donc a les corrompre.
 */
function peek(stream, size) {
  return new Promise((resolve, reject) => {
    const finish = (value) => {
      stream.removeListener('readable', onReadable);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      resolve(value);
    };
    const onReadable = () => {
      const chunk = stream.read(size) || stream.read();
      if (chunk === null) return; // pas encore assez d'octets: on attend le prochain evenement
      stream.unshift(chunk);
      finish(chunk);
    };
    const onEnd = () => finish(Buffer.alloc(0));
    const onError = (err) => {
      stream.removeListener('readable', onReadable);
      stream.removeListener('end', onEnd);
      reject(err);
    };
    stream.on('readable', onReadable);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

/**
 * Type MIME deduit des premiers octets d'un flux.
 *
 * Un CDN peut parfaitement servir de la video en l'etiquetant "text/html" -- c'est vu en
 * pratique sur des proxys HLS. Le lecteur refuse alors un segment valide, redemande, et
 * boucle sans jamais demarrer. Ici comme ailleurs, ce sont les octets qui font foi.
 */
function sniffMediaType(head) {
  // MPEG-TS: octet de synchro 0x47 tous les 188 octets.
  if (head.length > 0 && head[0] === 0x47 && (head.length <= 188 || head[188] === 0x47)) return 'video/mp2t';
  const box = head.subarray(4, 8).toString('latin1');
  if (['ftyp', 'moof', 'styp', 'sidx'].includes(box)) return 'video/mp4';
  return null;
}

/** Une playlist commence par #EXTM3U -- eventuellement precede d'un BOM ou d'un saut de ligne. */
function startsPlaylist(head) {
  return head.toString('utf8').replace(/^﻿/, '').trimStart().startsWith('#EXTM3U');
}

/** Lit un flux en entier, plafonne: une playlist pese quelques kilo-octets, jamais plus. */
function collect(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        return reject(new Error(`playlist anormalement volumineuse (> ${maxBytes} octets)`));
      }
      chunks.push(chunk);
    });
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.once('error', reject);
  });
}

const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;

/**
 * Tags dont l'URI designe une autre PLAYLIST. Les distinguer de EXT-X-KEY (cle AES) et
 * EXT-X-MAP (segment d'initialisation) evite d'avoir a deviner la nature d'une URI depuis
 * son extension -- que beaucoup de CDN n'ont pas.
 */
const PLAYLIST_URI_TAGS = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT)\b/i;

/** Reecrit une playlist pour que tout ce qu'elle reference repasse par le proxy. */
function rewritePlaylist(text, baseUrl, spec) {
  // La certitude du parent ne se transmet pas aux enfants: c'est chaque ligne qui la porte.
  const childSpec = { h: spec.h, r: spec.r, p: spec.p, ...(spec.v ? { v: spec.v } : {}), ...(spec.a ? { a: 1 } : {}), ...(spec.t ? { t: 1 } : {}) };
  let nextIsVariant = false;

  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith('#')) {
        // Une URI de variante suit toujours son EXT-X-STREAM-INF, sur la ligne d'apres.
        if (/^#EXT-X-STREAM-INF\b/i.test(trimmed)) nextIsVariant = true;

        const isPlaylistUri = PLAYLIST_URI_TAGS.test(trimmed);
        return line.replace(
          /URI="([^"]+)"/g,
          (_match, uri) => `URI="${childUrl(resolveChild(baseUrl, uri), childSpec, isPlaylistUri)}"`,
        );
      }

      const url = childUrl(resolveChild(baseUrl, trimmed), childSpec, nextIsVariant);
      nextIsVariant = false;
      return url;
    })
    .join('\n');
}

/** Jette les `count` premiers octets d'un flux, sans le bufferiser. */
function skipFirstBytes(count) {
  let remaining = count;
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (remaining > 0) {
        if (chunk.length <= remaining) {
          remaining -= chunk.length;
          return callback();
        }
        chunk = chunk.subarray(remaining);
        remaining = 0;
      }
      callback(null, chunk);
    },
  });
}

/**
 * Decale le Range demande par le lecteur de `skip` octets. Le lecteur raisonne sur le
 * fichier debarrasse de son amorce; l'amont, lui, la compte encore.
 */
function shiftRange(rangeHeader, skip) {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match) return null;
  const start = Number(match[1]) + skip;
  const end = match[2] === '' ? '' : Number(match[2]) + skip;
  return { header: `bytes=${start}-${end}`, offset: skip };
}

/** `bytes 0-99/1000` -> meme intervalle, ramene dans le referentiel du lecteur. */
function unshiftContentRange(contentRange, skip) {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(String(contentRange).trim());
  if (!match) return contentRange;
  const start = Math.max(Number(match[1]) - skip, 0);
  const end = Math.max(Number(match[2]) - skip, 0);
  const total = match[3] === '*' ? '*' : Math.max(Number(match[3]) - skip, 0);
  return `bytes ${start}-${end}/${total}`;
}

/**
 * Journal des requetes du lecteur (STREAM_PROXY_LOG=true).
 *
 * Les lecteurs ne demandent pas tous la meme chose: AVFoundation sonde en HEAD et en
 * Range, ExoPlayer fait un GET simple. Quand un flux marche sur un appareil et pas sur un
 * autre, c'est cette difference qu'il faut pouvoir lire.
 */
function trace(req, target, outcome) {
  if (!config.STREAM_PROXY_LOG) return;
  const range = req.headers.range ? ` range=${req.headers.range}` : '';
  console.log(`[streamProxy] ${req.method}${range} -- ${outcome} -- ${String(target).slice(0, 90)}`);
}

/**
 * Le lecteur est parti: il a cherche ailleurs dans le flux, change de piste, ou arrete.
 *
 * C'est le deroulement NORMAL d'une lecture, pas une panne -- et c'etait la principale
 * source de bruit dans la console, avec un avertissement par seek alors que
 * STREAM_PROXY_LOG etait a false. On coupe donc la connexion sortante sans rien dire,
 * sauf quand le journal du proxy est justement demande.
 */
function isClientGone(err) {
  const code = err?.code;
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ECONNABORTED' ||
    code === 'ERR_CANCELED' ||
    err?.name === 'CanceledError' ||
    /aborted|socket hang up/i.test(err?.message || '')
  );
}

/**
 * Recupere une playlist et la reecrit, ou rend null si l'URL n'en designait pas une.
 *
 * Toujours un GET complet, sans relayer le Range du client: une playlist pese quelques
 * kilo-octets, et il faut la connaitre ENTIEREMENT pour repondre juste -- sa version
 * reecrite n'a ni la meme taille ni les memes octets que l'originale.
 */
async function fetchPlaylist(target, spec) {
  if (spec.t) {
    // shortcut: impit ne passe pas par playlistVia; a combiner si un CDN exige les deux.
    const { status, text } = await require('./hosterImpit').fetchText(target, spec.h);
    if (status >= 400 || !startsPlaylist(Buffer.from(text.slice(0, 64)))) return null;
    return rewritePlaylist(text, target, spec);
  }
  const upstream = await axios({
    method: 'get',
    url: target,
    // Pas de compression: le contenu est minuscule, et le recevoir tel quel permet d'en
    // lire l'entete sans avoir a le decompresser d'abord.
    headers: { ...spec.h, 'Accept-Encoding': 'identity' },
    responseType: 'stream',
    decompress: false,
    timeout: config.STREAM_PROXY_TIMEOUT_MS,
    maxRedirects: 5,
    ...playlistAgents(spec),
    validateStatus: () => true,
  });

  if (upstream.status >= 400) {
    console.warn(`[streamProxy] amont ${upstream.status} sur ${target.slice(0, 100)}`);
    upstream.data?.destroy?.();
    return null;
  }

  // L'URL n'a designe qu'un CANDIDAT; ce sont ses premiers octets qui tranchent. Un
  // segment servi sur le meme chemin qu'une playlist repart ainsi intact, en passe-plat.
  const head = await peek(upstream.data, 64);
  const contentType = String(upstream.headers['content-type'] || '').toLowerCase();
  if (!startsPlaylist(head) && !contentType.includes('mpegurl')) {
    upstream.data.destroy();
    return null;
  }

  const body = (await collect(upstream.data, MAX_PLAYLIST_BYTES)).toString('utf8');
  // Apres une redirection (VoltaFlux), les URI relatives partent de l'adresse finale.
  return rewritePlaylist(body, upstream.request?.res?.responseUrl || target, spec);
}

const PASSTHROUGH_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'content-encoding',
  'accept-ranges',
  'cache-control',
  'etag',
  'last-modified',
];

function readRequest(req) {
  const { p, s, t, u, c } = req.query;

  // Forme compacte: une reference opaque, ni URL ni recette a transporter. L'identifiant
  // etant derive par HMAC, il n'est pas forgeable -- il ne peut designer qu'une cible que
  // NOUS avons enregistree, ce qui suffit a fermer la porte au relais ouvert.
  if (c) {
    const entry = tickets.get(String(c));
    if (!entry || Date.now() > entry.expiresAt) {
      return { error: 410, message: 'lien expire -- rouvre la fiche pour en obtenir un nouveau' };
    }
    // Glissant: tant qu'une lecture est en cours, ses references restent vivantes.
    entry.expiresAt = Date.now() + TICKET_TTL_MS;
    return { target: entry.url, spec: entry.spec };
  }

  // Ancienne forme a ticket, pour les liens deja distribues a un lecteur.
  if (t) {
    if (!signatureMatches(sign(`${t}.${u}`), s)) return { error: 403, message: 'signature invalide' };
    const entry = tickets.get(String(t));
    if (!entry || Date.now() > entry.expiresAt) {
      return { error: 410, message: 'lien expire -- rouvre la fiche pour en obtenir un nouveau' };
    }
    entry.expiresAt = Date.now() + TICKET_TTL_MS;
    return { target: b64urlDecode(u), spec: entry.spec };
  }

  if (!p) return { error: 400, message: 'parametre manquant' };
  if (!signatureMatches(sign(String(p)), s)) return { error: 403, message: 'signature invalide' };

  try {
    const payload = JSON.parse(b64urlDecode(p));
    // Playlist synthetique (mini-master fourni par l'addon): pas d'URL amont a joindre.
    if (typeof payload.pl === 'string') {
      const { pl, base, ...spec } = payload;
      return { inline: pl, base: base || '', spec };
    }
    const { u: target, ...spec } = payload;
    return { target, spec };
  } catch {
    return { error: 400, message: 'payload illisible' };
  }
}

async function handle(req, res) {
  if (!config.STREAM_PROXY_ENABLED) {
    return res.status(503).type('text/plain').send('proxy de flux desactive (STREAM_PROXY_ENABLED=false)');
  }

  // Le lecteur de la WebUI lit ces flux avec hls.js, soumis au CORS quand la WebUI n'est
  // pas ouverte sur l'origine de PUBLIC_URL. Les liens sont signes: rien a proteger de plus.
  res.set('Access-Control-Allow-Origin', '*');

  const { target, spec, inline, base, error, message } = readRequest(req);
  if (error) return res.status(error).type('text/plain').send(message);

  // Playlist synthetique fournie par l'addon: on la reecrit (enfants proxifies) et on la
  // sert telle quelle, sans requete amont.
  if (inline !== undefined) {
    const rewritten = rewritePlaylist(inline, base || publicBase(), spec);
    const body = Buffer.from(rewritten, 'utf8');
    trace(req, '(inline)', `mini-master reecrit (${body.length} o)`);
    res
      .status(200)
      .set('Content-Type', 'application/vnd.apple.mpegurl')
      .set('Content-Length', String(body.length))
      .set('Accept-Ranges', 'none')
      .set('Cache-Control', 'no-store');
    return req.method === 'HEAD' ? res.end() : res.end(body);
  }

  if (!/^https?:\/\//i.test(String(target))) {
    return res.status(400).type('text/plain').send('URL cible invalide');
  }

  const rule = ruleFor(target, spec) || {};
  const skip = Number(rule.skipBytes) > 0 ? Number(rule.skipBytes) : 0;
  const isHead = req.method === 'HEAD';
  const clientRange = req.headers.range;

  try {
    // --- Playlist: on la reecrit pour capturer tout ce qu'elle reference ---------------
    // Cette voie ne depend NI de la methode NI du Range demande. Une playlist renvoyee
    // telle quelle est une playlist perdue: le lecteur ira chercher ses segments en
    // direct, sans nos en-tetes ni nos transformations. Or AVFoundation (iOS) sonde en
    // HEAD et en Range la ou ExoPlayer (Android) fait un simple GET -- exclure ces deux
    // cas rendait donc les flux injouables sur iPad alors qu'ils marchaient sur Android.
    if (looksLikePlaylist(target, spec)) {
      const rewritten = await fetchPlaylist(target, spec);
      if (rewritten) {
        const body = Buffer.from(rewritten, 'utf8');
        trace(req, target, `playlist reecrite (${body.length} o)`);
        res
          .status(200)
          .set('Content-Type', 'application/vnd.apple.mpegurl')
          // La taille de NOTRE playlist n'a rien a voir avec celle de l'originale (chaque
          // URI y est reecrite). Relayer le Content-Length de l'amont la ferait tronquer.
          .set('Content-Length', String(body.length))
          // On sert la playlist d'un bloc: un Range n'a pas de sens dessus, et repondre 200
          // a un client qui en demandait un est licite.
          .set('Accept-Ranges', 'none')
          .set('Cache-Control', 'no-store');
        return isHead ? res.end() : res.end(body);
      }
      // Ce n'etait pas une playlist malgre son URL: on repart en passe-plat ci-dessous.
    }

    // Petit fichier texte que l'amont ne rend qu'a l'empreinte TLS de Chrome (sous-titres Vodix).
    if (rule.chromeTls) {
      const { status, text } = await require('./hosterImpit').fetchText(target, spec.h);
      res.status(status).type(rule.contentType || 'text/plain');
      return isHead ? res.end() : res.send(text);
    }

    // --- Passe-plat ------------------------------------------------------------------
    const headers = { ...spec.h };
    const shifted = skip && clientRange ? shiftRange(clientRange, skip) : null;
    if (clientRange) headers.Range = shifted ? shifted.header : clientRange;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];

    // Jamais de compression sur un segment.
    //
    // axios reclame gzip par defaut. Avec `decompress: false`, on relayait donc un corps
    // COMPRESSE accompagne de son Content-Encoding -- correct pour un navigateur, illisible
    // pour les lecteurs video, qui ne dechiffrent pas cet en-tete et voient du bruit. Le
    // proxy de reference contourne le probleme autrement (il decompresse et retire
    // l'en-tete); demander l'identite est plus simple et ne coute rien: une video est deja
    // compressee, gzip ne lui gagne rien.
    // Sauf recette contraire: le CDN fsvid/vidzy sert un leurre a tout autre en-tete que celui de Chrome.
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) headers['Accept-Encoding'] = 'identity';

    const upstream = await axios({
      method: isHead ? 'head' : 'get',
      url: target,
      headers,
      // Toujours en flux, jamais en texte: un segment video decode en UTF-8 est un
      // segment video corrompu.
      responseType: 'stream',
      // On ne touche a rien, compression comprise: le lecteur sait la gerer, et
      // decompresser fausserait le Content-Length qu'on relaie.
      decompress: false,
      timeout: config.STREAM_PROXY_TIMEOUT_MS,
      maxRedirects: 5,
      ...(spec.a ? playlistAgents(spec) : { httpsAgent: insecureAgent }),
      validateStatus: () => true,
    });

    if (upstream.status >= 400) {
      console.warn(`[streamProxy] amont ${upstream.status} sur ${target.slice(0, 100)}`);
    }

    res.status(upstream.status);
    for (const name of PASSTHROUGH_HEADERS) {
      const value = upstream.headers[name];
      if (value !== undefined) res.set(name, value);
    }

    // Un type MIME de page web sur ce qui devrait etre un segment: soit l'amont a
    // repondu une page d'erreur en 200 (les CDN le font au lieu d'un 403), soit il a
    // simplement mal etiquete de la video. Les deux cas se distinguent en lisant les
    // octets -- et se confondaient jusqu'ici en un lecteur qui boucle sans rien dire.
    const upstreamType = String(upstream.headers['content-type'] || '');
    let corrected = null;
    if (!isHead && !rule.contentType && (!upstreamType || /text\/(html|plain)/i.test(upstreamType))) {
      const head = await peek(upstream.data, 512);
      corrected = sniffMediaType(head);
      if (corrected) {
        res.set('Content-Type', corrected);
        trace(req, target, `type MIME corrige "${upstreamType || '(absent)'}" -> ${corrected}`);
      } else if (upstreamType) {
        console.warn(
          `[streamProxy] l'amont a repondu du ${upstreamType} la ou une video est attendue ` +
            `(${upstream.status}) -- page d'erreur ou anti-bot ? ${target.slice(0, 90)}`,
        );
      }
    }

    if (rule.contentType) res.set('Content-Type', rule.contentType);

    trace(
      req,
      target,
      `passe-plat ${upstream.status}${skip ? ` (amorce de ${skip} o retiree)` : ''}${corrected ? ` (type corrige -> ${corrected})` : ''}`,
    );

    if (skip) {
      if (shifted && upstream.headers['content-range']) {
        res.set('Content-Range', unshiftContentRange(upstream.headers['content-range'], skip));
      } else if (!clientRange) {
        const length = Number(upstream.headers['content-length']);
        if (Number.isFinite(length) && length > skip) res.set('Content-Length', String(length - skip));
      }
    }

    if (isHead) return res.end();

    // Pour l'onglet Stats: le proxy ne connait pas la source, seulement l'hote qui sert.
    stats.proxyRequest();
    let host = 'autre';
    try { host = new URL(target).hostname; } catch { /* cible illisible */ }
    upstream.data.on('data', (chunk) => stats.proxyTraffic(host, chunk.length));

    upstream.data.on('error', (err) => {
      if (!isClientGone(err)) console.warn(`[streamProxy] flux interrompu sur ${target.slice(0, 80)}: ${err.message}`);
      else trace(req, target, `flux ferme par le lecteur (${err.code || err.message})`);
      res.destroy();
    });
    // Le lecteur ferme souvent la connexion en cours de route (seek, changement de piste):
    // sans ca, la requete sortante continuerait a tirer des octets dans le vide.
    res.on('close', () => upstream.data.destroy());

    // Sans Range, l'amorce est encore en tete du corps: c'est ici qu'on la retire. Avec
    // Range, elle a deja ete sautee par le decalage applique a la requete.
    return skip && !clientRange
      ? upstream.data.pipe(skipFirstBytes(skip)).pipe(res)
      : upstream.data.pipe(res);
  } catch (err) {
    // Un lecteur qui abandonne en cours de requete n'est pas un echec du proxy.
    if (isClientGone(err)) {
      trace(req, target, `abandonne par le lecteur (${err.code || err.message})`);
      if (!res.headersSent) res.destroy();
      return undefined;
    }
    console.warn(`[streamProxy] echec sur ${String(target).slice(0, 100)}: ${err.message}`);
    if (!res.headersSent) res.status(502).type('text/plain').send(`proxy: ${err.message}`);
    return undefined;
  }
}

function mount(app) {
  for (const route of [ROUTE, routeFor(true)]) {
    app.get(route, handle);
    app.head(route, handle);
  }
}

module.exports = { ROUTE, mount, sign, signatureMatches, proxyUrl, proxyInlinePlaylist, playlistAgents, isProxied, targetOf, sourceOf, inlineOf, headersOf, localize, publicBase };
