import { html, useState } from '../../vendor/preact-htm.js';
import { api, useResource, useLocalState, timeAgo, formatBytes, formatBitrate } from '../lib.js';
import { Card, Badge, Stat, Button, Skeleton, ErrorBox, Empty, Icon, Segmented, JsonView } from '../ui.js';

/**
 * Onglet Stats: ce que les sources rendent vraiment, a quelle vitesse et en quelle qualite.
 * Tout vient de /ui/api/stats (data/stats.jsonl agrege cote serveur). Graphiques en SVG
 * et en CSS: aucune bibliotheque, et ils suivent le theme via currentColor / variables.
 */

const pct = (r) => (r === null || r === undefined ? '—' : `${Math.round(r * 100)} %`);
const ms = (v) => (v === null || v === undefined ? '—' : v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)} s` : `${Math.round(v)} ms`);
const num = (v, digits = 1) => (v === null || v === undefined ? '—' : Number(v.toFixed(digits)).toLocaleString('fr-FR'));
// Une mediane sur un nombre pair de flux tombe entre deux paliers (940p): on affiche le plus proche.
const STANDARD_HEIGHTS = [2160, 1440, 1080, 720, 576, 480, 360, 240];
const height = (h) => {
  if (!h) return '—';
  const nearest = STANDARD_HEIGHTS.reduce((best, x) => (Math.abs(x - h) < Math.abs(best - h) ? x : best));
  return nearest === 2160 ? '4K' : `${nearest}p`;
};
function titleLink({ type, id }) {
  const [tmdbId, season, episode] = String(id).split(':');
  return `#/titre?type=${type}&id=tmdb:${tmdbId}${season ? `&s=${season}&e=${episode}` : ''}`;
}
const toneOf = (rate, good = 0.8, bad = 0.5) => (rate === null || rate === undefined ? 'neutral' : rate >= good ? 'ok' : rate >= bad ? 'warn' : 'error');

