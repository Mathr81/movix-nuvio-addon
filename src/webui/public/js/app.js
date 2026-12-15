import { html, render, useEffect } from '../vendor/preact-htm.js';
import { useHashRoute, useLocalState } from './lib.js';
import { Icon, Toasts } from './ui.js';
import { OverviewPage } from './pages/overview.js';
import { TitlePage } from './pages/title.js';
import { SyncPage } from './pages/sync.js';
import { LogsPage } from './pages/logs.js';
import { ChannelsPage } from './pages/channels.js';
import { ConfigPage } from './pages/config.js';
import { StatsPage } from './pages/stats.js';

const ROUTES = [
  { path: '/', label: 'Santé', icon: 'activity', page: OverviewPage },
  { path: '/stats', label: 'Stats', icon: 'gauge', page: StatsPage },
  { path: '/titre', label: 'Testeur', icon: 'search', page: TitlePage },
  { path: '/synchro', label: 'Synchro', icon: 'sync', page: SyncPage },
  { path: '/chaines', label: 'Chaînes', icon: 'tv', page: ChannelsPage },
  { path: '/logs', label: 'Logs', icon: 'terminal', page: LogsPage },
  { path: '/config', label: 'Config', icon: 'key', page: ConfigPage },
];

function ThemeToggle() {
  const [theme, setTheme] = useLocalState('theme', 'system');
  useEffect(() => {
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);
  const next = { system: 'dark', dark: 'light', light: 'system' }[theme];
  const icon = theme === 'light' ? 'sun' : theme === 'dark' ? 'moon' : 'cpu';
  const label = { system: 'Thème : système', dark: 'Thème : sombre', light: 'Thème : clair' }[theme];
  return html`<button class="nav-item theme-toggle" onClick=${() => setTheme(next)} title=${label}>
    <${Icon} name=${icon} /><span>${label}</span>
  </button>`;
}

// Sans WEBUI_PASSWORD (ou en local), il n'y a pas de session: le bouton ramene a la page de connexion.
async function logout() {
  await fetch('logout', { method: 'POST' }).catch(() => {});
  location.replace('login');
}

function App() {
  const route = useHashRoute();
  const current = ROUTES.find((r) => r.path === route.path) || ROUTES[0];
  const Page = current.page;

  useEffect(() => {
    document.title = `${current.label} · Movix addon`;
    window.scrollTo(0, 0);
  }, [current.path]);

  return html`<div class="shell">
    <aside class="sidebar">
      <a class="brand" href="#/">
        <span class="brand-mark"><${Icon} name="play" size=${16} /></span>
        <span class="brand-text"><strong>Movix</strong><span>addon</span></span>
      </a>
      <nav class="nav">
        ${ROUTES.map(
          (r) => html`<a class=${`nav-item${r === current ? ' active' : ''}`} href=${`#${r.path}`}>
            <${Icon} name=${r.icon} /><span>${r.label}</span>
          </a>`,
        )}
      </nav>
      <div class="sidebar-foot">
        <${ThemeToggle} />
        <button class="nav-item theme-toggle" onClick=${logout} title="Se déconnecter"><${Icon} name="logOut" /><span>Déconnexion</span></button>
      </div>
    </aside>
    <main class="main">
      <${Page} key=${current.path} params=${route.params} />
    </main>
    <${Toasts} />
  </div>`;
}

render(html`<${App} />`, document.getElementById('app'));
