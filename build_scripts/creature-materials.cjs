const JSZip = require('jszip');
const { parseGameXml, createComponentResolver } = require('./game-xml.cjs');

// Extracted game component defaults, not material-name guesses:
// https://raw.githubusercontent.com/noita-player/noitadumps/master/noitabeta/component_documentation.txt
const DAMAGE_DEFAULTS = { blood_material: 'blood_fading', ragdoll_material: 'meat' };
const COMPONENTS = new Set(['DamageModelComponent', 'PhysicsImageShapeComponent', 'PhysicsBodyComponent', 'PhysicsBody2Component']);

async function createCreatureMaterialResolver(archiveBytes, materialIds) {
  const archive = await JSZip.loadAsync(archiveBytes);
  const trees = new Map();
  const byName = new Map();
  const byBasename = new Map();
  const files = Object.keys(archive.files).filter(file => /^data\/entities\/.*\.xml$/.test(file));
  await Promise.all(files.map(async file => {
    const tree = parseGameXml(await archive.file(file).async('string'), 'Entity');
    trees.set(file, tree);
    const name = tree.attrs.name;
    if (name?.startsWith('$animal_')) {
      const id = name.slice('$animal_'.length);
      if (!byName.has(id)) byName.set(id, []);
      byName.get(id).push(file);
    }
    const id = file.slice(file.lastIndexOf('/') + 1, -4);
    if (!byBasename.has(id)) byBasename.set(id, []);
    byBasename.get(id).push(file);
  }));
  const components = createComponentResolver(trees, COMPONENTS, { DamageModelComponent: DAMAGE_DEFAULTS });
  function pathsFor(id) {
    for (const path of [`data/entities/animals/${id}.xml`, `data/entities/animals/${id}/${id}.xml`, `data/entities/${id}.xml`]) {
      if (trees.has(path)) return [path];
    }
    // The actual Entity name links skins such as basebot_sentry to "sentry".
    const named = byName.get(id);
    if (named?.length) return named;
    return byBasename.get(id) ?? [];
  }
  return ids => {
    let resolved = [];
    for (const id of ids) {
      resolved = pathsFor(id).map(file => components(file)).filter(list => list.some(model => model.type === 'DamageModelComponent'));
      if (resolved.length) break;
    }
    const unique = valuesList => {
      const values = new Set(valuesList);
      if (values.size !== 1) return null;
      const value = [...values][0];
      return materialIds.has(value) ? value : null;
    };
    const values = (model, key) => model.materialAttributes[key] ?? [model[key]];
    const blood = resolved.flatMap(list => list.filter(model => model.type === 'DamageModelComponent').flatMap(model => values(model, 'blood_material')));
    const corpse = resolved.flatMap(list => {
      const retainedBody = list.some(model => /^PhysicsBody2?Component$/.test(model.type) && model.on_death_leave_physics_body === '1');
      const shapes = list.filter(model => model.type === 'PhysicsImageShapeComponent');
      if (retainedBody && shapes.length) return shapes.flatMap(model => values(model, 'material'));
      return list.filter(model => model.type === 'DamageModelComponent').flatMap(model => model.create_ragdoll === '0' ? [null] : values(model, 'ragdoll_material'));
    });
    return { bloodMaterialId: unique(blood), corpseMaterialId: unique(corpse),
      bloodMaterialCandidates: [...new Set(blood)].filter(value => materialIds.has(value)),
      corpseMaterialCandidates: [...new Set(corpse)].filter(value => materialIds.has(value)) };
  };
}

module.exports = { createCreatureMaterialResolver };
