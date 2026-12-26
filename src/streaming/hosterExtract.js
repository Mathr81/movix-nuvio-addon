const crypto = require('crypto');
const axios = require('axios');
const config = require('../core/config');
const breaker = require('../core/breaker');
const voe = require('./hosterVoe');
const veev = require('./hosterVeev');
const byse = require('./hosterByse');
const impitHosters = require('./hosterImpit');
const turbo = require('./hosterTurbo');
const streamProxy = require('./streamProxy');

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Extraction des liens d'embed en URLs de flux.
 *
 * CE MODULE A CHANGE DE ROLE. Movix a ferme ses surfaces d'extraction publiques:
 *
 *  - `/api/extract-<hebergeur>` et `/api/voe/m3u8` sur proxiesembed exigent maintenant
 *    l'en-tete `x-internal-key`, un secret partage uniquement entre Mainapi et
 *    proxiesembed (media_signing.py, `_require_internal`). Un appel sans lui recoit
 *    `403 INTERNAL_KEY_REQUIRED`;
 *  - `/api/extract-supervideo` et `/api/extract-dropload` sur Mainapi n'existent plus;
 *  - il n'existe volontairement AUCUN remplacant prenant une URL en parametre: une telle
 *    route etait une cible controlable par le client, et c'est precisement la faille que
 *    la refonte ferme (routes/mediaExtract.js le dit explicitement).
 *
 * L'extraction se fait desormais DANS LES ROUTES CATALOGUE, avec `?resolve=1` et une cle
 * VIP -- cf. src/sources/resolved.js. Ce qui arrive ici est donc ce que le serveur n'a
 * PAS resolu, et il ne reste que les extracteurs que l'addon sait faire tourner seul,
 * sans rien demander a Movix:
 *
 *   voe        repli local complet (src/streaming/hosterVoe.js)
 *   darkibox     lecture du HTML de la page d'embed
 *   oneupload    idem
 *   sharecloudy  idem, flux servi par le proxy (le CDN exige Origin/Referer)
 *   lulustream, uqload, mixdrop, vidsonic
 *                lecteur jwplayer generique: HTML de l'embed, script P.A.C.K.E.R.
 *                depaquete (sans l'executer). Tente aussi en dernier recours sur tout
 *                hebergeur inconnu: la famille VidHide (morencius, hanerix...) change
 *                de domaine sans cesse et se lit de la meme facon.
 *   byse         Filemoon et ses miroirs: API JSON chiffree AES-GCM (src/streaming/hosterByse.js)
 *   upns, seekstreaming
 *                lecteurs `#<id>` (flemmix, coflix, embedseek...): un resolveur rend
 *                l'embed du vrai hebergeur, extrait ensuite comme les redirecteurs
 *   streamorigin embedorigin.cc: JSON dans la page, `hls` jouable sans en-tetes
 *   frvideosrc   agregateur: sa propre API rend des embeds, repasses ici un par un
 *   redirector   trakx.lol / kokoflix.lol (FStream): simples redirections vers le vrai
 *                hebergeur, qu'on suit avant de relancer la detection sur la cible
 *
 * Tout le reste demande la resolution serveur. Renvoyer "no-extractor" pour ces liens
 * n'est pas une regression: sans cle VIP ils n'etaient de toute facon plus extractibles
 * par personne d'autre que le site lui-meme.
 */

/**
 * Miroir de Mainapi/utils/embedExtraction.js (HOSTER_PATTERNS), lui-meme miroir de
 * src/utils/hosterRegistry.ts cote site. Liste reprise telle quelle a l'amont: elle est
 * bien plus fournie que la precedente, notamment sur Voe.
 *
 * Deux strategies, selon le nom de l'hebergeur:
 *  - nom distinctif (uqload, vidmoly, fsvid...): un simple mot suffit et couvre tous ses
 *    TLD presents et futurs;
 *  - domaines DELIBEREMENT anonymes: il faut une liste explicite. Voe en est le cas
 *    d'ecole -- il renouvelle ses domaines de sortie environ tous les mois, avec des noms
 *    qui ne contiennent pas "voe" (ralphysuccessfull.com, prepareddare...).
 *
 * Cette liste vieillit donc par construction. HOSTER_PATTERNS_EXTRA permet d'ajouter un
 * domaine sans toucher au code, comme le site le fait avec ses "hosters custom & regex".
 */
const BUILTIN_HOSTER_PATTERNS = {
  // En PREMIER: le libelle FStream ("Dood", "Voe") ne dit rien du redirecteur lui-meme,
  // c'est sa cible qui decide de l'extracteur.
  redirector: ['trakx\\.lol', 'kokoflix\\.lol'],
  frvideosrc: ['frvideosrc\\.'],
  upns: ['\\.upns?\\.'],
  voe: [
    // voe.<tld> + les variantes `voe-unblock`, `v-o-e-unblock`, `voeunbl0ck12`...
    'voe\\.',
    '(?:v-?o-?e)?-?un-?bl[o0]?c?k\\d{0,2}(?:-?voe)?\\.',
    // Alias sans "voe" dans le nom, tenus a jour d'apres les domaines de sortie observes.
    '(?:19turanosephantasia|20demidistance9elongations|30sensualizeexpression|321naturelikefurfuroid|35volitantplimsoles5|449unceremoniousnasoseptal|745mingiestblissfully|adrianmissionminute|alleneconomicmatter|antecoxalbobbing1010|anthonysaline|apinchcaseation|audaciousdefaulthouse|auraleanline|availedsmallest|bigclatterhomesguideservice)\\.',
    '(?:boonlessbestselling244|bradleyviewdoctor|brittneystandardwestern|brucevotewithin|caseyimpactstation|charlestoughrace|christopheruntilpoint|chromotypic|chuckle-tube|cindyeyefinal|claudiosepulchral|conscientiousedu|counterclockwisejacky|crownmakermacaronicism|crystaltreatmenteast|cyamidpulverulence530)\\.',
    '(?:dianaavoidthey|diananatureforeign|donaldlineelse|edwardarriveoften|effortlessexperim|ellenpoliticalfollow|erikcoldperson|figeterpiazine|fittingcentermondaysunday|fraudclatterflyingcar|gamoneinterrupted|garylargeavailable|generatesnitrosate|goofy-banana|graceaddresscommunity|greaseball6eventual20)\\.',
    '(?:guidon40hyporadius9|heatherdiscussionwhen|housecardsummerbutton|ianrequireadult|jamessoundcost|jamiesamewalk|jasminetesttry|jayservicestuff|jeanprofessorcentral|jefferycontrolmodel|jennifercertaindevelopment|jennifereconomicgive|jessicachoosemake|jessicayeahcatch|jilliandescribecompany|johnalwayssame)\\.',
    '(?:johnbeyondnation|jonathansociallike|josephseveralconcern|juliewomanwish|kathleenmemberhistory|kellywhatcould|kennethofficialitem|kinoger|kristiesoundsimply|lancewhosedifficult|launchreliantcleaverriver|lauradaydo|letsupload|lisatrialidea|loriwithinfamily|lukecomparetwo)\\.',
    '(?:lukesitturn|mariatheserepublican|marissasharecareer|matriculant401merited|matthewhotelscience|maxfinishseveral|metagnathtuggers|michaelapplysome|mikaylaarealike|nathanfromsubject|nectareousoverelate|nonesnanking|ogladaj|pamelachangemission|paulkitchendark|preferciseaccurate)\\.',
    '(?:prepareddare|ralphysuccessfull|realfinanceblogcenter|rebeccaneverbase|rebeccapracticeloss|reputationsheriffkennethsand|richardsignfish|roberteachfinal|robertordercharacter|robertplacespace|sandratableother|sandrataxeight|scatch176duplicities|sethniceletter|shannonpersonalcost|simpulumlamerop|smoki)\\.',
    '(?:stevenfamilyedge|stevenimaginelittle|strawberriesporail|telyn610zoanthropy|timberwoodanotia|timmaybealready|toddpartneranimal|toxitabellaeatrebates306|tracylocalschool|uptodatefinishconferenceroom|valeronevijao|walterprettytheir|wolfdyslectic|yodelswartlike)\\.',
    // Domaines Voe des lecteurs d'anime-sama (amont, 2026-10-19 et 2026-11-24).
    '(?:arianathankspecial|caseyseemavoid|claireguessthousand|derricknationtop|jamesbornmain|jeremyparticipantanything|megankiddifference|teresapoliticallearn)\\.',
  ],
  // `ansembed` sert le lecteur Vidmoly sous un autre nom: meme extracteur.
  vidmoly: ['vidmoly', 'ansembed', 'voembed'],
  uqload: ['uqload'],
  sibnet: ['sibnet'],
  // Veev partage `doods.to` avec la nebuleuse DoodStream mais a son propre protocole: il
  // doit donc etre teste AVANT `doodstream`, dont le motif `dood` l'attraperait sinon
  // (l'ordre des cles fait foi ici).
  veev: ['veev\\.', 'poophq', 'doods\\.to'],
  doodstream: [
    'doodstream', 'd0000d', 'd000d', 'd0o0d', 'do0od',
    'dood\\.', 'doodster', 'dooodster', 'dooood', 'doodcdn',
    'myvidplay', 'dsvplay', 'doply', 'playmogo',
    'ds2play', 'ds2video', 'dood2', 'all3do', 'do7go',
    'vidply', 'vide0\\.net', 'vvide0', 'd-s\\.io',
  ],
  lulustream: [
    'lulustream', 'luluvdo', 'luluvdoo', 'luluvid', 'lulu\\.st',
    'streamhihi', 'd00ds\\.site', 'cdn1\\.site', '732eg54de642sa',
  ],
  vidara: ['vidara\\.(?:to|so)'],
  seekstreaming: [
    'embedseek', 'embed4me', 'servicecatalog',
    'technicalcatalog', 'seekplayer', 'seeks\\.cloud', 'seekplays',
  ],
  vidzy: ['vidzy'],
  // Filemoon sert desormais le lecteur Byse, comme ses miroirs anonymes.
  byse: ['filemoon', 'byse[a-z]*\\.', 'kaydendown'],
  mixdrop: ['mixdrop', 'mxdrop', 'm1xdrop'],
  vidsonic: ['vidsonic'],
  fsvid: ['fsvid'],
  // Hors liste amont: ces trois-la n'ont jamais eu d'extracteur cote Movix, l'addon les
  // lit lui-meme depuis le HTML de la page d'embed.
  darkibox: ['darkibox'],
  streamorigin: ['embedorigin', 'streamorigin'],
  oneupload: ['oneupload'],
  sharecloudy: ['sharecloudy'],
  turboembed: ['turboembed'],
  // Famille Earnvids/SmoothPre (domaines repris de l'amont, hosterRegistry.ts du 2026-11-24).
  earnvids: ['smoothpre', 'morencius', 'movearnpre', 'earnvids', 'minochinos', 'dingtezuni', 'callistanise', 'wishonly', 'streamhg'],
};

/** Hebergeurs que l'addon sait extraire SEUL, sans passer par Movix. */
const JWPLAYER_HOSTERS = new Set(['lulustream', 'uqload', 'mixdrop', 'vidsonic', 'vidmoly', 'earnvids']);

/**
 * Earnvids et StreamHG (wishonly...) n'affichent la video ("Video embed restricted for this
 * domain") que sous le site qui l'integre: on se presente comme le lecteur de Coflix.
 * shortcut: un seul site rejoue; a passer par source si anime-sama en sert en direct.
 */
const EMBED_REFERER = 'https://lecteurvideo.com/';
const EMBED_RESTRICTED = /embed restricted for this domain/i;

/**
 * vidmoly.to renvoie vers un parking publicitaire (meme un vrai navigateur, meme via le NAS)
 * et vidmoly.me redirige vers `embed-embed.html`: on lit directement le miroir vidmoly.biz.
 */
function vidmolyPage(embedUrl) {
  const url = new URL(embedUrl);
  if (/(^|\.)vidmoly\.(?:to|me|net)$/i.test(url.hostname)) {
    url.protocol = 'https:';
    url.hostname = 'vidmoly.biz';
  }
  return url.href;
}
const LOCAL_EXTRACTORS = new Set(['voe', 'veev', 'byse', 'upns', 'seekstreaming', 'streamorigin', 'frvideosrc', 'darkibox', 'oneupload', 'sharecloudy', 'redirector', 'fsvid', 'vidzy', 'doodstream', 'turboembed', ...JWPLAYER_HOSTERS]);

/** Le CDN de Sharecloudy (shareNNNNN.sharecloudy.com) rend 403 sans l'Origin de son lecteur. */
const SHARECLOUDY_ORIGIN = 'https://sharecloudy.com';

/** Motifs compiles, alias supplementaires de la configuration inclus. */
const HOSTER_PATTERNS = (() => {
  const merged = Object.fromEntries(
    Object.entries(BUILTIN_HOSTER_PATTERNS).map(([hoster, patterns]) => [hoster, [...patterns]]),
  );

  for (const entry of config.HOSTER_PATTERNS_EXTRA) {
    const separator = entry.indexOf(':');
    const hoster = entry.slice(0, separator).trim().toLowerCase();
    const pattern = entry.slice(separator + 1).trim();
    if (separator < 1 || !pattern) {
      console.warn(`[extract] HOSTER_PATTERNS_EXTRA: "${entry}" ignore (attendu "hebergeur:motif")`);
      continue;
    }
    if (!merged[hoster]) {
      console.warn(`[extract] HOSTER_PATTERNS_EXTRA: hebergeur inconnu "${hoster}" (connus: ${Object.keys(merged).join(', ')})`);
      continue;
    }
    merged[hoster].push(pattern);
    console.log(`[extract] motif supplementaire pour ${hoster}: ${pattern}`);
  }

  return Object.fromEntries(
    Object.entries(merged).map(([hoster, patterns]) => [
      hoster,
      patterns.map((pattern) => {
        try {
          return new RegExp(pattern, 'i');
        } catch {
          console.warn(`[extract] motif invalide ignore pour ${hoster}: ${pattern}`);
          return null;
        }
      }).filter(Boolean),
    ]),
  );
})();

function detectHoster(url, playerNameHint) {
  const haystack = `${url} ${playerNameHint || ''}`;
  for (const [hoster, patterns] of Object.entries(HOSTER_PATTERNS)) {
    if (patterns.some((pattern) => pattern.test(haystack))) return hoster;
  }
  return null;
}

/** Vrai si l'addon peut extraire ce lien lui-meme. */
function hasLocalExtractor(url, playerNameHint) {
  const hoster = detectHoster(url, playerNameHint);
  return !!hoster && LOCAL_EXTRACTORS.has(hoster);
}

/**
 * Darkibox et OneUpload sont extraits par regex sur le HTML de la page d'embed.
 * Le frontend passe par un proxy CORS (contrainte navigateur uniquement) -- depuis Node
 * on interroge le hoster directement, ce qui evite un intermediaire.
 */
async function fetchEmbedHtml(url, referer) {
  const { data } = await axios.get(url, {
    timeout: 8000,
    responseType: 'text',
    headers: { 'User-Agent': BROWSER_UA, ...(referer ? { Referer: referer } : {}) },
  });
  return typeof data === 'string' ? data : String(data);
}

function firstMatch(html, patterns) {
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match && match[1]) return match[1];
  }
  return null;
}

