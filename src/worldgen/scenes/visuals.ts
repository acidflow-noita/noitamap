/** Scene rules adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license in ../wands/LICENSE.txt. */
import { VISUAL_OVERLAY_SCENES } from '../scene-assets';

const special: Record<string, string> = {
  'coalmine/wandtrap_h_07': 'wandtrap_h_06_visual',
  'excavationsite/machine_7': 'machine_5_visual',
  'excavationsite/machine_7_alt': 'machine_5_visual',
  'general/bunker2': 'bunker_visual',
  'general/cauldron': 'cauldron_fg',
  'general/essenceroom_submerged': 'essenceroom_visual',
  'pyramid/boss_limbs': 'reward_visual',
  'temple/altar_right_snowcastle': 'altar_right_visual',
};
const variations = new Set([
  'coalmine/physics_01_alt', 'coalmine/physics_02_alt', 'coalmine/shop_alt',
  'coalmine/shrine01_alt', 'coalmine/shrine02_alt', 'coalmine/swarm_alt',
  'crypt/room_gate_drop_b', 'crypt/room_liquid_funnel_b', 'crypt/shop_b',
  'excavationsite/machine_1_alt', 'excavationsite/machine_2_alt', 'excavationsite/machine_3b_alt',
  'excavationsite/machine_4_alt', 'excavationsite/machine_5_alt', 'excavationsite/machine_6_alt',
  'excavationsite/shop_alt', 'snowcave/pipe_alt', 'snowcave/verticalobservatory2_alt',
  'snowcave/verticalobservatory_alt',
]);

export function sceneVisual(dir: string, name: string) {
  const path = dir + '/' + name;
  if (special[path]) return special[path];
  if (variations.has(path)) return name.slice(0, name.lastIndexOf('_')) + '_visual';
  if (dir === 'temple' && /^altar_top_(blood|ending|lava|oil|radioactive|water)$/.test(name)) return 'altar_top_visual';
  return VISUAL_OVERLAY_SCENES.has(path) ? name + '_visual' : null;
}
