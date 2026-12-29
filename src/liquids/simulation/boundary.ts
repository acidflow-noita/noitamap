// Outside the 1..512 display codes. Worker-only collision, never a
// paintable material, liquid mask pixel, or target for lighting.
export const FIXED_BOUNDARY = 1023;

// Empty space visible through an authored cutout. Only newly deposited
// material may be drawn here, never the terrain behind the cutout.
export const STATIC_AIR = 1022;
