/*! Derived from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See LICENSE.txt. */
// Each scanner owns its probability totals. Initialize the table independently for each fork.
export function createWandTables() {
  const GUN_NAMES = [
    'Deadly','Rusty','Old','New','Shiny','Lethal','Dangerous','Large','Enormous','Tiny','Small','Big','Pretty','Terrifying','Confusing',
    'Mystery','Superior','Inferior','Destructive','Chaotic','Lawful','Good','Bad','Neutral','Worn','Polished','Waxen','Strong','Weak',
    'Complex','Tactical','Horrifying','Scary','Scratched','Untested','Prototype','Type a','Type b','Type x','Secret','Special','Unique',
    'Mega','Super','Giga','Turbo','Hyper','Alpha','Omega','Extreme','Vanilla','Flavourful','Sturdy','Solid','Used','Unused','Grey','Gray',
    'Sepia','Secretly','Actual','Genuine','Powerful','Double','Triple','Stereo','Ancient','Antique','Rustic','Artisan','Slick','Slim',
    'Bulky','Heavy','Efficient','Fast','Quick','Rapid','Slow','Veteran','Agile','Bitcoin','Online'
  ];

  const GUN_PROBS = {
      normal: {
          deck_capacity: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 3, max: 10, mean: 6, sharpness: 2},
                  { prob: 0.1, min: 2, max: 7, mean: 4, sharpness: 4, extra: (gun) => gun['prob_unshuffle'] += 0.8},
                  { prob: 0.05, min: 1, max: 5, mean: 3, sharpness: 4, extra: (gun) => gun['prob_unshuffle'] += 0.8},
                  { prob: 0.15, min: 5, max: 11, mean: 8, sharpness: 2},
                  { prob: 0.12, min: 2, max: 20, mean: 8, sharpness: 4},
                  { prob: 0.15, min: 3, max: 12, mean: 6, sharpness: 6, extra: (gun) => gun['prob_draw_many'] += 0.8},
                  { prob: 1, min: 1, max: 20, mean: 6, sharpness: 0}
              ]
          },
          reload_time: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 5, max: 60, mean: 30, sharpness: 2},
                  { prob: 0.5, min: 1, max: 100, mean: 40, sharpness: 2},
                  { prob: 0.02, min: 1, max: 100, mean: 20, sharpness: 0},
                  { prob: 0.35, min: 1, max: 240, mean: 40, sharpness: 0, extra: (gun) => gun['prob_unshuffle'] += 0.5}
              ]
          },
          fire_rate_wait: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 1, max: 30, mean: 5, sharpness: 2},
                  { prob: 0.1, min: 1, max: 50, mean: 15, sharpness: 3},
                  { prob: 0.1, min: -15, max: 15, mean: 0, sharpness: 3},
                  { prob: 0.45, min: 0, max: 35, mean: 12, sharpness: 0}
              ]
          },
          spread_degrees: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: -5, max: 10, mean: 0, sharpness: 3},
                  { prob: 0.1, min: -35, max: 35, mean: 0, sharpness: 0}
              ]
          },
          speed_multiplier: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 0.8, max: 1.2, mean: 1.0, sharpness: 6.0},
                  { prob: 0.05, min: 1.0, max: 2, mean: 1.1, sharpness: 3.0},
                  { prob: 0.05, min: 0.5, max: 1.0, mean: 0.9, sharpness: 3.0},
                  { prob: 1, min: 0.8, max: 1.2, mean: 1.0, sharpness: 0},
                  { prob: 0.001, min: 1.0, max: 10.0, mean: 5.0, sharpness: 2.0}
              ]
          },
          actions_per_round: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 1, max: 3, mean: 1, sharpness: 3},
                  { prob: 0.2, min: 2, max: 4, mean: 2, sharpness: 8},
                  { prob: 0.05, min: 1, max: 5, mean: 2, sharpness: 2},
                  { prob: 1, min: 1, max: 5, mean: 2, sharpness: 0}
              ]
          }
      },
      better: {
          deck_capacity: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 5, max: 13, mean: 8, sharpness: 2}
              ]
          },
          reload_time: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 5, max: 40, mean: 20, sharpness: 2}
              ]
          },
          fire_rate_wait: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 1, max: 35, mean: 5, sharpness: 2}
              ]
          },
          spread_degrees: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: -1, max: 2, mean: 0, sharpness: 3}
              ]
          },
          speed_multiplier: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 0.8, max: 1.2, mean: 1.0, sharpness: 6.0}
              ]
          },
          actions_per_round: {
              totalProb: 0,
              probs: [
                  { prob: 1, min: 1, max: 3, mean: 1, sharpness: 3}
              ]
          }
      }
  };

  const WAND_TYPES = {
      'wand_level_01': {
          type: 'normal',
          cost: 30,
          level: 1,
          force_unshuffle: false,
      },
      'wand_level_01_better': {
          type: 'better',
          cost: 30,
          level: 1,
          force_unshuffle: false,
      },
      'wand_unshuffle_01': {
          type: 'normal',
          cost: 25,
          level: 1,
          force_unshuffle: true,
      },
      'wand_level_02': {
          type: 'normal',
          cost: 40,
          level: 2,
          force_unshuffle: false,
      },
      'wand_level_02_better': {
          type: 'better',
          cost: 40,
          level: 2,
          force_unshuffle: false,
      },
      'wand_unshuffle_02': {
          type: 'normal',
          cost: 40,
          level: 2,
          force_unshuffle: true,
      },
      'wand_level_03': {
          type: 'normal',
          cost: 60,
          level: 3,
          force_unshuffle: false,
      },
      'wand_level_03_better': {
          type: 'better',
          cost: 60,
          level: 3,
          force_unshuffle: false,
      },
      'wand_unshuffle_03': {
          type: 'normal',
          cost: 60,
          level: 3,
          force_unshuffle: true,
      },
      'wand_level_04': {
          type: 'normal',
          cost: 80,
          level: 4,
          force_unshuffle: false,
      },
      'wand_level_04_better': {
          type: 'better',
          cost: 80,
          level: 4,
          force_unshuffle: false,
      },
      'wand_unshuffle_04': {
          type: 'normal',
          cost: 80,
          level: 4,
          force_unshuffle: true,
      },
      'wand_level_05': {
          type: 'normal',
          cost: 100,
          level: 5,
          force_unshuffle: false,
      },
      'wand_level_05_better': {
          type: 'better',
          cost: 100,
          level: 5,
          force_unshuffle: false,
      },
      'wand_unshuffle_05': {
          type: 'normal',
          cost: 100,
          level: 5,
          force_unshuffle: true,
      },
      'wand_level_06': {
          type: 'normal',
          cost: 120,
          level: 6,
          force_unshuffle: false,
      },
      'wand_level_06_better': {
          type: 'better',
          cost: 120,
          level: 6,
          force_unshuffle: false,
      },
      'wand_unshuffle_06': {
          type: 'normal',
          cost: 120,
          level: 6,
          force_unshuffle: true,
      },
      'wand_level_10': {
          type: 'normal',
          cost: 200,
          level: 11,
          force_unshuffle: false,
      },
      'wand_unshuffle_10': {
          type: 'normal',
          cost: 180,
          level: 11,
          force_unshuffle: true,
      }
  };

  const PREMADE_WANDS = [
      {
          premade_index: 1,
          name: 'Good Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 7,
          reload_time: 27,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 2,
          spread_degrees: 8,
          mana_max: 220,
          mana_charge_speed: 45,
          speed_multiplier: 1.03398,
          sprite: 'wand_0484',
          grip: {x:2,y:2},
          tip: {x:10,y:2}
      },
      {
          premade_index: 2,
          name: 'Good Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 5,
          reload_time: 25,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 2,
          spread_degrees: 2,
          mana_max: 250,
          mana_charge_speed: 53,
          speed_multiplier: 0.982264,
          sprite: 'wand_0654',
          grip: {x:1,y:2},
          tip: {x:10,y:2}
      },
      {
          premade_index: 3,
          name: 'Neutral Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 6,
          reload_time: 90,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 2,
          spread_degrees: -3,
          mana_max: 180,
          mana_charge_speed: 54,
          speed_multiplier: 0.994967,
          sprite: 'wand_0958',
          grip: {x:2,y:3},
          tip: {x:10,y:3}
      },
      {
          premade_index: 4,
          name: 'Antique Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 3,
          reload_time: 16,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 23,
          spread_degrees: -1,
          mana_max: 190,
          mana_charge_speed: 51,
          speed_multiplier: 0.934037,
          sprite: 'wand_0516',
          grip: {x:1,y:5},
          tip: {x:8,y:5}
      },
      {
          premade_index: 5,
          name: 'Slim Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 5,
          reload_time: 4,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 6,
          spread_degrees: 6,
          mana_max: 210,
          mana_charge_speed: 52,
          speed_multiplier: 0.824541,
          sprite: 'wand_0484',
          grip: {x:2,y:2},
          tip: {x:10,y:2}
      },
      {
          premade_index: 6,
          name: 'Superior Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 6,
          reload_time: 23,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 13,
          spread_degrees: 3,
          mana_max: 250,
          mana_charge_speed: 49,
          speed_multiplier: 0.985946,
          sprite: 'wand_0058',
          grip: {x:2,y:3},
          tip: {x:10,y:3}
      },
      {
          premade_index: 7,
          name: 'Shiny Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 3,
          reload_time: 40,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 26,
          spread_degrees: 1,
          mana_max: 170,
          mana_charge_speed: 55,
          speed_multiplier: 0.955205,
          sprite: 'wand_0120',
          grip: {x:1,y:8},
          tip: {x:8,y:8}
      },
      {
          premade_index: 8,
          name: 'Solid Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 7,
          reload_time: 26,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 10,
          spread_degrees: 2,
          mana_max: 160,
          mana_charge_speed: 52,
          speed_multiplier: 0.987743,
          sprite: 'wand_0898',
          grip: {x:2,y:2},
          tip: {x:10,y:2}
      },
      {
          premade_index: 9,
          name: 'Turbo Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 6,
          reload_time: 49,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 3,
          spread_degrees: 3,
          mana_max: 160,
          mana_charge_speed: 46,
          speed_multiplier: 0.853983,
          sprite: 'wand_0724',
          grip: {x:1,y:1},
          tip: {x:10,y:1}
      },
      {
          premade_index: 10,
          name: 'Large Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 3,
          reload_time: 26,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 3,
          spread_degrees: -1,
          mana_max: 210,
          mana_charge_speed: 46,
          speed_multiplier: 1.05598,
          sprite: 'wand_0326',
          grip: {x:1,y:3},
          tip: {x:8,y:3}
      },
      {
          premade_index: 11,
          name: 'Vanilla Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 2,
          reload_time: 26,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 20,
          spread_degrees: -2,
          mana_max: 250,
          mana_charge_speed: 50,
          speed_multiplier: 1.02408,
          sprite: 'wand_0374',
          grip: {x:1,y:3},
          tip: {x:8,y:3}
      },
      {
          premade_index: 12,
          name: 'Bad Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 6,
          reload_time: 50,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 14,
          spread_degrees: -2,
          mana_max: 250,
          mana_charge_speed: 49,
          speed_multiplier: 0.995504,
          sprite: 'wand_0324',
          grip: {x:1,y:4},
          tip: {x:10,y:4}
      },
      {
          premade_index: 13,
          name: 'Large Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 5,
          reload_time: 45,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 4,
          spread_degrees: 1,
          mana_max: 220,
          mana_charge_speed: 51,
          speed_multiplier: 0.969829,
          sprite: 'wand_0309',
          grip: {x:1,y:3},
          tip: {x:9,y:3}
      },
      {
          premade_index: 14,
          name: 'Slick Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 2,
          reload_time: 12,
          shuffle_deck_when_empty: 0,
          fire_rate_wait: 6,
          spread_degrees: 1,
          mana_max: 210,
          mana_charge_speed: 50,
          speed_multiplier: 0.988051,
          sprite: 'wand_0230',
          grip: {x:1,y:3},
          tip: {x:8,y:3}
      },
      {
          premade_index: 15,
          name: 'Bulky Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 11,
          reload_time: 53,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 24,
          spread_degrees: 1,
          mana_max: 170,
          mana_charge_speed: 49,
          speed_multiplier: 0.904531,
          sprite: 'wand_0063',
          grip: {x:1,y:5},
          tip: {x:14,y:5}
      },
      {
          premade_index: 16,
          name: 'Giga Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 9,
          reload_time: 18,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 26,
          spread_degrees: -3,
          mana_max: 750,
          mana_charge_speed: 10,
          speed_multiplier: 1.07678,
          sprite: 'wand_0830',
          grip: {x:2,y:5},
          tip: {x:12,y:5}
      },
      {
          premade_index: 17,
          name: 'Type a Rapid bolt',
          actions_per_round: 1,
          deck_capacity: 6,
          reload_time: 14,
          shuffle_deck_when_empty: 1,
          fire_rate_wait: 2,
          spread_degrees: 5,
          mana_max: 190,
          mana_charge_speed: 52,
          speed_multiplier: 0.987879,
          sprite: 'wand_1000',
          grip: {x:2,y:2},
          tip: {x:10,y:2}
      },
  ];

  return { GUN_NAMES, GUN_PROBS, WAND_TYPES, PREMADE_WANDS, WAND_SHAPES: decodeShapes() };
}

// Three bytes per sprite in index order. The vertical grip and tip positions agree.
// X, Y minus 1, tip X, fire delay, actions, shuffle, capacity, spread, reload
// occupy 3, 3, 5, 3, 2, 1, 3, 2 and 2 bits, low to high.
const shapes =
  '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';

function decodeShapes() {
  const data = atob(shapes);
  const rows = new Array(data.length / 3);
  for (let i = 0, j = 0; i < rows.length; i++, j += 3) {
    const w = data.charCodeAt(j) | data.charCodeAt(j + 1) << 8 | data.charCodeAt(j + 2) << 16;
    const y = 1 + (w >> 3 & 7);
    rows[i] = [i, w & 7, y, w >> 6 & 31, y, w >> 11 & 7, w >> 14 & 3,
      w >> 16 & 1, w >> 17 & 7, w >> 20 & 3, w >> 22 & 3];
  }
  return rows;
}
