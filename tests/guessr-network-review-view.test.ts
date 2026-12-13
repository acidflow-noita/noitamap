// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { initializeGuessrTranslations } from '../src/guessr/i18n';
import { publicResultReview, type StreamResult } from '../src/guessr/stream-types';
import { expandStreamResult } from '../src/guessr/stream-codec';
import { streamResultHtml, streamResultsView } from '../src/guessr/stream-results';
import { streamResultNames } from '../src/guessr/stream-display-name';

vi.mock('../src/guessr/map-board', () => ({ MapBoard: class {} }));

it('removes even a lone historical suggestion without changing the source', () => {
  const input = { score: 4900, reviewSuggested: true };
  expect(publicResultReview(input)).toEqual({score:4900});
  expect(input.reviewSuggested).toBe(true);
  expect(publicResultReview({reviewFlags:[],hasReviewReasons:false})).toEqual({});
});

it('shows the same results and exports to the host and viewers when an old cache has a flag', async () => {
  await initializeGuessrTranslations();
  const host = { id:'100', name:'Example',login:'example' };
  const result: StreamResult = {
    id:'11111111-1111-4111-8111-111111111111', schema:1, version:'test', createdAt:1, finishedAt:2,
    host, rounds:[{id:'r', name:'Mines', answer:{x:12,y:18}, difficultyTier:'normal'}],
    players:[{...host, rank:1, score:5000, rounds:[{score:5000, areaScore:1000, positionScore:4000}]}],
  };
  const old = { ...result, reviewSuggested:true, reviewFlags:[{round:1,highScorers:['100'],explorers:['201']}] };
  expect(expandStreamResult(old)).toEqual(result);
  expect(streamResultNames(old)).toEqual(result);
  expect(streamResultHtml(old)).toEqual(streamResultHtml(result));
  for (const viewer of [host.id, '201', undefined]) {
    const view = streamResultsView(old, viewer);
    try {
      expect(view.querySelector('.host-review-notice')).toBeNull();
      expect(view.textContent).not.toMatch(/review suggested|reasoning|moderation|cheater/i);
      expect(view.querySelector('.stream-standings')).not.toBeNull();
    } finally { view.destroy(); }
  }
});
