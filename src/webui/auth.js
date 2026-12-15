const crypto = require('crypto');
const path = require('path');
const config = require('../core/config');

/**
 * Connexion a la WebUI et aux routes d'administration (/debug, /hub, /simkl, /nuvio, /trakt).
 *
 * Avant: HTTP Basic, dont la fenetre du navigateur revient sans cesse (surtout dans la PWA)
 * et qui ne couvrait que /ui. Maintenant: une page de connexion et un cookie de session
 * signe, valable SESSION_DAYS et prolonge a chaque visite. La cle de signature derive de
 * WEBUI_PASSWORD: changer le mot de passe deconnecte toutes les sessions.
 *
 * Sans en-tete de reverse proxy et depuis une adresse privee (curl sur la machine, sonde
 * Docker), la requete passe: NPM pose toujours X-Real-IP / X-Forwarded-For.
 */
const COOKIE = 'movix_session';
const SESSION_DAYS = 180;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_FAILURES = 8;
const LOCKOUT_MS = 15 * 60 * 1000;
const LOGIN_PAGE = path.join(__dirname, 'public', 'login.html');

const failures = new Map(); // ip -> { count, until }

const key = () => crypto.createHash('sha256').update(`movix-webui:${config.WEBUI_PASSWORD}`).digest();
const mac = (value) => crypto.createHmac('sha256', key()).update(value).digest('base64url');

function sameText(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/** `<emis>.<expire>.<hmac>` -> { issued, expires } si valide, sinon null. */
function readToken(token, now = Date.now()) {
  const [issued, expires, sig] = String(token || '').split('.');
  if (!issued || !expires || !sig || !sameText(sig, mac(`${issued}.${expires}`))) return null;
  return Number(expires) > now ? { issued: Number(issued), expires: Number(expires) } : null;
}

function makeToken(now = Date.now()) {
  const value = `${now}.${now + SESSION_DAYS * 86400000}`;
  return `${value}.${mac(value)}`;
}

function cookieOf(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=');
  }
  return null;
}

function setSession(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.append('Set-Cookie', `${COOKIE}=${makeToken()}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
}

const PRIVATE = /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$/;
function isLocal(req) {
  return !req.headers['x-forwarded-for'] && !req.headers['x-real-ip'] && PRIVATE.test(req.socket.remoteAddress || '');
}

function clientIp(req) {
  return String(req.headers['x-real-ip'] || req.socket.remoteAddress || '?');
}

/** Ancien acces scriptable: `curl -u :motdepasse`. Plus de fenetre du navigateur (pas de WWW-Authenticate). */
function basicOk(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  return sameText(decoded.slice(decoded.indexOf(':') + 1), config.WEBUI_PASSWORD);
}

function authenticated(req, res) {
  if (!config.WEBUI_PASSWORD || isLocal(req) || basicOk(req)) return true;
  const session = readToken(cookieOf(req));
  if (!session) return false;
  if (Date.now() - session.issued > RENEW_AFTER_MS) setSession(req, res);
  return true;
}

/** Garde des routes protegees: page de connexion pour une page, 401 JSON pour le reste. */
function requireAuth(req, res, next) {
  if (authenticated(req, res)) return next();
  const wantsPage = req.method === 'GET' && /text\/html/.test(req.headers.accept || '');
  if (wantsPage) return res.redirect(302, `/ui/login?next=${encodeURIComponent(req.originalUrl)}`);
  res.status(401).json({ error: 'connexion requise', login: '/ui/login' });
}

/** Chemin de retour apres connexion: seulement un chemin local (pas `//autre-site`). */
function safeNext(value) {
  const next = String(value || '');
  return /^\/(?![/\\])/.test(next) ? next : '/ui/';
}

function login(req, res) {
  const ip = clientIp(req);
  const entry = failures.get(ip);
  if (entry && entry.until > Date.now()) {
    return res.status(429).json({ error: `trop d'essais, reessaie dans ${Math.ceil((entry.until - Date.now()) / 60000)} min` });
  }
  if (!config.WEBUI_PASSWORD || !sameText(req.body?.password || '', config.WEBUI_PASSWORD)) {
    // Les echecs se cumulent tant qu'ils se suivent a moins de LOCKOUT_MS.
    const count = (entry && Date.now() - entry.at < LOCKOUT_MS ? entry.count : 0) + 1;
    if (failures.size > 1000) failures.clear();
    failures.set(ip, { count, at: Date.now(), until: count >= MAX_FAILURES ? Date.now() + LOCKOUT_MS : 0 });
    console.warn(`[webui] mot de passe refuse (${ip}, essai ${count})`);
    return res.status(401).json({ error: config.WEBUI_PASSWORD ? 'mot de passe incorrect' : 'WEBUI_PASSWORD non defini' });
  }
  failures.delete(ip);
  setSession(req, res);
  res.json({ ok: true, next: safeNext(req.body?.next) });
}

function logout(req, res) {
  res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  res.json({ ok: true });
}

module.exports = { requireAuth, login, logout, LOGIN_PAGE, readToken, makeToken, safeNext };
