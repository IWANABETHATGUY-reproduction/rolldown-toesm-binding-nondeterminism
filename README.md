# Rolldown: the `__toESM` interop mode of a module depends on which import resolves it first

Rolldown uses the module format of an ESM importer to choose how it imports a CommonJS module:

- Node mode, for an importer that is `.mjs`/`.mts` or in a package with `"type": "module"`:
  `__toESM(require_x(), 1)`. `default` is always `module.exports`.
- Normal mode, for other importers: `__toESM(require_x())`. `default` is `exports.default` when the
  CommonJS module sets `__esModule`.

Rolldown takes the format of a module from the resolution that creates the module. Rolldown's own
resolver reads `package.json#type`. A `resolveId` hook that returns only an id (or an object with no
`packageJsonPath`) gives no `package.json`, so a `.js`/`.ts`/`.tsx` file gets the format `Unknown`
and normal mode. If one file is imported through such a hook and through a relative path, the
resolution that reaches the module loader first decides the format. That order changes from build
to build. Thus the output changes, and so does the value of `default` when the CommonJS module sets
`__esModule`.

vite-tsconfig-paths 5.1.4 is such a hook. For a tsconfig `paths` alias, it returns
`(await this.resolve(mappedPath)).id`.

## Case

`cases/alias/` is a `"type": "module"` package:

| File | Content |
|---|---|
| `dep.cjs` | `exports.__esModule = true; exports.default = 'exports.default';` |
| `shared.js` | `import dep from './dep.cjs'; export const value = dep;` |
| `direct.js` | the same as `shared.js`, but imported only through a relative path |
| `a.js` | `import '@/other.js'; export { value } from './shared.js';` |
| `b.js` | `export { value } from '@/shared.js';` |
| `main.js` | imports `direct.js`, `a.js` and `b.js`, and prints `{ direct, shared }` |

The `alias` plugin in `verify.mjs` resolves `@/x` to `cases/alias/x` as vite-tsconfig-paths does:

- Variant `id`: returns `(await this.resolve(target, importer, { skipSelf: true })).id`.
- Variant `object` (control): returns the whole `this.resolve()` result, which has `packageJsonPath`.

`a.js` imports `@/other.js` only to make `a.js` wait for one plugin call, as `b.js` does. Without
it, `a.js` nearly always finishes first: 3 of 100 builds were different in one test.

Expected: one output. `shared.js` is in a `"type": "module"` package, so it gets node mode.

## Run

```sh
npm install
npm run verify
```

For each variant, `verify.mjs` builds the case 100 times in one process and 50 times in 50 separate
processes (`--n`, `--procs`). Then it writes each distinct output to
`out/<label>/<variant>/<name>.js`, runs it with Node, and prints a diff. An output is named by the
value that `shared.js` reads: `shared-node-mode` or `shared-normal-mode`.

To test another Rolldown build: `node verify.mjs --rolldown <folder with node_modules/rolldown> --label <name>`.

## Results

macOS arm64, Node 26.8.1, 2026-12-16. Number of builds that gave `shared-node-mode` /
`shared-normal-mode`:

| Rolldown | Variant | One process, 100 builds | Separate processes, 50 builds |
|---|---|--:|--:|
| 1.5.0 (npm) | `id` | 14 / 86 (2 distinct) | 20 / 30 (2 distinct) |
| 1.5.0 (npm) | `object` | 100 / 0 (1 distinct) | 50 / 0 (1 distinct) |
| main `ea55b63d66` (pkg.pr.new) | `id` | 13 / 87 (2 distinct) | 25 / 25 (2 distinct) |
| main `ea55b63d66` (pkg.pr.new) | `object` | 100 / 0 (1 distinct) | 50 / 0 (1 distinct) |

In 3 more runs of 1.5.0 with variant `id`, `shared-node-mode` was 14 to 18 of 100 in one process and
15 to 21 of 50 in separate processes. 1.5.0 and main give byte-identical outputs.

### Output diff (variant `id`)

```diff
- // direct.js
- var import_dep = /* @__PURE__ */ __toESM((/* @__PURE__ */ __commonJSMin(((exports) => {
+ // dep.cjs
+ var require_dep = /* @__PURE__ */ __commonJSMin(((exports) => {
  	exports.__esModule = true;
  	exports.default = "exports.default";
- })))(), 1);
- const value$1 = import_dep.default;
+ }));
+ // direct.js
+ var import_dep$1 = /* @__PURE__ */ __toESM(require_dep(), 1), import_dep = /* @__PURE__ */ __toESM(require_dep());
+ const value$1 = import_dep$1.default;
  // shared.js
  const value = import_dep.default;
  // main.js
  console.log(JSON.stringify({
  	direct: value$1,
  	shared: value
  }));
```

