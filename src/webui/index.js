const path = require('path');
const express = require('express');
const config = require('../core/config');
const logBuffer = require('./logBuffer');
const api = require('./api');
const auth = require('./auth');

/**
 * WebUI, servie sous `/ui`: fichiers statiques (Preact + htm vendorises, aucune etape
 * de build) et API JSON sous `/ui/api`. Tout vit sous le meme prefixe pour qu'une seule
 * regle de reverse proxy suffise a la proteger.
 */
const PUBLIC_DIR = path.join(__dirname, 'public');

function mount(app) {
  // Routes d'administration hors /ui: diagnostic et ecritures vers les comptes (push, auth).
  // Gardees meme sans WebUI.
  for (const prefix of ['/debug', '/hub', '/simkl', '/nuvio', '/trakt']) app.use(prefix, auth.requireAuth);
  if (!config.WEBUI_ENABLED) return;
  logBuffer.setCapacity(config.WEBUI_LOG_LINES);

  const ui = express.Router();
  // Avant la garde: la page de connexion et ses deux routes.
  ui.get('/login', (_req, res) => res.sendFile(auth.LOGIN_PAGE));
  ui.post('/login', express.json({ limit: '2kb' }), auth.login);
  ui.post('/logout', auth.logout);
  ui.use(auth.requireAuth);
  ui.use('/api', api.router());
  ui.use(express.static(PUBLIC_DIR, { index: 'index.html', maxAge: 0 }));

  // `/ui` sans barre finale: les chemins relatifs de index.html seraient resolus depuis
  // la racine du site.
  app.get('/ui', (req, res, next) => (req.originalUrl === '/ui' ? res.redirect(301, '/ui/') : next()));
  app.use('/ui', ui);
  // Rien d'autre n'occupe la racine: y arriver par erreur mene au tableau de bord.
  app.get('/', (_req, res) => res.redirect('/ui/'));

  if (!config.WEBUI_PASSWORD && config.PUBLIC_URL) {
    console.warn(
      '[webui] WEBUI_PASSWORD vide alors que PUBLIC_URL est renseignee: /ui est accessible sans ' +
        'authentification, sauf protection au reverse proxy.',
    );
  }
}

module.exports = { mount };
