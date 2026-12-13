import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crate = resolve(root, 'native/worldgen');
const target = resolve(process.env.CARGO_TARGET_DIR || resolve(crate, 'target'));
const wasm = resolve(root, 'src/telescope/worldgen.wasm');
const stamp = resolve(crate, 'generated.json');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sources = ['Cargo.lock', 'Cargo.toml', ...(await readdir(resolve(crate, 'src'))).filter(name => name.endsWith('.rs')).map(name => 'src/' + name)].sort();
const inputs = Object.fromEntries(await Promise.all(sources.map(async name => [name, hash(await readFile(resolve(crate, name)))])));
const check = process.argv.includes('--check');
if (!check) {
  execFileSync('cargo', ['build', '--locked', '--offline', '--release', '--target', 'wasm32-unknown-unknown',
    '--target-dir', target], { cwd: crate, stdio: 'inherit' });
}
const bytes = await readFile(check ? wasm : resolve(target, 'wasm32-unknown-unknown/release/noitamap_worldgen.wasm'));
const module = await WebAssembly.compile(bytes);
if (WebAssembly.Module.imports(module).length) throw Error('World kernel must not require host imports');
const instance = await WebAssembly.instantiate(module);
if (instance.exports.kernel_version() !== 1) throw Error('Unsupported world kernel interface');
const record = JSON.stringify({ source: inputs, wasm: hash(bytes) }, null, 2) + '\n';
if (check) {
  if (record !== await readFile(stamp, 'utf8')) throw Error('World generator changed. Run npm run build:worldgen.');
} else {
  await writeFile(wasm, bytes);
  await writeFile(stamp, record);
}
console.log('Verified', relative(root, wasm), bytes.length, 'bytes');
