export const skyCaptureMaps = {
  regular: 'dynamic-main-branch',
  'ng-plus': 'new-game-plus-dynamic-main-branch',
  nightmare: 'nightmare-dynamic-main-branch',
} as const;

export type SkyMode = keyof typeof skyCaptureMaps;

export function skyMode(gameMode: 'normal' | 'nightmare', ngPlus: number): SkyMode {
  return gameMode === 'nightmare' ? 'nightmare' : ngPlus > 0 ? 'ng-plus' : 'regular';
}
