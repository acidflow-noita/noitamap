import { boardColumns, statColumns, initialDirection, type BoardColumn, type BoardOrder, type BoardPage } from './scoreboard-query';
import { gameApiOrigin } from './api-origin';
import { bindAttribute, bindText, formatGuessrNumber, tr } from './i18n';
import { newFeatureBadge } from './release-features';
import { playerColor } from './player-color';
import { gameFetch } from './quota-state';
import { channelResultsForm } from './channel-results-form';
import Combobox, { setupComboboxToggle } from '../bootstrap-combobox';

export type BoardScope = 'global' | 'channel' | 'daily';
const scopes = { global: 'All channels', channel: 'Twitch channel', daily: 'Daily' } as const;

export async function showScoreBoard(
  main: HTMLElement, scope: BoardScope, channel: string,
  navigate: (scope: BoardScope, channel?: string) => void,
): Promise<(() => void) | undefined> {
  const section = document.createElement('section');
  section.className = 'guessr-leaderboard';
  const toolbar = document.createElement('div');
  toolbar.className = 'leaderboard-toolbar';
  const choices = document.createElement('div');
  choices.setAttribute('role', 'group');
  bindAttribute(choices, 'aria-label', 'Leaderboards');
  for (const [key, label] of Object.entries(scopes)) {
    const choice = bindText(document.createElement('button'), label);
    choice.type = 'button';
    choice.className = 'btn ' + (scope === key ? 'btn-solid primary' : 'btn-outline theme-secondary');
    choice.setAttribute('aria-pressed', String(scope === key));
    choice.onclick = () => { if (key !== scope) navigate(key as BoardScope); };
    choices.append(choice);
  }
  toolbar.append(choices);
  section.append(toolbar);
  main.append(section);
  if (scope === 'channel') {
    const { form, input } = channelResultsForm(channel, login => navigate('channel', login));
    section.append(form);
    if (!channel) { input.focus(); return; }
  }

  const daily = scope === 'daily';
  if (!main.isConnected) return;
  const note = bindText(document.createElement('p'), 'Ranked by average points per round. Unplayed rounds count as zero.');
  note.className = 'muted';
  const wrap = document.createElement('div'), table = document.createElement('table');
  wrap.className = 'table-wrap stream-score-frame';
  table.className = 'table stream-score-table';
  const header = table.createTHead().insertRow(), body = table.createTBody();
  let stats = new URL(location.href).searchParams.get('view') === 'stats';
  let columns: BoardColumn[] = [];
  let page = 0, latestRequest = 0;
  let order: BoardOrder = { column: 'rank', direction: 'asc' };
  const labels = { ...boardColumns, ...statColumns };
  // Narrow screens show one player per row with the same sort keys as the desktop header.
  const controls = document.createElement('div'); controls.className = 'leaderboard-sort';
  const field = document.createElement('div'); field.className = 'combobox position-relative';
  const toggle = document.createElement('button');
  toggle.type = 'button'; toggle.className = 'btn btn-outline theme-secondary';
  const menu = document.createElement('div'); menu.className = 'menu'; menu.id = 'leaderboard-sort-options';
  const selected = setupComboboxToggle(toggle, menu.id);
  const direction = document.createElement('button');
  direction.type = 'button'; direction.className = 'btn btn-outline theme-secondary';
  const arrow = document.createElement('i'); arrow.setAttribute('aria-hidden', 'true'); direction.append(arrow);
  field.append(toggle, menu); controls.append(field, direction);
  function sortBy(column: BoardColumn) {
    order = { column, direction: column === order.column
      ? order.direction === 'asc' ? 'desc' : 'asc'
      : initialDirection(column) };
    page = 0; body.replaceChildren(); void load();
  }
  direction.onclick = () => sortBy(order.column);
  toggle.addEventListener('change.bs.combobox', event => {
    const column = (event as Event & { value: BoardColumn }).value;
    if (column !== order.column && columns.includes(column)) sortBy(column);
  });
  const views = document.createElement('div');
  views.setAttribute('role', 'group'); bindAttribute(views, 'aria-label', 'Leaderboards');
  const selectors = ['Player scores', 'Game stats'].map((text, i) => {
    const choice = document.createElement('button');
    choice.append(bindText(document.createElement('span'), text));
    if (i === 1) choice.append(' ', newFeatureBadge('leaderboards'));
    choice.type = 'button'; views.append(choice);
    choice.onclick = () => {
      if (stats === Boolean(i)) return;
      stats = Boolean(i);
      const url = new URL(location.href);
      if (stats) url.searchParams.set('view', 'stats'); else url.searchParams.delete('view');
      history.replaceState(history.state, '', url);
      order = { column: 'rank', direction: 'asc' };
      refreshHeader();
      page = 0; body.replaceChildren(); void load();
    };
    return choice;
  });
  function refreshHeader() {
    bindText(note, stats && !daily
      ? 'Wins include tied first places in games where at least two players guessed. A perfect round earns 5,000 points.'
      : 'Ranked by average points per round. Unplayed rounds count as zero.');
    const group = stats ? statColumns : boardColumns;
    columns = (Object.keys(group) as BoardColumn[]).filter(key => !daily || key !== 'wins' && key !== 'beatStreamer');
    header.replaceChildren();
    menu.replaceChildren();
    selectors.forEach((el, index) => {
      const active = stats === Boolean(index);
      el.className = 'btn ' + (active ? 'btn-solid primary' : 'btn-outline theme-secondary');
      el.setAttribute('aria-pressed', String(active));
    });
    for (const key of columns) {
      const cell = document.createElement('th'); cell.scope = 'col';
      if (key !== 'name') cell.className = key === 'rank' ? 'numeric stream-rank-column' : 'numeric';
      const sort = bindText(document.createElement('button'), labels[key]);
      sort.type = 'button'; sort.className = 'stream-table-sort';
      sort.onclick = () => sortBy(key);
      cell.append(sort); header.append(cell);
      const option = bindText(document.createElement('button'), labels[key]);
      option.type = 'button'; option.className = 'menu-item'; option.tabIndex = -1;
      option.dataset.bsValue = key; menu.append(option);
    }
  }
  refreshHeader();
  wrap.append(table);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'btn btn-outline theme-secondary';
  toolbar.append(views);
  section.append(note, controls, wrap, status, more);
  const picker = new Combobox(toggle, { placement: 'bottom-start' });
  const load = async () => {
    const request = ++latestRequest;
    columns.forEach((column, i) => {
      menu.children[i].classList.toggle('selected', column === order.column);
      header.cells[i].setAttribute('aria-sort', column === order.column
        ? order.direction === 'asc' ? 'ascending' : 'descending' : 'none');
    });
    picker.update();
    bindText(selected, labels[order.column]);
    bindAttribute(toggle, 'aria-label', () => tr('Sort by {{column}}', { column: tr(labels[order.column]) }));
    arrow.className = order.direction === 'asc' ? 'bi bi-sort-up' : 'bi bi-sort-down';
    const action = order.direction === 'asc' ? 'Sort descending' : 'Sort ascending';
    bindAttribute(direction, 'aria-label', action); bindAttribute(direction, 'title', action);
    more.hidden = true;
    status.hidden = false;
    bindText(status, 'Loading results…');
    wrap.hidden = false;
    const params = new URLSearchParams({ page: String(page + 1), sort: order.column, dir: order.direction });
    if (stats) params.set('view', 'stats');
    if (channel) params.set('channel', channel);
    try {
      const origin = gameApiOrigin();
      if (daily) params.set('period', 'all');
      const path = daily ? (origin ? origin + '/api/leaderboard' : '/guessr-api/leaderboard')
        : (origin ? origin + '/api/streams/leaderboard' : '/guessr-api/stream/leaderboard');
      const response = await gameFetch(path + '?' + params, { credentials: 'omit', signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error('Could not load scores.');
      const data: BoardPage = await response.json();
      if (!section.isConnected || request !== latestRequest) return;
      for (const row of data.rows) {
        const rowElement = body.insertRow();
        for (const key of columns) {
          const value = row[key];
          const cell = rowElement.insertCell();
          if (key !== 'name') bindAttribute(cell, 'data-label', labels[key]);
          if (key === 'name') {
            cell.textContent = row.name;
            if (row.playerId) cell.style.color = playerColor({ id: row.playerId, color: row.color ?? undefined });
            continue;
          }
          cell.className = key === 'rank' ? 'numeric stream-rank-column' : 'numeric';
          if (typeof value !== 'number') { cell.textContent = '—'; continue; }
          if (key === 'wins') {
            if (!row.eligibleGames) { cell.textContent = '—'; continue; }
            bindText(cell, () => tr('{{wins}} of {{games}}', {wins:formatGuessrNumber(value), games:formatGuessrNumber(row.eligibleGames ?? 0)}));
          } else if (key === 'zeroRate' || key === 'beatStreamer') {
            cell.append(bindText(document.createElement('span'), () => formatGuessrNumber(value / 100, { style: 'percent', maximumFractionDigits: 1 })));
            if (key === 'beatStreamer' && row.comparisons) {
              const detail = bindText(document.createElement('small'), () => tr('{{games}} played, {{ties}} tied', {
                games:formatGuessrNumber(row.comparisons!), ties:formatGuessrNumber(row.streamerTies ?? 0),
              }));
              detail.className = 'leaderboard-detail muted';
              cell.append(detail);
            }
          } else bindText(cell, () => formatGuessrNumber(value, { maximumFractionDigits: 1 }));
        }
      }
      page++;
      wrap.hidden = !body.rows.length;
      status.hidden = !wrap.hidden;
      if (wrap.hidden) bindText(status, 'No completed games yet.');
      more.hidden = !data.more;
      bindText(more, 'Load more');
    } catch {
      if (!section.isConnected || request !== latestRequest) return;
      bindText(status, 'Could not load results. Please retry.');
      bindText(more, 'Try again');
      more.hidden = false;
    }
  };
  more.onclick = () => void load();
  await load();
  return () => picker.dispose();
}
