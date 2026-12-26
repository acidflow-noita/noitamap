declare module 'upng-js' {
  interface DecodedPNG { width: number; height: number }
  const UPNG: {
    decode(source: Uint8Array): DecodedPNG;
    toRGBA8(image: DecodedPNG): ArrayBuffer[];
  };
  export default UPNG;
}
