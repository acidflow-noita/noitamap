import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crate = resolve(root, 'native/material-preview');
const wasm = resolve(root, 'src/liquids/simulation/kernel.wasm');
const stamp = resolve(crate, 'generated.json');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const check = process.argv.includes('--check');
const flags = [
  '--edition=2021', '--target=wasm32-unknown-unknown', '--crate-name=material_preview',
  '--crate-type=cdylib', '-Copt-level=3', '-Ccodegen-units=1', '-Cpanic=abort',
  '-Clto=fat', '-Cstrip=symbols', '-Clink-arg=-zstack-size=65536', '-Clink-arg=--max-memory=67108864',
];

async function compile() {
  const directory = await mkdtemp(join(tmpdir(), 'noitamap-material-preview-'));
  const output = join(directory, 'kernel.wasm');
  const cwd = resolve(crate, 'src');
  try {
    // A relative source file keeps absolute checkout paths out of panic locations.
    execFileSync('rustc', [...flags, '--remap-path-prefix', cwd + '=.', 'lib.rs', '-o', output],
      { cwd, stdio: 'inherit', windowsHide: true });
    return await readFile(output);
  } finally {
    await unlink(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
}

const source = hash(await readFile(resolve(crate, 'src/lib.rs')));
const bytes = check ? await readFile(wasm) : await compile();
const module = await WebAssembly.compile(bytes);
if (WebAssembly.Module.imports(module).length) throw Error('Material preview must not require host imports');
const { exports: kernel } = await WebAssembly.instantiate(module);
if (kernel.kernel_version() !== 2 || !(kernel.memory instanceof WebAssembly.Memory) ||
    !['prepare', 'classes', 'profiles', 'settle', 'edits'].every(key => typeof kernel[key] === 'function'))
  throw Error('Unsupported material preview interface');
const record = JSON.stringify({ source: { 'src/lib.rs': source }, flags, wasm: hash(bytes) }, null, 2) + '\n';
if (check) {
  if (record !== await readFile(stamp, 'utf8'))
    throw Error('Material preview changed. Run node build_scripts/build-material-preview.mjs.');
} else {
  await mkdir(dirname(wasm), { recursive: true });
  await writeFile(wasm, bytes);
  await writeFile(stamp, record);
}
console.log('Verified', relative(root, wasm), bytes.length, 'bytes');
