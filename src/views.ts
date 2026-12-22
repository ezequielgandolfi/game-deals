import type { Ranking } from './config.ts';
import { TRACKED, type DealRow, type RecordedLow, type SyncRun } from './db.ts';
import type { Converter } from './rates.ts';
import type { Credit, StorePrice } from './sources/types.ts';
import { STEPS, type SyncProgress } from './status.ts';

export interface PageModel {
  page: 'deals' | 'waitlist';
  rows: DealRow[];
  total: number;
  hasMore: boolean;
  goodOnly: boolean;
  showHidden: boolean;
  allGames: boolean;
  goodDeals: boolean;
  goodDealDiscount: number;
  tracking: boolean;
  search: string;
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

function price(convert: Converter, amount: number, currency: string, className: string) {
  const shown = convert(amount, currency);
  const text = amount === 0 ? 'Free' : `${shown.converted ? '≈ ' : ''}${money(shown.amount, shown.currency)}`;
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

function dealFlag(r: DealRow) {
  const atLow = r.history_low != null && r.history_low_currency === r.currency && r.price <= r.history_low;
  return r.flag ? FLAGS[r.flag as keyof typeof FLAGS] : atLow ? FLAGS.H : null;
}

function meta(r: DealRow) {
  const year = r.release_date?.slice(0, 4);
  const flag = dealFlag(r);
  return `
        ${year ? `<span>${esc(year)}</span>` : ''}
        ${kindTag(r)}
        ${r.early_access ? '<span class="tag">Early access</span>' : ''}
        ${flag ? `<span class="tag ${flag[1]}">${flag[0]}</span>` : ''}`;
}

function stats(r: DealRow, m: { ranking: Ranking; peakLabel: string }) {
  // Peak players are only loaded for games with a new deal.
  const pending = r.stats_updated_at == null && r.listed_at != null;
  return `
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
}

// Newer Steam games keep their images under addresses only the Steam check knows; older ones share a fixed one.
const landscape = (r: DealRow) =>
  r.header ??
  (r.appid ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${r.appid}/header.jpg` : null);

// Phones get the landscape image, falling back to the thumbnail when it doesn't load.
function cover(r: DealRow) {
  const wide = landscape(r);
  return `<picture class="cover${wide ? '' : ' cover-fit'}">
      ${wide ? `<source media="(max-width: 760px)" srcset="${esc(wide)}">` : ''}
      <img src="${esc(r.image ?? '')}" alt="" loading="lazy"
        onerror="const s=this.previousElementSibling;s?s.remove():this.parentNode.classList.add('missing')">
    </picture>`;
}

function row(r: DealRow, m: PageModel): string {
  const low =
    r.history_low != null && r.history_low_currency
      ? `<span class="low">lowest ${price(m.convert, r.history_low, r.history_low_currency, 'low-price')}${
          r.history_low_at ? ` · ${esc(monthYear(r.history_low_at))}` : ''
        }</span>`
      : '';

  return `
  <li class="deal${r.hidden_at ? ' is-hidden' : ''}" data-id="${esc(r.id)}">
    ${cover(r)}
    <div class="info">
      <a class="title" href="${esc(gameUrl(r))}" target="_blank" rel="noopener" data-details>${esc(r.title)}</a>
      <div class="meta">${meta(r)}</div>
      <div class="stats">${stats(r, m)}</div>
    </div>
    <div class="price">
      <a href="${esc(r.url)}" target="_blank" rel="noopener" title="Open the deal at ${esc(r.shop_name)}">
        ${r.cut > 0 ? `<span class="cut">-${r.cut}%</span>` : ''}
        ${price(m.convert, r.price, r.currency, 'now')}
      </a>
      ${r.cut > 0 ? price(m.convert, r.regular, r.currency, 'was') : ''}
      <span class="shop">${esc(r.shop_name)}${r.voucher ? ` · code <code>${esc(r.voucher)}</code>` : ''}</span>
      ${low}
      <span class="when">${[r.listed_at && `found ${ago(r.listed_at)}`, r.expiry && until(r.expiry)].filter(Boolean).join(' · ')}</span>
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

export interface DetailsModel {
  row: DealRow;
  lows: Record<30 | 90 | 365, RecordedLow | null>;
  trackedSince: string;
  stores: StorePrice[] | null;
  convert: Converter;
  ranking: Ranking;
  peakLabel: string;
}

const day = (isoDate: string) =>
  new Date(isoDate).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

const external = (url: string, text: string, className = '') =>
  `<a href="${esc(url)}" target="_blank" rel="noopener"${className ? ` class="${className}"` : ''}>${text}</a>`;

export function renderDetails(m: DetailsModel): string {
  const r = m.row;
  const history: [string, string, string][] = [
    ['Now', price(m.convert, r.price, r.currency, 'now'), `${esc(r.shop_name)}${r.cut > 0 ? ` · -${r.cut}%` : ''}`],
  ];
  if (r.history_low != null && r.history_low_currency) {
    history.push([
      'All-time low',
      price(m.convert, r.history_low, r.history_low_currency, 'low-price'),
      r.history_low_at ? esc(day(r.history_low_at)) : '',
    ]);
  }
  // A longer window only says something new once the recorded history goes past the shorter one.
  const trackedDays = (Date.now() - new Date(m.trackedSince).getTime()) / 86_400_000;
  for (const [days, label, after] of [
    [30, '30 days', 0],
    [90, '90 days', 30],
    [365, '1 year', 90],
  ] as const) {
    const low = trackedDays > after ? m.lows[days] : null;
    if (low) history.push([`Low, ${label}`, price(m.convert, low.price, low.currency, ''), `${esc(low.shop_name)} · ${esc(day(low.found_at))}`]);
  }
  const recorded = { shopName: r.shop_name, price: r.price, regular: r.regular, currency: r.currency, cut: r.cut, url: r.url };
  // A tracked game's own price is the region's real one; the source's are converted, so they only add to it.
  const tracked = r.id.startsWith(TRACKED);
  const others = (m.stores ?? []).filter((p) => !tracked || p.shopName !== r.shop_name);
  const stores = tracked || !others.length ? [recorded, ...others] : others;
  const cheapest = stores[0]!;

  return `
  <img class="details-cover" src="${esc(landscape(r) ?? r.image ?? '')}" alt="" onerror="this.onerror=null;this.src=${esc(JSON.stringify(r.image ?? ''))}">
  <div class="details-body">
    <h2>${esc(r.title)}</h2>
    <div class="meta">${meta(r)}</div>
    <div class="stats">${stats(r, m)}</div>
    <div class="details-links">
      ${r.appid ? external(`https://store.steampowered.com/app/${r.appid}/`, 'Steam page', 'button') : ''}
      ${external(cheapest.url, `${cheapest.shopName === 'GG.deals' ? 'See the offer on' : 'Cheapest at'} ${esc(cheapest.shopName)}`, 'button primary')}
    </div>
    <h3>Price history</h3>
    <table class="details-table">
      ${history.map(([label, amount, note]) => `<tr><th>${label}</th><td>${amount}</td><td class="muted">${note}</td></tr>`).join('')}
    </table>
    <p class="note">The recent lows are the lowest prices this service recorded, since ${esc(day(m.trackedSince))}.</p>
    <h3>Stores</h3>
    <table class="details-table">
      ${stores
        .map(
          (p) => `<tr>
            <th>${esc(p.shopName)}</th>
            <td>${price(m.convert, p.price, p.currency, 'now')}</td>
            <td class="muted">${p.cut > 0 ? `-${p.cut}% · ` : ''}${price(m.convert, p.regular, p.currency, 'was')}</td>
            <td>${external(p.url, 'Open')}</td>
          </tr>`,
        )
        .join('')}
    </table>
    ${m.stores ? '' : '<p class="note">Live store prices are unavailable right now; this is the latest deal recorded.</p>'}
  </div>`;
}

const STEP_LABELS: Record<(typeof STEPS)[number], [string, string]> = {
  deals: ['Fetching deals', 'pages'],
  steam: ['Checking games on Steam', 'games'],
  scan: ['Scanning Steam prices', 'pages'],
  prices: ['Checking prices on GG.deals', 'games'],
  search: ['Finding games on Steam by title', 'games'],
  stats: ['Loading stats', 'games'],
};

export function renderSyncProgress(p: SyncProgress, lastSync: SyncRun | null): string {
  const steps = STEPS.filter((key) => p.tracking || (key !== 'scan' && key !== 'prices')).map((key) => {
    const step = p.steps[key];
    const [label, unit] = STEP_LABELS[key];
    const share = step.state === 'done' ? 1 : step.total ? Math.min(step.done / step.total, 1) : 0;
    const status =
      step.state === 'pending'
        ? 'Waiting'
        : step.state === 'done'
          ? `Done${step.total != null ? ` · ${step.total} ${unit}` : ''}`
          : step.total != null
            ? `${step.done} of ${step.total} ${unit}`
            : `${step.done} ${unit}`;
    return `<li class="step step-${step.state}">
      <div class="step-head"><span>${label}</span><span class="muted">${status}</span></div>
      <div class="bar"><span style="width:${(share * 100).toFixed(1)}%"></span></div>
    </li>`;
  }).join('');
  const heading = p.running
    ? `${p.rescanDays ? `Rescanning the last ${p.rescanDays} days` : 'Syncing'} · started ${ago(p.startedAt!)}`
    : 'Not syncing right now';
  return `
  <div class="details-body">
    <h2>Sync progress</h2>
    <p class="muted">${heading}</p>
    ${p.startedAt ? `<ul class="steps">${steps}</ul>` : '<p class="note">No sync has run since the service started.</p>'}
    ${p.running ? '' : `<p class="muted">${syncLine(lastSync)}${p.nextAt ? ` · next sync ${esc(inTime(p.nextAt))}` : ''}</p>`}
  </div>`;
}

function inTime(isoDate: string, now = Date.now()) {
  const minutes = Math.round((new Date(isoDate).getTime() - now) / 60_000);
  return minutes <= 0 ? 'soon' : minutes < 120 ? `in ${minutes}m` : `in ${Math.round(minutes / 60)}h`;
}

export function renderLogs(lines: { at: string; level: string; text: string }[]): string {
  const time = (at: string) => new Date(at).toLocaleString('en-CA', { hour12: false });
  return `
  <div class="details-body">
    <h2>Logs</h2>
    <p class="muted">The latest ${lines.length} lines since the service started. Full history: <code>journalctl -u game-deals</code></p>
    <pre class="logs">${
      lines.length
        ? lines.map((l) => `<span class="log-${l.level}"><span class="muted">${esc(time(l.at))}</span> ${esc(l.text)}</span>`).join('\n')
        : 'Nothing logged yet.'
    }</pre>
  </div>`;
}

export const renderRows = (m: PageModel) => m.rows.map((r) => row(r, m)).join('');

function link(
  m: PageModel,
  change: Partial<{ good: boolean; hidden: boolean; all: boolean; discount: boolean }>,
  rows = false,
) {
  const good = change.good ?? m.goodOnly;
  const hidden = change.hidden ?? m.showHidden;
  const params = new URLSearchParams();
  if (!good) params.set('good', '0');
  if (change.discount ?? m.goodDeals) params.set('discount', '1');
  if (hidden) params.set('hidden', '1');
  if (change.all ?? m.allGames) params.set('all', '1');
  if (m.search) params.set('q', m.search);
  if (rows) params.set('rows', '1');
  const query = params.toString();
  return `${m.page === 'waitlist' ? '/waitlist' : '/'}${query ? `?${query}` : ''}`;
}

function syncLine(run: SyncRun | null): string {
  if (!run) return 'Not synced yet';
  if (!run.finished_at) return `Syncing since ${ago(run.started_at)}…`;
  if (run.error) return `Last sync failed ${ago(run.finished_at)}: ${esc(run.error)}`;
  return `Synced ${ago(run.finished_at)} from ${run.source === 'itad' ? 'IsThereAnyDeal' : 'CheapShark'} · ${run.deals} deals`;
}

function emptyText(m: PageModel) {
  const kind = `${m.goodOnly ? 'good ranked ' : ''}${m.allGames ? 'games' : 'deals'}`;
  const discount = m.goodDeals ? ` at ${m.goodDealDiscount}%+ off` : '';
  const what = m.page === 'waitlist' ? 'Nothing on the waitlist matches' : `No ${kind}${discount} match`;
  return `${what}${m.search ? ` “${esc(m.search)}”` : ''}.`;
}

export function renderPage(m: PageModel): string {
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
  <div class="header-right">
    <span class="sync">${syncLine(m.lastSync)}</span>
    <details class="menu">
      <summary aria-label="Menu" title="Menu">⚙</summary>
      <div class="menu-items">
        <button type="button" data-open="/status/sync" data-refresh="2000">Sync progress</button>
        <button type="button" data-open="/status/logs" data-refresh="5000">Logs</button>
      </div>
    </details>
  </div>
</header>
<dialog id="modal">
  <button type="button" class="close" aria-label="Close">×</button>
  <div class="modal-content"></div>
</dialog>
<main>
  <div class="toolbar">
    <form class="search" role="search" action="${m.page === 'waitlist' ? '/waitlist' : '/'}">
      <input type="search" name="q" value="${esc(m.search)}" maxlength="100" placeholder="Search by title"
        aria-label="Search games by title" autocomplete="off">
      ${m.page === 'deals' && !m.goodOnly ? '<input type="hidden" name="good" value="0">' : ''}
      ${m.goodDeals ? '<input type="hidden" name="discount" value="1">' : ''}
      ${m.allGames ? '<input type="hidden" name="all" value="1">' : ''}
      ${m.page === 'deals' && m.showHidden ? '<input type="hidden" name="hidden" value="1">' : ''}
    </form>
    ${m.page === 'deals' ? `<div class="toggles"><a class="toggle${m.goodOnly ? ' on' : ''}" href="${link(m, { good: !m.goodOnly })}" title="${esc(rule)}">
      Good ranked only</a>
    <a class="toggle${m.goodDeals ? ' on' : ''}" href="${link(m, { discount: !m.goodDeals })}"
      title="At least ${esc(m.goodDealDiscount)}% off the regular price">Good deals</a>
    ${
      m.tracking
        ? `<a class="toggle${m.allGames ? ' on' : ''}" href="${link(m, { all: !m.allGames })}"
      title="Also the tracked games without a new deal, to find them and add them to the waitlist">Include not on sale</a>`
        : ''
    }
    <a class="toggle${m.showHidden ? ' on' : ''}" href="${link(m, { hidden: !m.showHidden })}">Show hidden</a></div>` : ''}
    <span class="count" aria-live="polite">${m.total} ${m.total === 1 ? 'game' : 'games'}</span>
  </div>
  <div class="results">${
    m.rows.length
      ? `<ul class="deals">${renderRows(m)}</ul>
         ${m.hasMore ? `<div class="more" data-more="${esc(link(m, {}, true))}">Loading more…</div>` : ''}`
      : `<p class="empty">${emptyText(m)}</p>`
  }</div>
</main>
<footer>Data from ${[...m.credits, { name: 'Steam', url: 'https://store.steampowered.com' }]
  .map((c) => `<a href="${esc(c.url)}">${esc(c.name)}</a>`)
  .join(', ')}. Converted prices (≈) use ECB rates from <a href="https://frankfurter.dev">Frankfurter</a>.</footer>
<script>${SCRIPT}</script>
</body>
</html>`;
}

// Posts the hide/waitlist forms in place, so the list keeps its scroll position. Titles, the sync progress and the
// logs open in a modal that loads its content from the server; the progress and logs reload while it's open.
const SCRIPT = `
const modal = document.getElementById('modal');
const content = modal.querySelector('.modal-content');
let refresh = null;
async function load(url) {
  try {
    const res = await fetch(url);
    if (!modal.open || modal.dataset.url !== url) return;
    const logs = content.querySelector('.logs');
    const follow = !logs || logs.scrollHeight - logs.scrollTop - logs.clientHeight < 40;
    const top = logs ? logs.scrollTop : 0;
    content.innerHTML = res.ok ? await res.text() : '<p class="note">Couldn\\'t load this (' + res.status + ').</p>';
    const next = content.querySelector('.logs');
    if (next) next.scrollTop = follow ? next.scrollHeight : top;
  } catch {
    if (modal.open) content.innerHTML = '<p class="note">Couldn\\'t reach the service.</p>';
  }
}
function openModal(url, every) {
  clearInterval(refresh);
  modal.dataset.url = url;
  modal.classList.toggle('wide', !!every);
  content.innerHTML = '<p class="note">Loading…</p>';
  if (!modal.open) modal.showModal();
  load(url);
  if (every) refresh = setInterval(() => load(url), every);
}
// The next rows start after the ones shown, so rows removed by hiding or unwaitlisting don't leave a gap.
let more, list;
let loadingMore = false;
function watchList() {
  more = document.querySelector('.more');
  list = document.querySelector('.deals');
  loadingMore = false;
  if (nearEnd()) loadMore();
}
async function loadMore() {
  if (loadingMore || !more?.isConnected) return;
  loadingMore = true;
  const current = more;
  try {
    const res = await fetch(more.dataset.more + '&offset=' + list.children.length);
    if (!res.ok) throw new Error(String(res.status));
    const html = await res.text();
    // A search replaced the list meanwhile.
    if (current !== more) return;
    more.textContent = 'Loading more…';
    const template = document.createElement('template');
    template.innerHTML = html;
    const shown = new Set([...list.children].map((li) => li.dataset.id));
    for (const li of [...template.content.children]) if (!shown.has(li.dataset.id)) list.append(li);
    if (res.headers.get('X-Has-More') !== '1') return more.remove();
    loadingMore = false;
    if (nearEnd()) loadMore();
  } catch {
    if (current !== more) return;
    more.textContent = 'Couldn\\'t load more, retrying…';
    setTimeout(() => {
      if (current !== more) return;
      loadingMore = false;
      loadMore();
    }, 5000);
  }
}
const nearEnd = () => more?.isConnected && more.getBoundingClientRect().top < innerHeight + 800;
addEventListener('scroll', () => nearEnd() && loadMore(), { passive: true });
addEventListener('resize', () => nearEnd() && loadMore());
watchList();

const search = document.querySelector('.search');
let searchTimer = null;
let searchRequest = null;
async function runSearch() {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  const request = (searchRequest = new AbortController());
  const params = new URLSearchParams(new FormData(search));
  if (!params.get('q').trim()) params.delete('q');
  const url = location.pathname + (params.size ? '?' + params : '');
  try {
    const res = await fetch(url, { signal: request.signal });
    if (!res.ok) throw new Error(String(res.status));
    const page = new DOMParser().parseFromString(await res.text(), 'text/html');
    if (request.signal.aborted) return;
    for (const part of ['.toggles', '.count', '.results']) {
      document.querySelector(part)?.replaceChildren(...page.querySelector(part).childNodes);
    }
    history.replaceState(null, '', url);
    watchList();
  } catch {
    if (!request.signal.aborted) document.querySelector('.count').textContent = 'Search failed, try again';
  }
}
search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 200);
});
modal.addEventListener('close', () => {
  if (modal.open) return;
  clearInterval(refresh);
  delete modal.dataset.url;
});
modal.addEventListener('click', (event) => {
  if (event.target === modal || event.target.closest('.close')) modal.close();
});
document.addEventListener('click', (event) => {
  const title = event.target.closest('a[data-details]');
  if (title && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) {
    event.preventDefault();
    openModal('/games/' + title.closest('.deal').dataset.id);
    return;
  }
  const item = event.target.closest('[data-open]');
  if (item) {
    item.closest('details').open = false;
    openModal(item.dataset.open, Number(item.dataset.refresh) || 0);
    return;
  }
  const menu = document.querySelector('.menu[open]');
  if (menu && !menu.contains(event.target)) menu.open = false;
});

const showHidden = document.body.dataset.showHidden === '1';
const onWaitlist = document.body.dataset.page === 'waitlist';
document.addEventListener('submit', async (event) => {
  const form = event.target;
  event.preventDefault();
  if (form === search) return runSearch();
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
header nav, .header-right { display: flex; gap: 18px; align-items: center; }
header nav a { text-decoration: none; color: var(--muted); }
header nav a.active { color: var(--text); }
.sync { color: var(--muted); font-size: 12px; }
main { max-width: 1100px; margin: 0 auto; padding: 16px 24px 48px; }
.toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
.search { flex: 0 1 260px; }
.search input { width: 100%; padding: 5px 12px; border: 1px solid var(--line); border-radius: 999px;
  background: var(--panel); color: var(--text); font: inherit; }
.search input::placeholder { color: var(--muted); }
.search input:focus-visible { outline: none; border-color: var(--accent); }
.toggles { display: flex; flex-wrap: wrap; gap: 8px; }
.toggle { text-decoration: none; padding: 5px 12px; border: 1px solid var(--line); border-radius: 999px;
  color: var(--muted); }
.toggle.on { color: var(--bg); background: var(--accent); border-color: var(--accent); }
.count { margin-left: auto; color: var(--muted); }
.deals { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.deal { display: grid; grid-template-columns: 184px 1fr 210px 104px; gap: 16px; align-items: center;
  padding: 10px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
.deal.is-hidden { opacity: .45; }
.cover { width: 184px; height: 69px; border-radius: 4px; overflow: hidden; background: var(--line); }
.cover img { display: block; width: 100%; height: 100%; object-fit: cover; }
.cover.missing { visibility: hidden; }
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
.menu { position: relative; }
.menu summary { list-style: none; cursor: pointer; font-size: 18px; line-height: 1; padding: 4px 6px; border-radius: 6px;
  color: var(--muted); }
.menu summary::-webkit-details-marker { display: none; }
.menu summary:hover, .menu[open] summary { color: var(--text); background: var(--panel); }
.menu-items { position: absolute; right: 0; top: calc(100% + 6px); min-width: 160px; display: grid; padding: 4px;
  background: var(--panel); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 8px 24px rgba(0, 0, 0, .4); }
.menu-items button { text-align: left; padding: 7px 10px; border: 0; border-radius: 5px; background: transparent;
  color: var(--text); font: inherit; cursor: pointer; }
.menu-items button:hover { background: var(--line); }
dialog { width: min(640px, calc(100vw - 32px)); max-height: calc(100vh - 48px); padding: 0; overflow: auto;
  background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 10px; }
dialog.wide { width: min(900px, calc(100vw - 32px)); }
dialog::backdrop { background: rgba(0, 0, 0, .6); }
dialog .close { position: sticky; top: 8px; float: right; margin: 8px 8px 0 0; z-index: 1; width: 30px; height: 30px;
  border: 0; border-radius: 50%; background: rgba(0, 0, 0, .55); color: var(--text); font-size: 18px; cursor: pointer; }
.details-cover { display: block; width: 100%; aspect-ratio: 460 / 215; object-fit: cover; background: var(--line); }
.details-body { padding: 16px 20px 20px; }
.details-body h2 { margin: 0 0 4px; font-size: 20px; }
.details-body h3 { margin: 18px 0 6px; font-size: 13px; color: var(--muted); text-transform: uppercase;
  letter-spacing: .04em; }
.details-links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.button { padding: 6px 12px; border: 1px solid var(--line); border-radius: 6px; text-decoration: none; }
.button:hover { border-color: var(--accent); }
.button.primary { background: var(--accent); border-color: var(--accent); color: var(--bg); font-weight: 600; }
.details-table { width: 100%; border-collapse: collapse; }
.details-table th { text-align: left; font-weight: 500; }
.details-table th, .details-table td { padding: 6px 8px 6px 0; border-bottom: 1px solid var(--line); }
.details-table td:last-child { text-align: right; }
.details-table .now { font-size: 14px; }
.muted { color: var(--muted); }
.note { color: var(--muted); font-size: 12px; margin: 8px 0 0; }
.modal-content > .note { padding: 24px 20px; }
.steps { list-style: none; margin: 16px 0; padding: 0; display: grid; gap: 14px; }
.step-head { display: flex; justify-content: space-between; margin-bottom: 6px; }
.step-pending .step-head > span:first-child { color: var(--muted); }
.bar { height: 8px; border-radius: 999px; background: var(--bg); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--accent); transition: width .4s; }
.step-done .bar span { background: var(--good); }
.logs { margin: 12px 0 0; padding: 12px; max-height: 60vh; overflow: auto; background: var(--bg); border-radius: 6px;
  font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
.log-warn { color: var(--warn); }
.log-error { color: var(--bad); }
footer { max-width: 1100px; margin: 0 auto; padding: 0 24px 32px; color: var(--muted); font-size: 12px; }
.empty { color: var(--muted); padding: 32px 0; text-align: center; }
.more { padding: 24px 0; text-align: center; color: var(--muted); }
@media (max-width: 760px) {
  .search { flex-basis: 100%; }
  .search input { font-size: 16px; }
  .deal { grid-template-columns: 1fr auto; }
  .cover { grid-column: 1 / -1; width: auto; height: auto; aspect-ratio: 460 / 215; max-height: 240px;
    margin: -10px -10px 0; border-radius: 7px 7px 0 0; }
  .cover-fit img { object-fit: contain; }
  .cover.missing { display: none; }
  .actions { grid-column: 1 / -1; grid-template-columns: 1fr 1fr; }
}
`;