- `shared-node-mode` (`-`): `direct.js` and `shared.js` share one node-mode binding.
- `shared-normal-mode` (`+`): `b.js` created `shared.js`, so `shared.js` has the format `Unknown`.
  The chunk gets a second, normal-mode binding, and the `.default` read of `shared.js` moves to it.

### Runtime effect

```
$ node out/local/id/shared-node-mode.js
{"direct":{"__esModule":true,"default":"exports.default"},"shared":{"__esModule":true,"default":"exports.default"}}
$ node out/local/id/shared-normal-mode.js
{"direct":{"__esModule":true,"default":"exports.default"},"shared":"exports.default"}
```

`shared` is `module.exports` in one build and `exports.default` in another build.

## The same cause in Infisical

The Infisical frontend (`Infisical/infisical@ea7b2461f`, `"type": "module"`) builds with Vite 8.4.2,
Rolldown 1.5.0 and vite-tsconfig-paths 5.1.4 for `@app/*` → `./src/*`.

- `src/pages/v4/components/provider-icon.tsx` (`import * as React from "react"`) is imported 26
  times through `@app/pages/v4/components/provider-icon` and 21 times through relative paths. Its
  chunk has `var o=e(t(),1)` in some builds and `var o=e(t())` in others.
- Many `src` files that import `ms` are imported both ways, for example
  `DynamicSecretProviderForm/schemas.ts` and `providerDefinitions/*Contract.ts`. In the
  `parseEnvVar` chunk, 2 of 4 builds had `ue=e(y(),1)` (2 `.default` reads) and `C=e(y())` (16
  reads). The other 2 had only `C=e(y())` (18 reads).
- The normal-mode bindings come from `src` files that the alias resolved first. They do not come
  from packages in `node_modules`.

Control: the same build with one more plugin before vite-tsconfig-paths. It resolves `@app/*` and
returns the whole `this.resolve()` result:

```ts
{
  name: "keep-package-json-for-app-alias",
  enforce: "pre",
  async resolveId(source, importer) {
    if (!source.startsWith("@app/") || !importer) return null;
    return await this.resolve(path.join(src, source.slice("@app/".length)), importer, { skipSelf: true });
  }
}
```

| Builds | Files that differ in each pair (of 2,842) |
|---|--:|
| Original config, 4 builds (5 pairs) | 3 to 6 |
| Control, 5 builds (6 pairs) | 0 |

The control output is also different from the original output in 66 files. With the control, all
`src` files get node mode, also the files that are imported only through the alias. Without it,
those files always get normal mode.

## Cause

From the source, at v1.5.0. The `object` variant and the Infisical control support it.

1. A plugin resolution gets its format only from the `packageJsonPath` of the hook output.
   `crates/rolldown_plugin/src/utils/resolve_id_with_plugins.rs:58-65`
   (`module_def_format: infer_module_def_format(r.id.as_str(), package_json.as_ref())`), and
   `:22-50`: a `.js`/`.ts`/`.tsx` path with no `package.json` gives `ModuleDefFormat::Unknown`.
   Rolldown's resolver reads `package.json#type`: `crates/rolldown_resolver/src/resolver.rs:249`.
2. The first resolution of an id creates the module. A later resolution of the same id returns the
   existing index, and its format is dropped:
   `crates/rolldown/src/module_loader/module_loader.rs:531-538` (`Some(VisitState::Seen(idx)) => ... return idx`).
   The loader spawns the imports of a module when the module task is done (`:818`, `:944`), so the
   order depends on which task finishes first.
3. The module keeps that format: `crates/rolldown/src/ecmascript/ecma_module_view_factory.rs:142`
   (`def_format: ctx.resolved_id.module_def_format`), and
   `crates/rolldown_common/src/module/normal_module.rs:133` (`should_consider_node_esm_spec_for_static_import` is `def_format.is_esm()`).
4. The format chooses the `1` argument
   (`crates/rolldown/src/module_finalizers/mod.rs:1412-1419`, `cjs_import_init_expr`) and the
   group of the shared namespace binding
   (`crates/rolldown/src/stages/generate_stage/code_splitting.rs:661-666`, key `(module, node_mode)`).
   So one binding can become two, and references move between them.

On main (`c2591e1ce0`), the lines are the same, except `module_finalizers/mod.rs:1410`
(`cjs_import_init_expr`) and `code_splitting.rs:746-751`.

## Limits

- main was tested with the pkg.pr.new build of `ea55b63d66`, the last published build of main.
  The main tip `c2591e1ce0` (release v1.5.1) changes only version numbers after it.
- Only macOS arm64 was tested. The frequency depends on timing: the plugin call in `a.js` keeps
  the two sides close.
- The case has one chunk and ESM output. Infisical uses code splitting; the case does not need it.
- Not tested: Vite's built-in `resolve.tsconfigPaths` in place of vite-tsconfig-paths.
