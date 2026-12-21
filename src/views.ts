import type { Ranking } from './config.ts';
import type { DealRow, SyncRun } from './db.ts';
import type { Converter } from './rates.ts';
import type { Credit } from './sources/types.ts';

export interface PageModel {
  page: 'deals' | 'waitlist';
  rows: DealRow[];
  total: number;
  pageNumber: number;
  pageSize: number;
  goodOnly: boolean;
  showHidden: boolean;
  ranking: Ranking;
  lastSync: SyncRun | null;
  convert: Converter;
  peakLabel: string;
  credits: Credit[];
}

const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const money = (amount: number, currency: string) =>
  new Intl.NumberFormat('en-CA', { style: 'currency', currency }).format(amount);

const count = (n: number) => new Intl.NumberFormat('en', { notation: 'compact' }).format(n);

function ago(isoDate: string, now = Date.now()): string {
  const minutes = Math.round((now - new Date(isoDate).getTime()) / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 0)}m ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

function until(isoDate: string, now = Date.now()): string {
  const minutes = Math.round((new Date(isoDate).getTime() - now) / 60_000);
  if (minutes <= 0) return 'ended';
  if (minutes < 48 * 60) return `ends in ${Math.max(Math.round(minutes / 60), 1)}h`;
  return `ends in ${Math.round(minutes / 1440)}d`;
}

const monthYear = (isoDate: string) =>
  new Date(isoDate).toLocaleDateString('en-CA', { month: 'short', year: 'numeric', timeZone: 'UTC' });

const FLAGS: Record<'N' | 'H' | 'S', [string, string]> = {
  N: ['New historical low', 'flag-new'],
  H: ['Historical low', 'flag-low'],
  S: ['Store low', 'flag-store'],
};

function scoreClass(value: number | null, min: number) {
  if (value == null) return 'muted';
  return value >= min ? 'good' : 'bad';
}

function price(m: PageModel, amount: number, currency: string, className: string) {
  const shown = m.convert(amount, currency);
  const text = `${shown.converted ? '≈ ' : ''}${money(shown.amount, shown.currency)}`;
  const title = shown.converted ? ` title="${esc(money(amount, currency))} converted to ${esc(shown.currency)}"` : '';
  return `<span class="${className}"${title}>${text}</span>`;
}

function gameUrl(r: DealRow) {
  if (r.appid) return `https://store.steampowered.com/app/${r.appid}/`;
  if (r.slug) return `https://isthereanydeal.com/game/${encodeURIComponent(r.slug)}/info/`;
  return r.url;
}

function kindTag(r: DealRow) {
  if (!r.kind || r.kind === 'game') return '';
  const label = r.kind === 'dlc' ? 'DLC' : r.kind[0]!.toUpperCase() + r.kind.slice(1);
  if (!r.base_appid) return `<span class="tag tag-kind">${esc(label)}</span>`;
  const base = `<a href="https://store.steampowered.com/app/${r.base_appid}/" target="_blank" rel="noopener">${esc(
    r.base_title ?? 'base game',
  )}</a>`;
  return `<span class="tag tag-kind">${esc(label)} of ${base}</span>`;
}

function row(r: DealRow, m: PageModel): string {
  const atLow = r.history_low != null && r.history_low_currency === r.currency && r.price <= r.history_low;
  const flag = r.flag ? FLAGS[r.flag as keyof typeof FLAGS] : atLow ? FLAGS.H : null;
  const year = r.release_date?.slice(0, 4);
  const pending = r.stats_updated_at == null;
  const stats = `
      <span class="stat ${scoreClass(r.steam_score, m.ranking.minSteamScore)}" title="Steam score">
        Steam ${r.steam_score ?? '–'}%</span>
      <span class="stat ${scoreClass(r.steam_reviews, m.ranking.minSteamReviews)}" title="Steam reviews">
        ${r.steam_reviews != null ? count(r.steam_reviews) : '–'} reviews</span>
      <span class="stat ${scoreClass(r.metacritic, m.ranking.minMetacritic)}" title="Metascore">
        MC ${r.metacritic ?? '–'}</span>
      <span class="stat ${pending ? 'muted' : scoreClass(r.peak_players, m.ranking.minPeakPlayers)}"
        title="${esc(m.peakLabel)}">
        ${pending ? 'loading' : r.peak_players != null ? count(r.peak_players) : '–'} peak${
          r.peak_players != null && r.peak_at ? ` · ${esc(monthYear(r.peak_at))}` : ''
        }</span>`;
  const low =
    r.history_low != null && r.history_low_currency
      ? `<span class="low">lowest ${price(m, r.history_low, r.history_low_currency, 'low-price')}${
          r.history_low_at ? ` · ${esc(monthYear(r.history_low_at))}` : ''
        }</span>`
      : '';

  return `
  <li class="deal${r.hidden_at ? ' is-hidden' : ''}" data-id="${esc(r.id)}">
    <img class="cover" src="${esc(r.image ?? '')}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
    <div class="info">
      <a class="title" href="${esc(gameUrl(r))}" target="_blank" rel="noopener">${esc(r.title)}</a>
      <div class="meta">
        ${year ? `<span>${esc(year)}</span>` : ''}
        ${kindTag(r)}
        ${r.early_access ? '<span class="tag">Early access</span>' : ''}
        ${flag ? `<span class="tag ${flag[1]}">${flag[0]}</span>` : ''}
      </div>
      <div class="stats">${stats}</div>
    </div>
    <div class="price">
      <a href="${esc(r.url)}" target="_blank" rel="noopener" title="Open the deal at ${esc(r.shop_name)}">
        <span class="cut">-${r.cut}%</span>
        ${price(m, r.price, r.currency, 'now')}
      </a>
      ${price(m, r.regular, r.currency, 'was')}
      <span class="shop">${esc(r.shop_name)}${r.voucher ? ` · code <code>${esc(r.voucher)}</code>` : ''}</span>
      ${low}
      <span class="when">found ${ago(r.found_at)}${r.expiry ? ` · ${until(r.expiry)}` : ''}</span>
    </div>
    <div class="actions">
      <form method="post" action="/games/${esc(r.id)}/${r.waitlisted_at ? 'unwaitlist' : 'waitlist'}">
        <button class="${r.waitlisted_at ? 'on' : ''}">${r.waitlisted_at ? '★ Waiting' : '☆ Wait'}</button>
      </form>
      <form method="post" action="/games/${esc(r.id)}/${r.hidden_at ? 'unhide' : 'hide'}">
        <button>${r.hidden_at ? 'Unhide' : 'Hide'}</button>
      </form>
    </div>
  </li>`;
}

