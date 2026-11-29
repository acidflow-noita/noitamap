export const STREAMER_COLOR = '#9146FF';
export function twitchColor(value: unknown): string | undefined {
  return typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value) ? value.toUpperCase() : undefined;
}
// Display fallback only. Keep an unknown color out of tickets and saved results
// so a later Twitch response can still supply the player's chosen color.
const chatPalette = ['#FF7F50', '#1E90FF', '#00FF7F', '#DAA520', '#FF69B4', '#5F9EA0', '#9ACD32', '#FF4500', '#D2691E'];
export function playerColor(player: { id: string; color?: string }, hostId?: string): string {
  const verified = twitchColor(player.color);
  if (verified) return verified;
  if (player.id === hostId) return STREAMER_COLOR;
  let index = 0;
  for (const character of player.id) index = (index * 31 + character.charCodeAt(0)) % chatPalette.length;
  return chatPalette[index];
}
