// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18next from '../src/i18n';
import { PILLAR_PLACES, pillarLocationForFlag } from '../src/data/pillars';

vi.mock('../src/dynamic-map', () => ({ getCurrentDynamicSeed: () => 1, getCurrentIsDaily: () => true }));
vi.mock('../src/worldgen/art', () => ({ loadWorldArt: vi.fn() }));
vi.mock('../src/telescope/telescope-adapter', () => ({}));
vi.mock('../src/telescope/terrain-elevator', () => ({}));
vi.mock('../src/data-archive', () => ({ getDataZip: vi.fn() }));
// Marker cards do not load or hash world/terrain archives. Their real
// pack contents are exercised by the archive and scene suites.
vi.mock('virtual:noitamap-telescope-asset-identity', () => ({ provenance: 'card-fixture', wrapsCaveTexture: false }));
vi.mock('virtual:noitamap-asset-pages', () => ({ templeShelfPng: '', assetManifests: {}, openingAssets: {} }));
vi.mock('../src/telescope/prepared-scene-pixels', () => ({ prepareScenePixelInputs: vi.fn() }));
vi.mock('../src/telescope/instant-terrain-backend', () => ({ prepareInstantTerrain: vi.fn() }));
vi.mock('../src/telescope/biome-background-layer', () => ({}));
vi.mock('../src/telescope/poi-card-placement', () => ({ mountPOICardPlacement: () => () => {} }));

let cards: typeof import('../src/telescope/telescope-osd-bridge');
beforeEach(async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  await i18next.init({ lng: 'en', resources: { en: { translation: {} } } });
  vi.stubGlobal('OpenSeadragon', {
    Point: class {
      constructor(
        readonly x: number,
        readonly y: number,
      ) {}
    },
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  // Transform the viewer once during setup. Each case still measures real card interactions.
  cards ??= await import('../src/telescope/telescope-osd-bridge');
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each(['arrive', 'dismiss'])(
  'closes the source card before an unindexed pillar flight and returns the report once on %s',
  async (end) => {
    const { openTooltipForPOI, closePOICard } = cards;
    const tower = PILLAR_PLACES.find((place) => place.label === 'The Tower')!;
    const pillar = pillarLocationForFlag(tower.flag)!;
    let arrive!: (completed: boolean) => void;
    const flight = new Promise<boolean>((resolve) => {
      arrive = resolve;
    });
    let cardAtDeparture: Element | null | undefined;
    const viewer = {
      canvas: document.createElement('div'),
      cancelNavigation: vi.fn(),
      panToTarget: vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(() => {
          cardAtDeparture = document.querySelector('.marker-tooltip');
          return flight;
        }),
    };
    vi.stubGlobal('__osdViewer', viewer);
    const onClose = vi.fn();
    const place = { id: 'tower', type: 'pillar_place', name: tower.label, x: tower.x, y: tower.y };
    try {
      openTooltipForPOI(place.id, viewer, {
        fallbackPoi: place,
        owner: 'report',
        reportReturn: { label: 'Back to report', onClose },
      });
      const button = await vi.waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('.poi-card-pillar-button');
        expect(el).not.toBeNull();
        return el!;
      });
      button.click();
      expect(cardAtDeparture).toBeNull();
      expect(viewer.panToTarget).toHaveBeenLastCalledWith(pillar.x, pillar.y, expect.any(Object));
      expect(onClose).not.toHaveBeenCalled();
      if (end === 'dismiss') {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
        expect(viewer.cancelNavigation).toHaveBeenCalledOnce();
        expect(onClose).toHaveBeenCalledOnce();
      }
      arrive(true);
      await flight;
      expect(document.querySelector('.marker-tooltip')).toBeNull();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      closePOICard();
    }
  },
);
