import { holyMountains } from './static-sources.json';

// Shared by the browser's underlay and the native Daily baker. The sheet
// starts with the dry cleanup strips and ends with the two cube-chamber pixels.
const width = 367, height = 95, stripHeight = 19;
const variants = ['', '_blood', '_oil', '_radioactive', '_lava', '_water'];
const depths = holyMountains.depthChunks.filter(depth => depth * 512 <= 12000);
const offset = stripHeight * depths.length;

export const BASIN_VERSION = 1;
export const basinArt = {
  width, height, stripHeight, variants, depths, offset, x: 73, y: 25,
  sheetHeight: offset + height * variants.length + 1,
};
