import type { Plugin } from 'vite';

const original = /(?:^|\/)lib\/noita-telescope(?:-vm)?\/js\/[^?#]+\.js(?:[?#]|$)/;

export function originalGeneratorScript(id: string) {
  return original.test(id.replaceAll('\\', '/'));
}

/** Check lazy chunks and all nested browser workers as well as the entry.
 * Node fixtures intentionally import pinned reference code and keep doing so.
 * The generated numeric tables, archive URLs and shader text are build inputs. */
export function generatorBoundary(worker: boolean): Plugin {
  let active = worker;
  return {
    name: 'project-generator-boundary',
    apply: 'build',
    options(options) {
      if (worker) return;
      const input = options.input;
      const paths = typeof input === 'string' ? [input] : Array.isArray(input) ? input : Object.values(input ?? {});
      active = !paths.length || paths.some(path => path.endsWith('.html'));
    },
    generateBundle(_options, output) {
      if (!active) return;
      for (const file of Object.values(output)) {
        if (file.type !== 'chunk') continue;
        for (const id of Object.keys(file.modules)) if (originalGeneratorScript(id))
          this.error('Reference generator script in ' + file.fileName + ' (' + id + ')');
      }
    },
  };
}
