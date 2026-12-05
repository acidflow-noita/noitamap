/** Noita accepts duplicate XML attributes and non-XML comments in its assets.
 * Read the game XML tree without an HTML parser repairing its shape.
 * Quoted values, comments, and nested child entities must remain separate. */
function parseGameXml(xml, rootName) {
  const document = { name: '#document', attrs: {}, children: [] };
  const stack = [document];
  const tokens = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?([\w:.-]+)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  for (const match of xml.matchAll(tokens)) {
    if (!match[1]) continue;
    if (match[0].startsWith('</')) {
      if (stack.length > 1 && stack.at(-1).name === match[1]) stack.pop();
      continue;
    }
    const attrs = {};
    const materialAttributes = {};
    for (const attr of match[2].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const value = attr[2] ?? attr[3];
      if (!(attr[1] in attrs)) attrs[attr[1]] = value;
      // Keep every distinct material value; never guess the game's duplicate
      // attribute precedence. Some boss descriptions explicitly list both.
      if (['blood_material', 'ragdoll_material', 'material'].includes(attr[1])) {
        if (!materialAttributes[attr[1]]) materialAttributes[attr[1]] = [];
        if (!materialAttributes[attr[1]].includes(value)) materialAttributes[attr[1]].push(value);
      }
    }
    const node = { name: match[1], attrs, materialAttributes, children: [] };
    stack.at(-1).children.push(node);
    if (!/\/\s*>$/.test(match[0])) stack.push(node);
  }
  return document.children.find(node => node.name === rootName) ?? document;
}

/** Resolve root entity components with their game XML Base overrides. */
function createComponentResolver(trees, types, defaults = {}) {
  const cache = new Map();
  function components(file, visiting = new Set()) {
    if (cache.has(file)) return cache.get(file);
    if (visiting.has(file)) throw new Error(`Cyclic entity inheritance: ${file}`);
    const root = trees.get(file);
    if (!root) throw new Error(`Missing base entity: ${file}`);
    const active = new Set(visiting).add(file);
    const models = [];
    for (const node of root.children) {
      if (types.has(node.name)) {
        models.push({ type: node.name, ...defaults[node.name], ...node.attrs,
          materialAttributes: node.materialAttributes });
      } else if (node.name === 'Base' && node.attrs.file) {
        let inherited = components(node.attrs.file, active).map(model => ({ ...model }));
        for (const override of node.children.filter(child => types.has(child.name))) {
          const matches = model => model.type === override.name
            && (!override.attrs._tags || model._tags === override.attrs._tags);
          if (override.attrs._remove_from_base === '1') inherited = inherited.filter(model => !matches(model));
          else inherited = inherited.map(model => matches(model) ? { ...model, ...override.attrs,
            materialAttributes: { ...model.materialAttributes, ...override.materialAttributes } } : model);
        }
        models.push(...inherited);
      }
      // Nested <Entity> nodes describe separate objects.
    }
    cache.set(file, models);
    return models;
  }
  return components;
}

module.exports = { parseGameXml, createComponentResolver };
