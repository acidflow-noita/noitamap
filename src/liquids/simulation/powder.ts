/** Keep liquid contacts protected. Treating a liquid as solid would let
 * powder settle on a surface which can itself move. */
export function powderKinds(movement: ArrayLike<number>): Uint8Array {
  return Uint8Array.from(movement, kind => kind === 4 ? 0 : kind);
}
