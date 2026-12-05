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

module.exports = { parseGameXml };
