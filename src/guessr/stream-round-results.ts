import { mapControls } from './map-controls';
import { MapBoard } from './map-board';
import { streamRoundData, type StreamRoundView } from './stream-round-data';
import type { ImageGameConfig } from './image-game';
import type { StreamGame } from './stream-types';
import { bindText, formatGuessrNumber, guessrGameTerm, guessrLocale, onGuessrLanguageChanged, tr } from './i18n';
import { playerColor, STREAMER_COLOR } from './player-color';
import { RESULT_PIN_PADDING_Y } from './map-framing';
import { within } from './rules';
import type { ReplayLoader } from './clue-replay';
import { createScoreReplay } from './clue-replay-view';
import { guessrFeatures, newFeatureBadge, replayLegend } from './release-features';
import { focusScoreRow, scoreSummary } from './score-summary';

function reviewHeader(label: string | (() => string), controls: HTMLElement) {
  const header = document.createElement('header'); header.className = 'panel-bar review-header';
  const title = document.createElement('h2'); title.className = 'panel-title';
  bindText(title, label); header.append(title, controls);
  return header;
}

export function streamRoundResults(main: HTMLElement, game: StreamGame, index: number, actions: HTMLElement, readReplay?: ReplayLoader): () => void {
  return sharedRoundResults(main, game.session.config, streamRoundData(game, index), actions, { readReplay, viewerId: game.session.host.id });
}
export function sharedRoundResults(main: HTMLElement, config: ImageGameConfig, data: StreamRoundView, actions: HTMLElement,
  options: { inline?: boolean; clue?: HTMLElement; readReplay?: ReplayLoader; viewerId?: string } = {}): () => void {
  const grid = document.createElement('div'); grid.className = 'stream-review-grid';
  if (options.inline) grid.classList.add('inline-round-review');
  else {
    grid.classList.add('stream-round-results-layout');
    const ys = [data.answer.y];
    for (const { guess } of data.players) if (guess && within(guess, config.bounds)) ys.push(guess.y);
    const spread = Math.max(...ys) - Math.min(...ys);
    grid.style.setProperty('--review-world-aspect', String(config.bounds.width / Math.max(1, spread)));
    grid.style.setProperty('--review-pin-space', `${2 * RESULT_PIN_PADDING_Y}px`);
  }
  const mapPanel = document.createElement('section'); mapPanel.className = 'game-panel rounded-9';
  const map = document.createElement('div'); map.className = 'map-board';
  if (options.inline) {
    const media = document.createElement('div');
    media.className = 'round-review-media';
    map.classList.add('border','rounded-9','overflow-hidden');
    if (options.clue) {
      options.clue.classList.add('border','rounded-9','overflow-hidden');
      media.append(options.clue);
    }
    media.append(map);
    mapPanel.append(media);
  } else {
    const body = document.createElement('div'); body.className = 'review-map-body';
    body.append(map); mapPanel.append(body);
  }
  const scores = document.createElement('section'); scores.className = 'game-panel round-review-score-panel rounded-9';
  const heading = reviewHeader(() => tr('Round {{round}} results', { round: formatGuessrNumber(data.round) }), actions);
  const wrap = document.createElement('div'); wrap.className = 'table-wrap stream-score-frame stream-round-score-scroll rounded-9';
  const table = document.createElement('table'); table.className = 'table stream-score-table stream-round-score-table';
  const head = document.createElement('thead'), header = document.createElement('tr'), body = document.createElement('tbody');
  head.append(header); table.append(head, body); wrap.append(table);
  if (options.inline) {
    const scoreBody = document.createElement('div'); scoreBody.className = 'round-review-table-body';
    scoreBody.append(wrap); scores.append(heading,scoreBody);
  } else scores.append(heading,wrap);
  grid.append(mapPanel, scores); main.append(grid);
  if (data.players.some(player => player.guess && within(player.guess, config.bounds))) {
    const hint = document.createElement('p'); hint.className = 'guessr-marker-hint';
    hint.append(newFeatureBadge('markers'), ' ', bindText(document.createElement('span'), guessrFeatures.markers.note));
    map.after(hint);
  }
  const board = new MapBoard(map, config.bounds, config.overview, () => {}, config.map); board.setLocked(true);
  mapPanel.prepend(reviewHeader(() => guessrGameTerm(data.label), mapControls(board, { readOnly: true })));
  const rows = new Map<string, HTMLTableRowElement>();
  let selected: string | undefined;
  const select = (id: string) => {
    if (selected) rows.get(selected)?.classList.remove('selected');
    selected = id; rows.get(id)?.classList.add('selected'); board.highlightPlayer(id);
  };
  const readReplay = data.clueReplays ? options.readReplay : undefined;
  const replays = readReplay ? createScoreReplay(readReplay, grid, config) : undefined;
  if (replays) heading.insertBefore(replayLegend(), actions);
  const players = data.players;
  const streamerId = data.mode === 'pvp' ? '' : data.host.id;
  const roundOrder = [...players].sort((a, b) => b.score - a.score || b.total - a.total);
  const ranks = new Map<string, number>();
  const replayRound = { number: data.round, answer: data.answer, location: data.label };
  roundOrder.forEach((p, i) => ranks.set(p.id, i && p.score === roundOrder[i - 1].score
    ? ranks.get(roundOrder[i - 1].id)! : i + 1));
  const summary = scoreSummary(roundOrder.map(p => ({ ...p, rank: ranks.get(p.id)!,
    roundScore: (p.recorded ?? !!p.guess) ? p.score : null })), streamerId, options.viewerId, id => focusScoreRow(rows.get(id)),
    replays ? player => replays.scoreButton(player, replayRound, true) : undefined);
  const narrow = window.matchMedia?.('(max-width: 48rem)');
  const placeSummary = () => {
    if (summary) { if (narrow?.matches) grid.prepend(summary); else wrap.before(summary); }
  };
  placeSummary();
  if (summary) narrow?.addEventListener?.('change', placeSummary);
  board.setPlayers(players.map(p => ({ id: p.id, name: p.name, color: p.id === streamerId ? STREAMER_COLOR : playerColor(p), guess: p.guess })), data.answer, select);
  let sort: 'rank' | 'name' | 'round' | 'total' = 'round', direction = -1;
  const columns = [['rank', 'Rank'], ['name', 'Player'], ['round', 'Round score'], ['total', 'Total']] as const;
  const headers: HTMLTableCellElement[] = [];
  for (const [key, label] of columns) {
    const th = document.createElement('th'), button = document.createElement('button');
    th.scope = 'col'; if (key !== 'name') th.className = 'numeric';
    if (key === 'round' && replays) th.classList.add('score-replay-heading');
    button.type = 'button'; button.className = 'stream-table-sort'; bindText(button, label);
    button.onclick = () => { direction = sort === key ? -direction : key === 'rank' || key === 'name' ? 1 : -1; sort = key; render(); };
    th.append(button); header.append(th); headers.push(th);
  }
  function render() {
    columns.forEach(([key], i) => headers[i].setAttribute('aria-sort', key === sort ? direction === 1 ? 'ascending' : 'descending' : 'none'));
    const ordered = [...players].sort((a, b) => direction * (sort === 'name' ? a.name.localeCompare(b.name, guessrLocale())
      : sort === 'rank' ? ranks.get(a.id)! - ranks.get(b.id)! : sort === 'round' ? a.score - b.score : a.total - b.total));
    rows.clear(); const fragment = document.createDocumentFragment();
    for (const player of ordered) {
      const row = document.createElement('tr'); row.tabIndex = data.clueReplays && options.readReplay ? -1 : 0; row.dataset.player = player.id;
      if (player.id === streamerId) row.classList.add('stream-host-row');
      if (player.id === options.viewerId) row.classList.add('stream-viewer-row');
      if (player.id === selected) row.classList.add('selected');
      const focus = () => { select(player.id); board.focusPlayer(player.id); };
      row.onmouseenter = row.onclick = focus; row.addEventListener('focusin', focus);
      const clear = () => { if (selected === player.id) select(''); };
      row.onmouseleave = clear;
      row.addEventListener('focusout', e => { if (!(e.relatedTarget instanceof Node) || !row.contains(e.relatedTarget)) clear(); });
      for (const [column, text] of [formatGuessrNumber(ranks.get(player.id)!), player.name,
        (player.recorded ?? !!player.guess) ? formatGuessrNumber(player.score) : '—', formatGuessrNumber(player.total)].entries()) {
        const cell = document.createElement('td'); cell.textContent = text;
        if (column !== 1) cell.className = 'numeric';
        if (column === 2 && player.score === 5000) cell.classList.add('score-perfect');
        else if (column === 1) cell.style.color = playerColor(player, streamerId);
        if (column === 2 && !(player.recorded ?? !!player.guess)) cell.setAttribute('aria-label', tr(data.mode === 'pvp' ? 'No recorded guesses' : 'No guess recorded by the streamer'));
        if (column === 2 && replays) {
          const group = document.createElement('div'); group.className = 'score-with-replay';
          const score = document.createElement('span'); score.textContent = text;
          cell.classList.remove('score-perfect'); score.classList.toggle('score-perfect', player.score === 5000);
          group.append(score, replays.scoreButton(player, replayRound));
          cell.replaceChildren(group);
        }
        row.append(cell);
      }
      rows.set(player.id, row); fragment.append(row);
    }
    body.replaceChildren(fragment); replays?.discardHidden();
  }
  render(); const unsubscribe = onGuessrLanguageChanged(render);
  return () => { narrow?.removeEventListener?.('change', placeSummary); replays?.destroy(); unsubscribe(); board.destroy(); };
}
