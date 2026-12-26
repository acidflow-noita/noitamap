import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const TELESCOPE_JS_DIR = path.resolve(__dirname, '../lib/noita-telescope/js');
const host = path.resolve(__dirname, '../src/telescope');
const worldgen = path.join(host, '../worldgen');

describe('Headless world generation', () => {
  it.each([
    'telescope-adapter', 'telescope-osd-bridge', 'pw-worker', 'scene-art-worker',
    'instant-terrain-backend', 'instant-terrain-worker', 'bake-entry', 'cpu-terrain-worker',
    '../worldgen/full-art', '../worldgen/classic-art', '../worldgen/full-scanner', '../worldgen/classic-scanner',
  ])('%s runs independently of the standalone UI and browser hooks', module => {
    const source = fs.readFileSync(path.join(host, module + '.ts'), 'utf8');
    expect(source).not.toMatch(/(?:telescope-(?:dom-shim|app-shim|data-bridge)|\/app\.js|appMod|worker-dom|recolorOffscreen|installFetchInterceptor|installImageSrcInterceptor)/);
  });

  it.each(['instant-terrain-worker', 'scene-art-worker', 'pw-worker', 'cpu-terrain-worker'])(
    '%s keeps the native worker global scope', name => {
      const source = fs.readFileSync(path.join(host, name + '.ts'), 'utf8');
      expect(source).not.toMatch(/globalThis[^;\n]*(?:document|window)\s*=/);
    });

  it('should call updateSettings with clearSpawnPixels: true in both adapter and osd-bridge', () => {
    // Telescope refactored from reading DOM checkboxes to using a centralized
    // appSettings object (settings.js). If updateSettings isn't called after
    // module import, clearSpawnPixels defaults to false and spawn pixels appear.
    const adapterPath = path.resolve(__dirname, '../src/telescope/telescope-adapter.ts');
    const osdBridgePath = path.resolve(__dirname, '../src/telescope/telescope-osd-bridge.ts');

    for (const [name, filePath] of [['adapter', adapterPath], ['osd-bridge', osdBridgePath]]) {
      const content = fs.readFileSync(filePath, 'utf8');

      // Check that updateSettings is called with clearSpawnPixels: true
      const updateMatch = content.match(/updateSettings\(\{[\s\S]*?clearSpawnPixels:\s*(true|false)/);
      expect(
        updateMatch,
        `${name} must call updateSettings({ clearSpawnPixels: true }) to override telescope's default`
      ).not.toBeNull();
      expect(updateMatch![1], `clearSpawnPixels must be true in ${name}'s updateSettings call`).toBe('true');
    }
  });

  it('should detect if telescope uses appSettings instead of direct DOM reads', () => {
    // If telescope has a settings.js with appSettings, noitamap MUST call updateSettings
    const settingsPath = path.resolve(__dirname, '../lib/noita-telescope/js/settings.js');
    if (fs.existsSync(settingsPath)) {
      const content = fs.readFileSync(settingsPath, 'utf8');
      if (content.includes('clearSpawnPixels')) {
        // settings.js exists and has clearSpawnPixels — verify it's exported
        expect(content).toMatch(/export\s+(const|function)\s+(appSettings|updateSettings)/);

        // Verify noitamap calls updateSettings
        const adapterContent = fs.readFileSync(
          path.resolve(__dirname, '../src/telescope/telescope-adapter.ts'), 'utf8'
        );
        expect(
          adapterContent,
          'telescope has settings.js with clearSpawnPixels — adapter MUST call updateSettings'
        ).toContain('updateSettings');
      }
    }
  });
});
describe('World generator and reference API', () => {
  it.each(['classic-art', 'full-art', 'classic-scanner', 'full-scanner'])(
    'uses named live bindings and valid inputs for %s', entry => {
      const content = fs.readFileSync(path.join(worldgen, entry + '.ts'), 'utf8');
      const refs = [...content.matchAll(/from\s+["']noita-telescope(-full-pixels)?\/([^"']+)["']/g)];
      const local = [...content.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g)];
      expect(refs.length + local.length).toBeGreaterThan(0);
      if (entry === 'full-art') expect(refs).toEqual([]);
      const profile = entry.startsWith('full-') ? 'full' : 'classic';
      for (const [, relative] of local) {
        expect(fs.existsSync(path.resolve(worldgen, relative + '.ts')), relative).toBe(true);
        expect(relative, entry).not.toMatch(profile === 'full' ? /\/classic(?:-|$)/ : /\/full(?:-|$)/);
      }
      if (entry.endsWith('-art')) {
        expect(local.map(([, name]) => name)).toContain('./' + profile + '-scene-data');
        expect(local.some(([, name]) => /(?:-placements|-scenes|spawn-scanner)$/.test(name))).toBe(false);
      }
      expect(content).not.toMatch(/export\s+\*|biome_generator|app\.js|nolla_prng/);
      if (entry.endsWith('-art')) expect(content).not.toMatch(/poi_scanner|tile_generator|wand_config|static_spawns/);
      for (const [, full, relative] of refs) {
        expect(!!full).toBe(entry.startsWith('full-'));
        const folder = full ? 'noita-telescope-vm' : 'noita-telescope';
        expect(fs.existsSync(path.join(__dirname, '../lib', folder, 'js', relative)), relative).toBe(true);
      }
    });

  it('should have expected exports in each telescope module', () => {
    // Critical exports that noitamap depends on, grouped by module
    const expectedExports: Record<string, string[]> = {
      'biome_generator.js': ['generateBiomeData', 'BIOME_CONFIG'],
      'tile_generator.js': ['generateBiomeTiles'],
      'poi_scanner.js': ['scanSpawnFunctions', 'getSpecialPoIs', 'prescanSpawnFunctions'],
      'pixel_scene_generation.js': ['PIXEL_SCENE_DATA', 'loadPixelSceneData'],
      'generator_config.js': ['GENERATOR_CONFIG'],
      'unlocks.js': ['UNLOCKABLES', 'setUnlocks'],
      'utils.js': ['getWorldSize', 'getWorldCenter'],
      'translations.js': ['loadTranslations'],
      'eye_messages.js': ['findEyeMessages'],
      'static_spawns.js': ['addStaticPixelScenes'],
      'nolla_prng.js': ['NollaPrng'],
      'constants.js': [],
      'png_sanitizer.js': ['loadPNG'],
      'image_processing.js': ['TILE_FOREGROUND_COLORS', 'createTileOverlaysCheap'],
    };

    const issues: string[] = [];

    for (const [modPath, requiredExports] of Object.entries(expectedExports)) {
      const fullPath = path.join(TELESCOPE_JS_DIR, modPath);
      if (!fs.existsSync(fullPath)) {
        issues.push(`MISSING FILE: ${modPath}`);
        continue;
      }

      const content = fs.readFileSync(fullPath, 'utf8');

      for (const exportName of requiredExports) {
        // Check for: export function name, export const name, export class name,
        // export { name }, export async function name
        const exportPatterns = [
          new RegExp(`export\\s+(async\\s+)?function\\s+${exportName}\\b`),
          new RegExp(`export\\s+(const|let|var|class)\\s+${exportName}\\b`),
          new RegExp(`export\\s*\\{[^}]*\\b${exportName}\\b[^}]*\\}`),
          // Also handle: export const [X, Y] = await ... (destructured)
          new RegExp(`export\\s+const\\s+\\[.*\\b${exportName}\\b.*\\]`),
        ];

        const found = exportPatterns.some(p => p.test(content));
        if (!found) {
          issues.push(`MISSING EXPORT: ${modPath} → ${exportName}`);
        }
      }
    }

    expect(
      issues,
      `Telescope API surface issues:\n` + issues.map(i => `  - ${i}`).join('\n')
    ).toEqual([]);
  });
});