/**
 * Depaquete un script `eval(function(p,a,c,k,e,d){...}('...',a,c,'...'.split('|')))` par
 * simple substitution de mots: le code distant n'est jamais execute.
 */
function unpackPacker(html) {
  const m = html.match(/}\('([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/);
  if (!m) return null;
  const [, payload, radix, count, keywords] = m;
  const base = Number(radix);
  const words = keywords.split('|');
  const encode = (n) =>
    (n < base ? '' : encode(Math.floor(n / base))) + ((n %= base) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  const dict = {};
  for (let i = Number(count) - 1; i >= 0; i--) dict[encode(i)] = words[i] || encode(i);
  return payload.replace(/\b\w+\b/g, (w) => dict[w] ?? w);
}

/**
 * Cible d'un redirecteur FStream: en-tete Location (302/303) ou `location.href = '...'`
 * (trakx.lol/voeN). `null` = lien mort (404, 410, "Video unavailable", erreur SQL du site).
 * Seule une panne reseau remonte en exception.
 */
async function resolveRedirect(url) {
  const res = await axios.get(url, {
    timeout: 8000,
    responseType: 'text',
    maxRedirects: 0,
    validateStatus: () => true,
    headers: { 'User-Agent': BROWSER_UA },
  });
  const location = res.headers.location;
  if (res.status >= 300 && res.status < 400 && location) return new URL(location, url).href;
  if (res.status === 200 && typeof res.data === 'string') {
    return firstMatch(res.data, [/location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/]);
  }
  return null;
}

/**
 * Source d'un lecteur jwplayer, en clair ou dans un script P.A.C.K.E.R.: m3u8 d'abord
 * (`file:` ou la table `links` de VidHide), puis mp4 (`MDCore.wurl` de Mixdrop).
 * `null` si la page ne livre rien; une erreur de transport remonte.
 */
async function extractJwPlayer(embedUrl) {
  // Sans Referer: un Referer de domaine miroir (uqload.cx -> .vc) fait servir une page vide.
  let html = await fetchEmbedHtml(embedUrl);
  if (EMBED_RESTRICTED.test(html)) html = await fetchEmbedHtml(embedUrl, EMBED_REFERER);
  // Page d'attente anti-robot (vidmoly, voe): rebond `?ch=1&js=<jeton>` vers elle-meme.
  const hop = html.match(/window\.location\.replace\(\s*['"]([^'"]+)['"]/);
  if (hop) html = await fetchEmbedHtml(new URL(hop[1], embedUrl).href, embedUrl);

  // Vidsonic: URL en hex, a l'envers, decoupee par des `|`.
  const hex = html.match(/_0x1\s*=\s*'([0-9a-f|]{40,})'/i);
  const reversed = hex ? Buffer.from(hex[1].replace(/\|/g, ''), 'hex').toString('utf8').split('').reverse().join('') : '';
  const text = `${html}\n${unpackPacker(html) || ''}\nfile:"${reversed}"`;
  const url = firstMatch(text, [
    /file:\s*["'](https?:\/\/[^"']+\.m3u8[^"']*)/i,
    /["']hls\d["']\s*:\s*["'](https?:\/\/[^"']+\.m3u8[^"']*)/i,
    /file:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)/i,
    /wurl\s*=\s*["']((?:https?:)?\/\/[^"']+)/i,
  ]);
  // Lecteur anonyme (cible de kokoflix, sufgbva.co...): le jwplayer recoit son flux d'un POST JSON.
  if (!url && html.includes('streaming_url') && html.includes('/api/stream')) {
    const filecode = new URL(embedUrl).pathname.split('/').filter(Boolean).pop();
    const { data } = await axios.post(new URL('/api/stream', embedUrl).href, { filecode }, {
      timeout: 8000,
      headers: { 'User-Agent': BROWSER_UA, Referer: embedUrl },
    });
    if (typeof data?.streaming_url === 'string' && /^https?:\/\//.test(data.streaming_url)) return data.streaming_url;
  }
  // Vidzy/fsvid servent un leurre `/troll/master.m3u8` a qui n'est pas leur lecteur.
  if (!url || /\/troll\//.test(url)) {
    if (voe.DEAD_PAGE.test(html)) throw Object.assign(new Error('video supprimee'), { deleted: true });
    // Uqload refuse certaines videos aux IP de datacenter: ce n'est ni une panne ni une suppression.
    if (/through a VPN, proxy or hosting network/i.test(html)) throw Object.assign(new Error('IP de datacenter refusee'), { reason: 'ip-bloquee' });
    return null;
  }
  return url.startsWith('//') ? `https:${url}` : url;
}

/**
 * upns (`*.upns.*`, `*.upn.*`) et seekstreaming (`*.embedseek.com`...) partagent depuis
 * 2026-11 le meme lecteur: `https://<domaine>/#<id>` -> `/api/public/resolve?file1=<id>`,
 * qui rend l'embed du vrai hebergeur (`{ok, url}`). `null` = video supprimee.
 */
async function resolveFileHash(embedUrl) {
  const { origin, hash } = new URL(embedUrl);
  const id = hash.slice(1);
  if (!id) return null;
  const { data } = await axios.get(`${origin}/api/public/resolve?file1=${encodeURIComponent(id)}`, {
    timeout: 8000,
    validateStatus: (status) => status < 500,
    headers: { 'User-Agent': BROWSER_UA, Referer: embedUrl },
  });
  return data?.ok && typeof data.url === 'string' && /^https?:\/\//.test(data.url) ? data.url : null;
}

/**
 * Stream Origin (embedorigin.cc/e/<code>): les donnees du lecteur sont dans la page, en JSON
 * (`<script id="so-play">`), mais sans flux au premier chargement (2026-12). Comme le lecteur:
 * annoncer la vue (`beat`, jeton `view`), puis recharger la page avec le jeton `ad`.
 * L'adresse rendue vaut 1 h, plus que STREAM_TTL_MS; les segments (Google) n'expirent pas avec elle.
 */
async function extractStreamOrigin(embedUrl) {
  const { origin, pathname } = new URL(embedUrl);
  const page = `${origin}${pathname}`;
  let data = streamOriginData(await fetchEmbedHtml(page, page));
  if (data && !data.hls && !data.mp4 && data.ad) {
    await axios.post(
      `${origin}/app/v1/play/${pathname.split('/').filter(Boolean).pop()}/beat`,
      { session: crypto.randomUUID(), watched_sec: 0, adblock: false, ref: '', pos: 0, len: 0, view: data.view },
      { timeout: 8000, headers: { 'User-Agent': BROWSER_UA, Referer: page, Origin: origin } },
    );
    data = streamOriginData(await fetchEmbedHtml(`${page}?${new URLSearchParams({ ad: data.ad })}`, page));
  }
  return data?.hls || data?.mp4 || null;
}

function streamOriginData(html) {
  const json = html.match(/<script[^>]*id="so-play"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  return (json && JSON.parse(json).data) || null;
}

/**
 * Agregateur frvideosrc: la page porte un jeton pour SA propre API, qui rend les embeds
 * (mixdrop, dood, dropload...). Seule la forme film est connue (`/film/<imdb sans tt>`).
 */
async function frvideosrcEmbeds(embedUrl) {
  // Le CDN garde la page en cache avec un jeton deja expire: parametre unique pour l'eviter.
  const fresh = new URL(embedUrl);
  fresh.searchParams.set('_', Date.now());
  const page = String(await fetchEmbedHtml(fresh.href));
  const body = page.match(/body:\s*JSON\.stringify\((\{[^)]*\})\)/);
  if (!body) return [];
  // Objet litteral JS (cles nues, apostrophes) -> JSON.
  const payload = JSON.parse(body[1].replace(/'/g, '"').replace(/([{,]\s*)(\w+)\s*:/g, '$1"$2":'));
  const { data } = await axios.post(new URL('/api/embed-links', embedUrl).href, payload, {
    timeout: 8000,
    headers: { 'User-Agent': BROWSER_UA, Referer: embedUrl },
  });
  return (data?.sources || [])
    .filter((s) => typeof s.url === 'string')
    .sort((a, b) => (a.rank || 99) - (b.rank || 99))
    .map((s) => s.url);
}

/** Flux d'un lecteur jwplayer, proxifie avec l'Origin/Referer de sa page d'embed. */
function proxyFromEmbed(url, embedUrl) {
  if (!config.STREAM_PROXY_ENABLED) return url;
  const origin = new URL(embedUrl).origin;
  // shortcut: plusieurs CDN (lulu, uqload) acceptent le flux sans en-tetes; proxifie quand
  // meme car leurs jetons portent un parametre d'IP (`i=`). A retirer si le debit du proxy pese.
  return streamProxy.proxyUrl(url, { headers: { accept: '*/*', origin, referer: `${origin}/`, 'user-agent': BROWSER_UA } });
}

/**
 * Disjoncteur par hebergeur: un hebergeur qui rend cinq 502 d'affilee par fiche fait
 * payer a chaque fois un aller-retour et un delai d'attente.
 */
const extractBreaker = breaker.create({
  streak: () => config.HOSTER_FAILURE_STREAK,
  cooldownMs: () => config.HOSTER_COOLDOWN_MS,
  label: 'extract',
});

const breakerState = extractBreaker.state;

/**
 * Voe, extrait ici de bout en bout.
 *
 * Le flux obtenu vient du CDN de Voe, qui n'accepte que le Referer de son propre lecteur:
 * on le passe par le proxy de flux, exactement comme les addons. Sans ca l'URL serait
 * exacte et pourtant injouable.
 *
 * Laisse remonter les erreurs de TRANSPORT (reseau, 5xx): elles seules disent quelque
 * chose de l'etat du service, et c'est a l'appelant d'en tirer les consequences. Un
 * `no-json`/`no-source` ne dit rien de tel -- c'est une page qui a bien repondu mais dont
 * la video est morte, cas parfaitement ordinaire.
 */
async function extractVoeLocally(embedUrl) {
  const result = await voe.extract(embedUrl);
  if (!result.ok) {
    console.warn(`[extract:voe] rien a extraire de ${embedUrl}: ${result.reason}`);
    return { ok: false, reason: result.reason === 'unavailable' ? 'deleted' : 'no-url-field' };
  }

  const url = config.STREAM_PROXY_ENABLED
    ? streamProxy.proxyUrl(result.url, {
        headers: {
          accept: '*/*',
          origin: 'https://voe.sx',
          referer: 'https://voe.sx/',
          'user-agent': voe.BROWSER_UA,
        },
      })
    : result.url;
  return { ok: true, url, hoster: 'voe' };
}

/**
 * Resout un lien d'embed que le serveur n'a pas resolu.
 *
 * `reason: 'server-only'` designe un hebergeur parfaitement extractible, mais seulement
 * par Movix: le lien n'est pas mort, il manque `resolve=1` et une cle VIP valide. C'est
 * une cause a distinguer de "no-extractor" (personne ne sait le lire), sans quoi une
 * cle VIP absente ressemble a un catalogue vide.
 */
async function extractDirectUrl(embedUrl, playerNameHint) {
  const hoster = detectHoster(embedUrl, playerNameHint);
  if (!hoster) {
    // Alias Voe pas encore listes (noms de personnes, renouveles chaque mois): on les
    // reconnait a la forme de l'URL, `/e/<12 caracteres>`.
    if (/^\/e\/[a-z0-9]{12}\/?$/i.test(new URL(embedUrl).pathname)) {
      const result = await extractDirectUrl(embedUrl, 'voe.');
      if (result.ok) return result;
    }
    // Dernier recours: beaucoup d'hebergeurs anonymes sont un simple jwplayer.
    const url = await extractJwPlayer(embedUrl).catch(() => null);
    if (!url) return { ok: false, reason: 'no-extractor' };
    return { ok: true, url: proxyFromEmbed(url, embedUrl), hoster: new URL(embedUrl).hostname };
  }
  if (!LOCAL_EXTRACTORS.has(hoster)) return { ok: false, reason: 'server-only', hoster };

  // Service connu pour etre en panne a l'instant: on ne paye pas l'aller-retour.
  if (extractBreaker.isOpen(hoster)) return { ok: false, reason: 'cooldown', hoster };

  if (hoster === 'redirector' || hoster === 'upns' || hoster === 'seekstreaming') {
    // Disjoncteur par domaine: fr.trakx.lol peut tomber sans que trakx.lol suive.
    const key = `redirector:${new URL(embedUrl).hostname}`;
    if (extractBreaker.isOpen(key)) return { ok: false, reason: 'cooldown', hoster };
    let target;
    try {
      target = hoster === 'redirector' ? await resolveRedirect(embedUrl) : await resolveFileHash(embedUrl);
      extractBreaker.noteRecovery(key);
    } catch (err) {
      console.warn(`[extract:redirector] echec HTTP pour ${embedUrl}: ${err.message}`);
      extractBreaker.noteOutage(key);
      return { ok: false, reason: 'http-error', hoster };
    }
    if (!target || detectHoster(target) === hoster) return { ok: false, reason: 'deleted', hoster };
    // Les alias Voe changent tous les mois; le chemin trakx (`/voe1/`, `/voe4/`) le dit, lui.
    const hint = /\/voe\d*\//i.test(embedUrl) ? 'voe.' : playerNameHint;
    return extractDirectUrl(target, hint);
  }

  if (hoster === 'frvideosrc') {
    let embeds;
    try {
      embeds = await frvideosrcEmbeds(embedUrl);
    } catch (err) {
      console.warn(`[extract:frvideosrc] echec HTTP pour ${embedUrl}: ${err.message}`);
      return { ok: false, reason: 'http-error', hoster };
    }
    // shortcut: un seul flux par lien frvideosrc (le premier extractible); a eclater en
    // plusieurs liens si l'agregateur se met a servir des hebergeurs que personne d'autre n'a.
    for (const url of embeds) {
      if (detectHoster(url) === 'frvideosrc') continue;
      const result = await extractDirectUrl(url, playerNameHint);
      if (result.ok) return result;
    }
    return { ok: false, reason: embeds.length ? 'no-url-field' : 'deleted', hoster };
  }

  if (hoster === 'turboembed') {
    try {
      const result = await turbo.extract(embedUrl, BROWSER_UA);
      extractBreaker.noteRecovery(hoster);
      if (!result.ok) return { ...result, hoster };
      // Playlists en `.txt`: sans cet indice, le proxy relaierait le master tel quel.
      const spec = { headers: { accept: '*/*', origin: result.origin, referer: `${result.origin}/`, 'user-agent': BROWSER_UA }, playlistHints: ['.txt'] };
      return { ok: true, url: config.STREAM_PROXY_ENABLED ? streamProxy.proxyUrl(result.url, spec) : result.url, hoster };
    } catch (err) {
      console.warn(`[extract:turboembed] echec pour ${embedUrl}: ${err.message}`);
      const status = err.response?.status;
      if (!status || status >= 500) extractBreaker.noteOutage(hoster);
      return { ok: false, reason: 'http-error', hoster, status };
    }
  }

  // Veev et Byse: module dedie, CDN qui n'accepte que l'Origin/Referer du lecteur.
  if (hoster === 'veev' || hoster === 'byse') {
    const module_ = hoster === 'veev' ? veev : byse;
    try {
      const result = await module_.extract(embedUrl);
      extractBreaker.noteRecovery(hoster);
      if (!result.ok) {
        console.warn(`[extract:${hoster}] rien a extraire de ${embedUrl}: ${result.reason}`);
        return { ok: false, reason: result.reason === 'unavailable' ? 'deleted' : result.reason, hoster };
      }
      // Proxy de flux, comme voe. Pour Byse le jeton est en plus lie au reseau (`asn=`).
      const url = config.STREAM_PROXY_ENABLED
        ? streamProxy.proxyUrl(result.url, {
            headers: { accept: '*/*', origin: result.origin, referer: `${result.origin}/`, 'user-agent': module_.BROWSER_UA },
          })
        : result.url;
      return { ok: true, url, hoster };
    } catch (err) {
      console.warn(`[extract:${hoster}] echec HTTP pour ${embedUrl}: ${err.message}`);
      const status = err.response?.status;
      if (!status || status >= 500) extractBreaker.noteOutage(hoster);
      return { ok: false, reason: 'http-error', hoster, status };
    }
  }

  // fsvid, vidzy, DoodStream: empreinte TLS de Chrome (impit); Dood en plus via le NAS.
  if (hoster === 'fsvid' || hoster === 'vidzy' || hoster === 'doodstream') {
    const dood = hoster === 'doodstream';
    try {
      const result = dood ? await impitHosters.extractDood(embedUrl) : await impitHosters.extractPacked(embedUrl, unpackPacker);
      extractBreaker.noteRecovery(hoster);
      if (!result.ok) return { ...result, hoster };
      const spec = {
        headers: { accept: '*/*', origin: result.origin, referer: `${result.origin}/`, 'user-agent': BROWSER_UA },
        // La video Dood est liee a l'IP qui a obtenu le lien: tout le flux passe par le tunnel.
        ...(dood ? { playlistVia: 'SIMKL_PROXY_URL', allVia: true } : {}),
        // fsvid/vidzy: la master n'est vraie qu'en TLS Chrome; variantes et segments, eux, passent.
        // Et l'Accept-Encoding exact de Chrome, segments compris, sinon flux leurre.
        ...(dood ? {} : { chromeTls: true, headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br, zstd', origin: result.origin, referer: `${result.origin}/`, 'user-agent': BROWSER_UA } }),
      };
      return { ok: true, url: config.STREAM_PROXY_ENABLED ? streamProxy.proxyUrl(result.url, spec) : result.url, hoster };
    } catch (err) {
      console.warn(`[extract:${hoster}] echec pour ${embedUrl}: ${err.message}`);
      if (err.deleted) return { ok: false, reason: 'deleted', hoster };
      if (err.reason) return { ok: false, reason: err.reason, hoster };
      const status = err.response?.status;
      if (!status || status >= 500) extractBreaker.noteOutage(hoster);
      return { ok: false, reason: 'http-error', hoster, status };
    }
  }

  if (hoster === 'voe') {
    try {
      const local = await extractVoeLocally(embedUrl);
      // Le service a repondu, avec ou sans flux: il n'est pas en panne.
      extractBreaker.noteRecovery(hoster);
      // Le libelle "Voe" de FStream couvre aussi des jwplayer anonymes (dr0pstream, hanerix...).
      if (local.reason === 'no-json') {
        const url = await extractJwPlayer(embedUrl).catch(() => null);
        if (url) return { ok: true, url: proxyFromEmbed(url, embedUrl), hoster: new URL(embedUrl).hostname };
      }
      return { ...local, hoster: local.hoster || hoster };
    } catch (err) {
      // Les alias Voe se renvoient parfois le lien en boucle, video presente ou non: on
      // repasse une fois par voe.sx, qui tranche (404 si elle a ete supprimee).
      if (err.code === 'ERR_FR_TOO_MANY_REDIRECTS') {
        const { hostname, pathname } = new URL(embedUrl);
        if (hostname === 'voe.sx') return { ok: false, reason: 'deleted', hoster };
        return extractDirectUrl(`https://voe.sx/e/${pathname.split('/').filter(Boolean).pop()}`, playerNameHint);
      }
      console.warn(`[extract:voe] echec HTTP pour ${embedUrl}: ${err.message}`);
      const status = err.response?.status;
      if (!status || status >= 500) extractBreaker.noteOutage(hoster);
      return { ok: false, reason: 'http-error', hoster, status };
    }
  }

  try {
    if (JWPLAYER_HOSTERS.has(hoster) || hoster === 'streamorigin') {
      const page = hoster === 'vidmoly' ? vidmolyPage(embedUrl) : embedUrl;
      const url = hoster === 'streamorigin' ? await extractStreamOrigin(page) : await extractJwPlayer(page);
      extractBreaker.noteRecovery(hoster);
      if (url) return { ok: true, url: proxyFromEmbed(url, page), hoster };
      console.warn(`[extract:${hoster}] aucune source trouvee dans le HTML de ${embedUrl}`);
      return { ok: false, reason: 'no-url-field', hoster };
    }

    const html = await fetchEmbedHtml(embedUrl, hoster === 'oneupload' ? 'https://oneupload.net/' : undefined);

    if (hoster === 'sharecloudy') {
      // Sharecloudy: jwplayer, `sources: [{ file: "https://shareNNNNN.sharecloudy.com/...m3u8" }]`.
      const url = firstMatch(html, [/file:\s*["']([^"']+\.m3u8[^"']*)/i, /"file":\s*"([^"]+\.m3u8[^"]*)"/i]);
      if (url) {
        extractBreaker.noteRecovery(hoster);
        // Segments compris: sans l'Origin/Referer du lecteur, le CDN refuse tout (403).
        const proxied = config.STREAM_PROXY_ENABLED
          ? streamProxy.proxyUrl(url, {
              headers: {
                accept: '*/*',
                origin: SHARECLOUDY_ORIGIN,
                referer: `${SHARECLOUDY_ORIGIN}/`,
                'user-agent': BROWSER_UA,
              },
              // Son nginx etiquette les .ts en `text/vnd.trolltech.linguist` (traductions Qt).
              rules: [{ match: '\\.ts(?:$|\\?)', contentType: 'video/mp2t' }],
            })
          : url;
        return { ok: true, url: proxied, hoster };
      }
    } else if (hoster === 'darkibox') {
      // Darkibox: bloc `sources: [{src: "...m3u8"}]`.
      const block = html.match(/sources:\s*\[([\s\S]*?)\]/);
      const url = block ? firstMatch(block[1], [/src:\s*"([^"]+)"/]) : null;
      if (url && url.includes('.m3u8')) {
        extractBreaker.noteRecovery(hoster);
        return { ok: true, url, hoster };
      }
    } else {
      // OneUpload: file/source/src, m3u8 d'abord puis mp4.
      const url = firstMatch(html, [
        /file:\s*["']([^"']+\.m3u8[^"']*)/i,
        /source:\s*["']([^"']+\.m3u8[^"']*)/i,
        /src:\s*["']([^"']+\.m3u8[^"']*)/i,
        /"file":\s*"([^"]+\.m3u8[^"]*)"/i,
        /"source":\s*"([^"]+\.m3u8[^"]*)"/i,
        /file:\s*["']([^"']+\.mp4[^"']*)/i,
        /source:\s*["']([^"']+\.mp4[^"']*)/i,
        /src:\s*["']([^"']+\.mp4[^"']*)/i,
        /"file":\s*"([^"]+\.mp4[^"]*)"/i,
        /"source":\s*"([^"]+\.mp4[^"]*)"/i,
      ]);
      if (url) {
        extractBreaker.noteRecovery(hoster);
        return { ok: true, url, hoster };
      }
    }

    console.warn(`[extract:${hoster}] aucune source trouvee dans le HTML de ${embedUrl}`);
    return { ok: false, reason: 'no-url-field', hoster };
  } catch (err) {
    const status = err.response?.status;
    if (err.deleted || status === 404 || status === 410) return { ok: false, reason: 'deleted', hoster, status };
    if (err.reason) return { ok: false, reason: err.reason, hoster };
    console.warn(`[extract:${hoster}] echec HTTP pour ${embedUrl}: ${err.message}`);
    // Panne de service (5xx, timeout, reseau) vs refus portant sur cette video (4xx).
    if (!status || status >= 500) extractBreaker.noteOutage(hoster);
    return { ok: false, reason: 'http-error', hoster, status };
  }
}

module.exports = {
  streamOriginData, vidmolyPage, detectHoster, hasLocalExtractor, extractDirectUrl, breakerState, LOCAL_EXTRACTORS, unpackPacker };
