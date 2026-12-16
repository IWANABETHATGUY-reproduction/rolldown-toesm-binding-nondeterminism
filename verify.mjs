// Builds cases/alias many times, counts the distinct outputs, prints a diff, and runs each
// distinct output.
//
// Usage: node verify.mjs [--n 100] [--procs 50] [--rolldown <dir>] [--label <name>]
//   --n        builds in this process, for each plugin variant
//   --procs    builds in separate processes (one build each), for each plugin variant
//   --rolldown a folder whose node_modules has the `rolldown` to test (default: this folder)
//   --label    the folder name under out/ (default: "local" or the basename of --rolldown)
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const caseDir = path.join(here, 'cases', 'alias');
const args = parseArgs(process.argv.slice(2));
const rolldownDir = path.resolve(args.rolldown ?? here);
const req = createRequire(path.join(rolldownDir, 'package.json'));
const rolldownEntry = req.resolve('rolldown');
const { rolldown, VERSION } = await import(pathToFileURL(rolldownEntry).href);
const VARIANTS = ['id', 'object'];

// Resolves `@/x` to `cases/alias/x` the way vite-tsconfig-paths 5.1.4 resolves a tsconfig `paths`
// alias: it calls `this.resolve()` on the mapped path and returns only `.id`.
// - variant `id`: returns `resolved.id` (a string), as vite-tsconfig-paths does.
// - variant `object`: returns the whole `this.resolve()` result, which keeps `packageJsonPath`.
function aliasPlugin(variant) {
  return {
    name: 'alias',
    async resolveId(source, importer) {
      if (!source.startsWith('@/')) return null;
      const target = path.join(caseDir, source.slice(2));
      const resolved = await this.resolve(target, importer, { skipSelf: true });
      return variant === 'id' ? resolved?.id : resolved;
    },
  };
}

async function buildOnce(variant) {
  const bundle = await rolldown({
    input: path.join(caseDir, 'main.js'),
    cwd: caseDir,
    plugins: [aliasPlugin(variant)],
  });
  try {
    const { output } = await bundle.generate({ format: 'esm' });
    const chunks = output.filter((o) => o.type === 'chunk');
    if (chunks.length !== 1) throw new Error(`expected 1 chunk, got ${chunks.length}`);
    return chunks[0].code;
  } finally {
    await bundle.close();
  }
}

if (args.child) {
  process.stdout.write(JSON.stringify(await buildOnce(args.child)));
  process.exit(0);
}

const n = Number(args.n ?? 100);
const procs = Number(args.procs ?? 50);
const label = args.label ?? (rolldownDir === here ? 'local' : path.basename(rolldownDir));
const outRoot = path.join(here, 'out', label);
rmSync(outRoot, { recursive: true, force: true });

console.log(`rolldown ${VERSION} from ${path.dirname(req.resolve('rolldown/package.json'))}`);
console.log(`binding: ${bindingInfo()}`);
console.log(`case: cases/alias, ${n} builds in one process, ${procs} builds in ${procs} processes\n`);

for (const variant of VARIANTS) {
  const inProcess = new Map();
  for (let i = 0; i < n; i++) count(inProcess, await buildOnce(variant));
  const multiProcess = new Map();
  for (const code of await runChildren(variant, procs)) count(multiProcess, code);

  // Name each distinct output by the value that `shared.js` reads when the output runs:
  // `module.exports` (node interop mode) or `exports.default` (normal interop mode).
  const dir = path.join(outRoot, variant);
  mkdirSync(dir, { recursive: true });
  const names = new Map();
  const runs = new Map();
  for (const code of new Set([...inProcess.keys(), ...multiProcess.keys()])) {
    const tmp = path.join(dir, 'tmp.js');
    writeFileSync(tmp, code);
    const stdout = execFileSync(process.execPath, [tmp], { encoding: 'utf8' }).trim();
    rmSync(tmp);
    const { shared } = JSON.parse(stdout);
    let name = shared?.__esModule ? 'shared-node-mode' : 'shared-normal-mode';
    if ([...names.values()].includes(name)) name += `-${names.size + 1}`;
    names.set(code, name);
    runs.set(code, stdout);
    writeFileSync(path.join(dir, `${name}.js`), code);
  }
  const distinct = [...names.keys()].sort((a, b) => names.get(a).localeCompare(names.get(b)));
  const fmt = (m) =>
    distinct.filter((code) => m.has(code)).map((code) => `${names.get(code)} x${m.get(code)}`).join(', ');

  console.log(`== plugin variant "${variant}"`);
  console.log(`in one process: ${inProcess.size} distinct of ${n} (${fmt(inProcess)})`);
  console.log(`separate processes: ${multiProcess.size} distinct of ${procs} (${fmt(multiProcess)})`);
  for (const code of distinct) {
    console.log(`run ${path.relative(here, path.join(dir, `${names.get(code)}.js`))}: ${runs.get(code)}`);
  }
  if (distinct.length > 1) {
    console.log(`diff ${names.get(distinct[0])} -> ${names.get(distinct[1])} (code after the runtime helpers):`);
    console.log(diffLines(body(distinct[0]), body(distinct[1])));
  }
  console.log();
}

function count(map, key, by = 1) {
  map.set(key, (map.get(key) ?? 0) + by);
}

async function runChildren(variant, total) {
  const limit = Math.max(2, Math.floor(os.availableParallelism() / 2));
  const results = [];
  let next = 0;
  async function worker() {
    while (next < total) {
      next++;
      results.push(await runChild(variant));
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, total) }, worker));
  return results;
}

function runChild(variant) {
  const childArgs = [fileURLToPath(import.meta.url), '--child', variant, '--rolldown', rolldownDir];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, childArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exited with ${code}`)),
    );
  });
}

// The lines after the runtime helpers, so the diff shows only the module code.
function body(code) {
  const lines = code.split('\n');
  const start = lines.findIndex((l) => l === '// dep.cjs' || l === '// direct.js');
  return lines.slice(start === -1 ? 0 : start);
}

// A line diff (LCS) that prints every line: the module code is short.
function diffLines(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) out.push(`  ${a[i++]}`), j++;
    else if (i < a.length && (j === b.length || dp[i + 1][j] >= dp[i][j + 1])) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  return out.join('\n');
}

function bindingInfo() {
  try {
    const breq = createRequire(rolldownEntry);
    const triple = { darwin: `darwin-${process.arch}`, win32: `win32-${process.arch}-msvc` }[process.platform] ?? `${process.platform}-${process.arch}-gnu`;
    const pkgJson = breq.resolve(`@rolldown/binding-${triple}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'));
    const nodeFile = path.join(path.dirname(pkgJson), pkg.main);
    const sha = createHash('sha1').update(readFileSync(nodeFile)).digest('hex').slice(0, 12);
    return `${pkg.name}@${pkg.version}, sha1 ${sha}`;
  } catch (e) {
    return `unknown (${e.message})`;
  }
}

function parseArgs(argv) {
  const out = {};
  for (let k = 0; k < argv.length; k += 2) out[argv[k].replace(/^--/, '')] = argv[k + 1];
  return out;
}