function Sparkline({ values, width = 84, heightPx = 22 }) {
  const max = Math.max(1, ...values);
  const step = width / Math.max(1, values.length - 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(heightPx - 2 - (v / max) * (heightPx - 4)).toFixed(1)}`).join(' ');
  return html`<svg class="spark" width=${width} height=${heightPx} viewBox=${`0 0 ${width} ${heightPx}`} aria-label=${`7 jours : ${values.join(', ')}`}>
    <polyline points=${`0,${heightPx} ${points} ${width},${heightPx}`} class="spark-area" />
    <polyline points=${points} class="spark-line" />
  </svg>`;
}

/** Histogramme vertical: une colonne par valeur, libelles sous l'axe. */
function Columns({ values, labels, format = (v) => v, every = 1 }) {
  const max = Math.max(1, ...values);
  return html`<div class="columns" style=${`--n:${values.length}`}>
    ${values.map((v, i) => html`<div class="column" title=${`${labels[i]} : ${format(v)}`}>
      <div class="column-bar" style=${`height:${(v / max) * 100}%`}></div>
      <span class="column-label">${i % every === 0 ? labels[i] : ''}</span>
    </div>`)}
  </div>`;
}

/** Barres horizontales libellees, avec la valeur et la part. */
function Bars({ items, format = (v) => v, tone = 'accent' }) {
  const total = items.reduce((n, i) => n + i.value, 0);
  const max = Math.max(1, ...items.map((i) => i.value));
  if (!total) return html`<p class="muted small">Pas encore de données.</p>`;
  return html`<div class="hbars">
    ${items.map((i) => html`<div class="hbar">
      <span class="hbar-label">${i.label}</span>
      <div class="hbar-track"><div class=${`hbar-fill hbar-${i.tone || tone}`} style=${`width:${(i.value / max) * 100}%`}></div></div>
      <span class="hbar-value">${format(i.value)} <span class="muted">${pct(i.value / total)}</span></span>
    </div>`)}
  </div>`;
}

function Rate({ value, good, bad }) {
  return html`<${Badge} tone=${toneOf(value, good, bad)}>${pct(value)}</${Badge}>`;
}

const SOURCE_COLUMNS = [
  { key: 'name', label: 'Source', title: 'Nom de la source' },
  { key: 'okRate', label: 'Réussite', title: 'Scans où la source a rendu au moins un lien' },
  { key: 'p50', label: 'Temps p50', title: 'Temps de réponse médian' },
  { key: 'p95', label: 'p95', title: '95 % des réponses arrivent sous ce délai' },
  { key: 'timeouts', label: 'Timeouts', title: 'Pas de réponse en 45 s' },
  { key: 'playableAvg', label: 'Bruts → lisibles', title: 'Liens bruts rendus, puis liens réellement lisibles après extraction et dédoublonnage (moyenne par scan)' },
  { key: 'heightMed', label: 'Définition', title: 'Définition médiane des flux lisibles' },
  { key: 'bitrateMed', label: 'Débit', title: 'Débit médian des flux mesurés' },
  { key: 'vfShare', label: 'VF', title: 'Part des flux en VF / multi' },
  { key: 'exclusive', label: 'Exclusif', title: 'Scans où elle était la SEULE à fournir un flux lisible' },
  { key: 'lastOk', label: 'Dernier lien', title: 'Dernier scan avec au moins un lien' },
  { key: 'trend', label: '7 jours', title: 'Liens lisibles par jour' },
];

function SourcesTable({ sources }) {
  const [sort, setSort] = useLocalState('stats-sort', { key: 'playableAvg', dir: -1 });
  if (!sources.length) {
    return html`<${Empty} icon="layers" title="Aucun scan enregistré">Ouvre une fiche dans Nuvio : chaque recherche de flux alimente ce tableau.</${Empty}>`;
  }
  const value = (s) => (sort.key === 'trend' ? s.trend.reduce((a, b) => a + b, 0) : s[sort.key]);
  const rows = [...sources].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x === y) return 0;
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * sort.dir;
  });
  const onSort = (key) => setSort((s) => ({ key, dir: s.key === key ? -s.dir : key === 'name' ? 1 : -1 }));
  return html`<div class="table-wrap">
    <table class="table table-compact stats-table">
      <thead><tr>
        ${SOURCE_COLUMNS.map((c) => html`<th title=${c.title} aria-sort=${sort.key === c.key ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}>
          <button class="th-sort" onClick=${() => onSort(c.key)}>${c.label}${sort.key === c.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}</button>
        </th>`)}
      </tr></thead>
      <tbody>
        ${rows.map((s) => html`<tr>
          <td class="nowrap"><strong>${s.name}</strong>
            ${s.lastError && html`<div class="muted tiny" title=${s.lastError}>${s.lastError.slice(0, 48)}</div>`}</td>
          <td><${Rate} value=${s.okRate} /></td>
          <td class="num">${ms(s.p50)}</td>
          <td class="num muted">${ms(s.p95)}</td>
          <td class="num">${s.timeouts ? html`<${Badge} tone="warn">${s.timeouts}</${Badge}>` : html`<span class="muted">0</span>`}</td>
          <td class="num nowrap">${num(s.rawAvg)} → <strong>${num(s.playableAvg)}</strong></td>
          <td class="num">${height(s.heightMed)}</td>
          <td class="num nowrap">${formatBitrate(s.bitrateMed)}</td>
          <td class="num">${pct(s.vfShare)}</td>
          <td class="num">${s.exclusive || html`<span class="muted">0</span>`}</td>
          <td class="nowrap muted small">${timeAgo(s.lastOk)}</td>
          <td><${Sparkline} values=${s.trend} /></td>
        </tr>`)}
      </tbody>
    </table>
  </div>`;
}

function Hosters({ hosters }) {
  const [all, setAll] = useState(false);
  if (!hosters.length) return html`<${Empty} icon="server" title="Aucune extraction">Les liens déjà résolus par Movix ne passent pas par ici.</${Empty}>`;
  const shown = all ? hosters : hosters.slice(0, 12);
  return html`<div class="table-wrap">
    <table class="table table-compact">
      <thead><tr>
        <th title="Extractions tentées par l'addon">Essais</th><th>Hébergeur</th><th>Réussite</th><th>Temps p50</th><th>Débit</th>
        <th title="Liens vers cet hébergeur que l'addon ne sait pas lire (pas d'extracteur, ou réservé à Movix)">Non lisibles ici</th><th>Échecs</th>
      </tr></thead>
      <tbody>
        ${shown.map((h) => html`<tr>
          <td class="num">${h.attempts}</td>
          <td><strong>${h.name}</strong></td>
          <td>${h.attempts ? html`<${Rate} value=${h.okRate} />` : html`<span class="muted">—</span>`}</td>
          <td class="num">${h.attempts ? ms(h.p50) : '—'}</td>
          <td class="num nowrap">${formatBitrate(h.bitrateMed)}</td>
          <td class="num">${h.unsupported || html`<span class="muted">0</span>`}</td>
          <td class="small muted">${Object.entries(h.reasons).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ×${n}`).join(' · ') || '—'}</td>
        </tr>`)}
      </tbody>
    </table>
  </div>
  ${hosters.length > 12 && html`<div class="table-more"><${Button} size="sm" variant="ghost" icon=${all ? 'chevronDown' : 'chevronRight'} onClick=${() => setAll(!all)}>
    ${all ? 'Réduire' : `Voir les ${hosters.length} hébergeurs`}
  </${Button}></div>`}`;
}

