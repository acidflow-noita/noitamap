import { boardColumns, statColumns, initialDirection, type BoardColumn, type BoardOrder, type BoardPage } from './scoreboard-query';
import { gameApiOrigin, type GameApi } from './api';
import { bindAttribute, bindText, formatGuessrNumber, tr } from './i18n';
import { newFeatureBadge } from './release-features';
import { playerColor } from './player-color';
import { gameFetch } from './quota-state';

export type BoardScope = 'global' | 'channel' | 'daily';
const scopes = { global: 'All channels', channel: 'Twitch channel', daily: 'Daily' } as const;

export async function showScoreBoard(
  main: HTMLElement, scope: BoardScope, channel: string,
  navigate: (scope: BoardScope, channel?: string) => void,
  dailyAccess: (element: HTMLElement) => Promise<GameApi | null>,
): Promise<void> {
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
    const form = document.createElement('form'), input = document.createElement('input');
    form.className = 'leaderboard-channel';
    input.type = 'search';
    input.required = true;
    input.maxLength = 25;
    input.pattern = '[a-zA-Z0-9_]{1,25}';
    input.className = 'form-control';
    input.value = channel;
    bindAttribute(input, 'placeholder', 'Twitch channel');
    bindAttribute(input, 'aria-label', 'Twitch channel');
    const submit = bindText(document.createElement('button'), 'View results');
    submit.className = 'btn btn-outline theme-secondary';
    submit.type = 'submit';
    form.onsubmit = event => { event.preventDefault(); navigate('channel', input.value.toLowerCase()); };
    form.append(input, submit);
    section.append(form);
    if (!channel) { input.focus(); return; }
  }

  const daily = scope === 'daily' ? await dailyAccess(section) : null;
  if (scope === 'daily' && !daily || !main.isConnected) return;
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
      sort.onclick = () => {
        const direction = key === order.column ? (order.direction === 'asc' ? 'desc' : 'asc') : initialDirection(key);
        order = { column: key, direction }; page = 0;
        body.replaceChildren(); void load();
      };
      cell.append(sort); header.append(cell);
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
  section.append(note, wrap, status, more);
  const load = async () => {
    const request = ++latestRequest;
    columns.forEach((column, i) => {
      header.cells[i].setAttribute('aria-sort', column === order.column
        ? order.direction === 'asc' ? 'ascending' : 'descending' : 'none');
    });
    more.hidden = true;
    status.hidden = false;
    bindText(status, 'Loading results…');
    wrap.hidden = false;
    const params = new URLSearchParams({ page: String(page + 1), sort: order.column, dir: order.direction });
    if (stats) params.set('view', 'stats');
    if (channel) params.set('channel', channel);
    try {
      let data: BoardPage;
      if (daily) {
        params.set('period', 'all');
        data = await daily.request<BoardPage>('/api/leaderboard?' + params);
      } else {
        const origin = gameApiOrigin();
        const path = origin ? origin + '/api/streams/leaderboard' : '/guessr-api/stream/leaderboard';
        const response = await gameFetch(path + '?' + params, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error('Could not load scores.');
        data = await response.json();
      }
      if (!section.isConnected || request !== latestRequest) return;
      for (const row of data.rows) {
        const rowElement = body.insertRow();
        for (const key of columns) {
          const value = row[key];
          const cell = rowElement.insertCell();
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
              const detail = bindText(document.createElement('small'), () => tr('{{games}} played · {{ties}} tied', {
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
}
