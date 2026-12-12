import { isDynamicMap } from '../../src/data_sources/tile_data';
import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';

/** Bind the application's actual progress listeners to controlled request/map inputs. */
export function bindLoadingProgress(ui: typeof import('../../src/dynamic_ui')) {
  const source = readFileSync('src/main.ts', 'utf8');
  const start = source.indexOf('  // Handle map loading progress UI');
  const end = source.indexOf('\n\n  // TODO:', start);
  if (start < 0 || end < 0) throw new Error('Map loading event boundary changed');
  // The preloaded archive may emit dataZipProgress during await overlaysReady.
  // Injecting the ready app below must not mask a real startup ordering error.
  const ready = source.indexOf('const app = App.fromViewer(');
  if (ready < 0 || ready > start) throw new Error('Progress handlers need a ready map app');
  const script = transpileModule(source.slice(start, end), {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  const handlers = new Map<string, (event: CustomEvent) => void>();
  let map = 'dynamic-main-branch';
  let progress: ReturnType<typeof ui.createLoadingStripProgress> | undefined;
  const setBakedFlag = new Function('app', 'window', 'i18next', 'showLoadingStrip', 'hideLoadingStrip',
    'finishLoadingStrip', 'createLoadingStripProgress', 'isDynamicMap', `${script}\nreturn value => { bakedViewActive = value; };`)(
    { getMap: () => map }, { addEventListener: (name: string, handler: (event: CustomEvent) => void) => handlers.set(name, handler) },
    { isInitialized: true, t: (key: string) => key, on() {} }, ui.showLoadingStrip, ui.hideLoadingStrip,
    ui.finishLoadingStrip, () => (progress = ui.createLoadingStripProgress()), isDynamicMap);
  return {
    start() { setBakedFlag(false); progress?.start(); },
    show() { if (progress) progress.show(); else ui.showLoadingStrip(); },
    restoreGeneration() { progress?.restoreGeneration(); },
    setBaked(baked: boolean) { setBakedFlag(baked); progress?.setBaked(baked); },
    settle() { progress?.settle(); },
    cancel() { progress?.cancel(); },
    setMap(name: string) { map = name; },
    update(phase: 'download' | 'generation' | 'items', percentage: unknown) {
      const name = { download: 'dataZipProgress', generation: 'biomeGenerationProgress', items: 'itemsGenerationProgress' }[phase];
      handlers.get(name)!(new CustomEvent(name, { detail: { percentage } }));
    },
  };
}