const TIER_ORDER = ['4K', '1440p', '1080p', '720p', 'SD', 'inconnue'];
const TIER_TONE = { '4K': 'accent', '1440p': 'accent', '1080p': 'ok', '720p': 'warn', SD: 'error', inconnue: 'neutral' };
const LANG_TONE = { VF: 'ok', VOSTFR: 'info', VO: 'accent', inconnue: 'neutral' };

function Quality({ quality }) {
  const tiers = TIER_ORDER.filter((t) => quality.tiers[t]).map((t) => ({ label: t, value: quality.tiers[t], tone: TIER_TONE[t] }));
  const langs = Object.entries(quality.langs).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value, tone: LANG_TONE[label] }));
  return html`<div class="quality-grid">
    <div>
      <div class="subhead">Définitions <span class="muted">(${quality.total} flux lisibles)</span></div>
      <${Bars} items=${tiers} />
    </div>
    <div>
      <div class="subhead">Langues</div>
      <${Bars} items=${langs} />
    </div>
    <div>
      <div class="subhead">Débits <span class="muted">médiane ${formatBitrate(quality.bitrateMed)}</span></div>
      ${quality.measured + quality.estimated
        ? html`<${Columns} values=${quality.bitrateBuckets.map((b) => b.count)} labels=${quality.bitrateBuckets.map((b) => b.label)} />
          <p class="muted tiny">${quality.measured} mesurés sur le flux · ${quality.estimated} estimés (taille ÷ durée)</p>`
        : html`<p class="muted small">Pas encore de débit mesuré.</p>`}
    </div>
    <div>
      <div class="subhead" title="Flux annoncés en 1080p ou plus mais servis sous 1,5 Mb/s : upscale ou compression extrême">1080p+ sous 1,5 Mb/s</div>
      ${quality.lowBitrate.length
        ? html`<${Bars} items=${quality.lowBitrate.map((l) => ({ label: l.source, value: l.count }))} tone="warn" />`
        : html`<p class="muted small"><${Icon} name="check" size=${14} /> Aucun 1080p suspect.</p>`}
    </div>
  </div>`;
}

function Usage({ usage, days }) {
  const hours = Array.from({ length: 24 }, (_, h) => `${h}h`);
  const dayLabels = usage.perDay.map((_, i) => {
    const d = new Date(Date.now() - (usage.perDay.length - 1 - i) * 864e5);
    return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'numeric' });
  });
  return html`<div class="quality-grid">
    <div>
      <div class="subhead">Requêtes par heure de la journée</div>
      <${Columns} values=${usage.perHour} labels=${hours} every=${3} />
    </div>
    ${days > 1 && html`<div>
      <div class="subhead">Requêtes par jour</div>
      <${Columns} values=${usage.perDay} labels=${dayLabels} every=${days > 10 ? 5 : 1} />
    </div>`}
    <div>
      <div class="subhead">Titres les plus demandés</div>
      ${usage.topTitles.length
        ? html`<ol class="top-list">${usage.topTitles.map((t) => html`<li>
            <a href=${titleLink(t)}>${t.title}</a>
            <span class="muted small">${t.type === 'series' ? 'série' : 'film'} · ${t.count}×</span>
          </li>`)}</ol>`
        : html`<p class="muted small">Aucune requête sur la période.</p>`}
    </div>
    <div>
      <div class="subhead">Proxy de flux <span class="muted">${formatBytes(usage.proxyBytes)} · ${usage.proxyRequests} requêtes</span></div>
      ${usage.proxyByHost.length
        ? html`<${Bars} items=${usage.proxyByHost.slice(0, 8).map((p) => ({ label: p.host, value: p.bytes }))} format=${formatBytes} />`
        : html`<p class="muted small">Rien de relayé sur la période (ou dernier relevé il y a moins de 10 min).</p>`}
    </div>
  </div>`;
}