function link(m: PageModel, change: Partial<{ good: boolean; hidden: boolean; page: number }>) {
  const good = change.good ?? m.goodOnly;
  const hidden = change.hidden ?? m.showHidden;
  const page = change.page ?? 1;
  const params = new URLSearchParams();
  if (!good) params.set('good', '0');
  if (hidden) params.set('hidden', '1');
  if (page > 1) params.set('page', String(page));
  const query = params.toString();
  return `${m.page === 'waitlist' ? '/waitlist' : '/'}${query ? `?${query}` : ''}`;
}

function syncLine(run: SyncRun | null): string {
  if (!run) return 'Not synced yet';
  if (!run.finished_at) return `Syncing since ${ago(run.started_at)}…`;
  if (run.error) return `Last sync failed ${ago(run.finished_at)}: ${esc(run.error)}`;
  return `Synced ${ago(run.finished_at)} from ${run.source === 'itad' ? 'IsThereAnyDeal' : 'CheapShark'} · ${run.deals} deals`;
}

export function renderPage(m: PageModel): string {
  const pages = Math.max(Math.ceil(m.total / m.pageSize), 1);
  const r = m.ranking;
  const rule = `${r.minSteamReviews}+ Steam reviews, ${r.minSteamScore}%+ Steam score, Metascore ${r.minMetacritic}+${
    r.requireMetacritic ? '' : ' when it has one'
  }${r.minPeakPlayers ? `, ${r.minPeakPlayers}+ peak players` : ''}, no DLC`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${m.page === 'waitlist' ? 'Waitlist' : 'Deals'} · Game Deals</title>
<style>${CSS}</style>
</head>
<body data-show-hidden="${m.showHidden ? '1' : '0'}" data-page="${m.page}">
<header>
  <nav>
    <strong>Game Deals</strong>
    <a href="/" class="${m.page === 'deals' ? 'active' : ''}">New deals</a>
    <a href="/waitlist" class="${m.page === 'waitlist' ? 'active' : ''}">Waitlist</a>
  </nav>
  <span class="sync">${syncLine(m.lastSync)}</span>
</header>
<main>
  <div class="toolbar">
    ${m.page === 'deals' ? `<a class="toggle${m.goodOnly ? ' on' : ''}" href="${link(m, { good: !m.goodOnly })}" title="${esc(rule)}">
      Good ranked only</a>
    <a class="toggle${m.showHidden ? ' on' : ''}" href="${link(m, { hidden: !m.showHidden })}">Show hidden</a>` : ''}
    <span class="count">${m.total} ${m.total === 1 ? 'game' : 'games'}</span>
  </div>
  ${
    m.rows.length
      ? `<ul class="deals">${m.rows.map((x) => row(x, m)).join('')}</ul>`
      : `<p class="empty">${m.page === 'waitlist' ? 'Nothing on the waitlist matches.' : 'No deals match.'}</p>`
  }
  ${
    pages > 1
      ? `<nav class="pager">
          ${m.pageNumber > 1 ? `<a href="${link(m, { page: m.pageNumber - 1 })}">← Newer</a>` : '<span></span>'}
          <span>Page ${m.pageNumber} of ${pages}</span>
          ${m.pageNumber < pages ? `<a href="${link(m, { page: m.pageNumber + 1 })}">Older →</a>` : '<span></span>'}
        </nav>`
      : ''
  }
</main>
<footer>Data from ${[...m.credits, { name: 'Steam', url: 'https://store.steampowered.com' }]
  .map((c) => `<a href="${esc(c.url)}">${esc(c.name)}</a>`)
  .join(', ')}. Converted prices (≈) use ECB rates from <a href="https://frankfurter.dev">Frankfurter</a>.</footer>
<script>${SCRIPT}</script>
</body>
</html>`;
}

// Posts the hide/waitlist forms in place, so the list keeps its scroll position.
const SCRIPT = `
const showHidden = document.body.dataset.showHidden === '1';
const onWaitlist = document.body.dataset.page === 'waitlist';
document.addEventListener('submit', async (event) => {
  const form = event.target;
  event.preventDefault();
  const res = await fetch(form.action, { method: 'POST', headers: { Accept: 'application/json' } });
  if (!res.ok) return form.submit();
  const action = form.action.split('/').pop();
  const item = form.closest('.deal');
  const button = form.querySelector('button');
  const id = item.dataset.id;
  const swap = { hide: 'unhide', unhide: 'hide', waitlist: 'unwaitlist', unwaitlist: 'waitlist' }[action];
  if ((action === 'hide' && !showHidden) || (action === 'unwaitlist' && onWaitlist)) {
    item.remove();
    return;
  }
  form.action = '/games/' + id + '/' + swap;
  if (action === 'hide' || action === 'unhide') {
    item.classList.toggle('is-hidden', action === 'hide');
    button.textContent = action === 'hide' ? 'Unhide' : 'Hide';
  } else {
    button.classList.toggle('on', action === 'waitlist');
    button.textContent = action === 'waitlist' ? '★ Waiting' : '☆ Wait';
  }
});
`;

const CSS = `
:root {
  --bg: #111418; --panel: #1a1f26; --line: #2a313b; --text: #e6e9ee; --muted: #8a94a3;
  --accent: #5fb3ff; --good: #5fd08a; --bad: #e0736b; --warn: #e7c35a;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, -apple-system, sans-serif; }
a { color: inherit; }
header { position: sticky; top: 0; z-index: 1; display: flex; justify-content: space-between; align-items: center;
  gap: 16px; padding: 12px 24px; background: rgba(17, 20, 24, .92); backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--line); }
header nav { display: flex; gap: 18px; align-items: center; }
header nav a { text-decoration: none; color: var(--muted); }
header nav a.active { color: var(--text); }
.sync { color: var(--muted); font-size: 12px; }
main { max-width: 1100px; margin: 0 auto; padding: 16px 24px 48px; }
.toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
.toggle { text-decoration: none; padding: 5px 12px; border: 1px solid var(--line); border-radius: 999px;
  color: var(--muted); }
.toggle.on { color: var(--bg); background: var(--accent); border-color: var(--accent); }
.count { margin-left: auto; color: var(--muted); }
.deals { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.deal { display: grid; grid-template-columns: 184px 1fr 210px 104px; gap: 16px; align-items: center;
  padding: 10px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
.deal.is-hidden { opacity: .45; }
.cover { width: 184px; height: 69px; object-fit: cover; border-radius: 4px; background: var(--line); }
.title { font-size: 15px; font-weight: 600; text-decoration: none; }
.title:hover { color: var(--accent); }
.meta, .stats { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; color: var(--muted); font-size: 12px; }
.tag { padding: 0 6px; border-radius: 4px; border: 1px solid var(--line); }
.tag-kind { color: var(--warn); border-color: var(--warn); }
.tag-kind a { color: inherit; }
.flag-new { color: var(--good); border-color: var(--good); }
.flag-low { color: var(--accent); border-color: var(--accent); }
.flag-store { color: var(--warn); border-color: var(--warn); }
.stat { padding: 1px 6px; border-radius: 4px; background: var(--bg); }
.stat.good { color: var(--good); }
.stat.bad { color: var(--bad); }
.stat.muted { color: var(--muted); }
.price { display: grid; justify-items: end; text-align: right; font-size: 12px; color: var(--muted); }
.low { color: var(--muted); }
.low-price { color: var(--accent); }
.price a { text-decoration: none; display: flex; gap: 8px; align-items: baseline; }
.cut { color: var(--good); font-weight: 600; }
.now { color: var(--text); font-size: 17px; font-weight: 600; }
.was { text-decoration: line-through; }
code { color: var(--warn); }
.actions { display: grid; gap: 6px; }
.actions button { width: 100%; padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px;
  background: transparent; color: var(--text); cursor: pointer; font: inherit; }
.actions button:hover { border-color: var(--accent); }
.actions button.on { color: var(--warn); border-color: var(--warn); }
footer { max-width: 1100px; margin: 0 auto; padding: 0 24px 32px; color: var(--muted); font-size: 12px; }
.empty { color: var(--muted); padding: 32px 0; text-align: center; }
.pager { display: flex; justify-content: space-between; margin-top: 16px; color: var(--muted); }
@media (max-width: 760px) {
  .deal { grid-template-columns: 1fr auto; }
  .cover { display: none; }
  .actions { grid-column: 1 / -1; grid-template-columns: 1fr 1fr; }
}
`;
