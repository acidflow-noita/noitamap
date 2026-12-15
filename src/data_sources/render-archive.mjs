/** Keep the build filter and runtime alias checks in lockstep. */
export const isRenderAsset = path =>
  /^data\/(?:biome_impl\/|weather_gfx\/background|materials_gfx\/rock_hard_border\.png$|wang_tiles\/|pixel_scenes\/|materials\.xml$)/.test(path);

export const isCardAsset = path =>
  path.startsWith('data/items_gfx/') || path === 'data/ui_gfx/animal_icons/wand_ghost.png';