export function StatsPage() {
  const [days, setDays] = useLocalState('stats-days', 1);
  const { data, error, loading, reload } = useResource(() => api('stats', { query: { days } }), [days], { interval: 60000 });

  const header = html`<div class="page-intro stats-intro">
    <div>
      <h1>Statistiques</h1>
      <p class="muted">Ce que les sources rendent vraiment, à quelle vitesse et en quelle qualité.</p>
    </div>
    <div class="stats-controls">
      <${Segmented} value=${days} onChange=${setDays} options=${[
        { value: 1, label: '24 h' },
        { value: 7, label: '7 jours' },
        { value: 30, label: '30 jours' },
      ]} />
      <${Button} icon="refresh" loading=${loading} onClick=${reload} title="Actualiser"></${Button}>
    </div>
  </div>`;

  if (!data && error) return html`<div class="page">${header}<${ErrorBox} error=${error} onRetry=${reload} /></div>`;
  if (!data) return html`<div class="page">${header}<${Card}><${Skeleton} lines=${6} /></${Card}></div>`;

  const { health, alerts } = data;
  return html`<div class="page">
    ${header}
    ${error && html`<${ErrorBox} error=${error} onRetry=${reload} />`}

    ${alerts.length
      ? html`<div class="checks">${alerts.map((a) => html`<div class=${`check check-${a.tone}`}>
          <${Icon} name="alert" size=${16} />
          <div class="check-text"><strong>${a.title}</strong><span>${a.detail}${a.lastOk ? ` · dernier lien ${timeAgo(a.lastOk)}` : ''}</span></div>
        </div>`)}</div>`
      : health.scans > 0 && html`<div class="check check-ok"><${Icon} name="check" size=${16} /><div class="check-text"><strong>Rien d'anormal</strong><span>Aucune source muette, aucun hébergeur en difficulté.</span></div></div>`}

    <div class="stats">
      <${Stat} icon="activity" label="Requêtes" value=${health.requests} hint=${`${health.scans} scans complets`} />
      <${Stat} icon="clock" label="Temps de réponse" value=${ms(health.p50)} hint=${`p95 ${ms(health.p95)} · sans cache ${ms(health.coldP50)}`} />
      <${Stat} icon="check" label="Avec un flux" value=${pct(health.okRate)} hint="requêtes avec au moins un lien"
        tone=${health.okRate !== null && health.okRate < 0.8 ? 'warn' : undefined} />
      <${Stat} icon="zap" label="Cache" value=${pct(health.hitRate)} hint="réponses servies sans re-scanner" />
    </div>

    <${Card} title="Sources" icon="layers" pad=${false}>
      <${SourcesTable} sources=${data.sources} />
    </${Card}>

    <div class="grid">
      <${Card} title="Hébergeurs" icon="server" class="span-full" pad=${false}>
        <${Hosters} hosters=${data.hosters} />
      </${Card}>
      <${Card} title="Qualité livrée" icon="film" class="span-full">
        <${Quality} quality=${data.quality} />
      </${Card}>
      <${Card} title="Usage" icon="gauge" class="span-full">
        <${Usage} usage=${data.usage} days=${days} />
      </${Card}>
      <div class="span-full">
        <p class="muted tiny">Historique : ${formatBytes(data.fileBytes)} sur disque (data/stats.jsonl, 30 jours conservés). Les tests depuis le Testeur ne sont pas comptés.</p>
        <${JsonView} data=${data} label="Données brutes (JSON)" />
      </div>
    </div>
  </div>`;
}
