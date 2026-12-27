import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const normalize = (file) => path.relative(root, file).replaceAll(path.sep, "/");

function walk(directory, predicate, output = []) {
  for (const entry of readdirSync(directory)) {
    const file = path.join(directory, entry);
    const stat = statSync(file);
    if (stat.isDirectory()) {
      if (entry !== "dev") walk(file, predicate, output);
    } else if (predicate(file)) output.push(file);
  }
  return output;
}

function resolveImport(parent, specifier, extension) {
  if (!specifier.startsWith(".")) return null;
  const candidate = path.resolve(path.dirname(parent), specifier);
  for (const file of [candidate, `${candidate}${extension}`, path.join(candidate, `index${extension}`)]) {
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  return null;
}

function staticJsImports(file) {
  const source = readFileSync(file, "utf8");
  const pattern = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g;
  return [...source.matchAll(pattern)]
    .map((match) => resolveImport(file, match[1], ".js"))
    .filter(Boolean);
}

function literalDynamicSpecifiers(source) {
  return [...source.matchAll(/\bimport\s*\(\s*(["'`])([^"'`]+)\1\s*\)/g)]
    .map(match => match[2]).filter(specifier => !specifier.includes("${"));
}

function allJsImports(file) {
  return [...staticJsImports(file), ...literalDynamicSpecifiers(readFileSync(file, "utf8"))
    .map(specifier => resolveImport(file, specifier, ".js")).filter(Boolean)];
}

assert.deepEqual(literalDynamicSpecifiers("import('./one.js'); import(\"./two.mjs\"); import(`./three.js`); import(variable); import(`./${name}.js`);"),
  ["./one.js", "./two.mjs", "./three.js"]);
assert.ok(allJsImports(path.join(root, "scripts/apps/lazy-apps.js")).includes(path.join(root, "scripts/apps/transport-app.js")));
assert.ok(!staticJsImports(path.join(root, "scripts/apps/lazy-apps.js")).includes(path.join(root, "scripts/apps/transport-app.js")));

function cssImports(file) {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(/@import\s+(?:url\()?\s*["']([^"']+)["']/g)]
    .map((match) => resolveImport(file, match[1], ".css"))
    .filter(Boolean);
}

function reachable(entries, dependencies) {
  const visited = new Set();
  const pending = [...entries];
  while (pending.length) {
    const file = pending.pop();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    pending.push(...dependencies(file));
  }
  return visited;
}

function bytes(files) {
  return [...files].reduce((sum, file) => sum + statSync(file).size, 0);
}

const manifest = JSON.parse(readFileSync(path.join(root, "module.json"), "utf8"));
const jsEntry = path.join(root, manifest.esmodules[0]);
const staticJs = reachable([jsEntry], staticJsImports);
const runtimeJs = walk(path.join(root, "scripts"), (file) => file.endsWith(".js"));
for (const file of runtimeJs) {
  assert.ok(allJsImports(file).every(imported => !normalize(imported).startsWith("scripts/dev/")),
    `${normalize(file)} must not import historical development fixtures`);
  const relative = normalize(file);
  if (relative.startsWith("scripts/data/") && relative !== "scripts/data/politics-availability.js") {
    assert.ok(allJsImports(file).every(imported => normalize(imported) !== "scripts/engines/economy/building-service.js"),
      `${relative} must not import the building service engine`);
  }
}
const transportRuntime = reachable([path.join(root, "scripts/engines/transport/runtime.js")], allJsImports);
assert.ok(![...transportRuntime].some(file => normalize(file) === "scripts/engines/market/shipment.js"),
  "the new transport executor must not load the retired shipment executor");

const lazyModules = [
  "scripts/apps/arrivals-app.js",
  "scripts/apps/arrivals-board.js",
  "scripts/apps/mass-combat.js",
  "scripts/apps/market-app.js",
  "scripts/apps/editors/country-hub-app.js",
  "scripts/apps/editors/races-editor-app.js",
  "scripts/apps/politics-app.js",
  "scripts/apps/tenday-app.js",
  "scripts/apps/workforce-planner-app.js",
  "scripts/apps/workforce-plan-executor.js",
  "scripts/apps/editors/random-event-editor.js",
  "scripts/apps/editors/route-graph-editor.js"
];
for (const modulePath of lazyModules) {
  assert.equal(staticJs.has(path.join(root, modulePath)), false, `${modulePath} must remain outside the startup import graph`);
}

const heavyProductionV74 = new Set(["tenday-v74", "cycle", "craft", "livestock", "agriculture"]
  .map((name) => `scripts/engines/production/${name}.js`));
const buildingCardsV74 = ["tab-model-v74", "card-model-v74"].map((name) => path.join(root, `scripts/apps/domains/building/${name}.js`));
function checkV74StartupBoundary(files) {
  for (const file of files) {
    const relative = normalize(file);
    assert.ok(!relative.startsWith("scripts/apps/buildings/") && !heavyProductionV74.has(relative),
      `${relative} must remain outside the lightweight building and startup graphs`);
  }
}
checkV74StartupBoundary(staticJs);
checkV74StartupBoundary(reachable(buildingCardsV74, staticJsImports));
const live = new Set([...reachable([jsEntry], allJsImports)].map(normalize));
for (const name of ["tab-v74", "building-window", "template-browser-v74"]) {
  assert.ok(live.has(`scripts/apps/buildings/${name}.js`), `${name} must be connected by lazy navigation`);
}
for (const name of ["building-editor", "template-browser", "building-catalog-migration"]) {
  assert.ok(!live.has(`scripts/apps/editors/${name}.js`), `${name} must be unreachable after cutover`);
}
for (const file of runtimeJs.filter((candidate) => normalize(candidate).startsWith("scripts/apps/buildings/"))) {
  assert.ok(allJsImports(file).every((dependency) => !["scripts/apps/building-operation-executor.js", "scripts/data/store.js"].includes(normalize(dependency))),
    `${normalize(file)} must receive its write port by dependency injection`);
}

const manifestCssEntries = manifest.styles.map((file) => path.join(root, file));
const startupCss = reachable(manifestCssEntries, cssImports);
const lazyCss = [
  "styles/skyhold-secondary.css",
  "styles/skyhold-buildings-v74.css"
].map((file) => path.join(root, file));
for (const file of lazyCss) {
  assert.equal(startupCss.has(file), false, `${normalize(file)} must remain outside the manifest CSS graph`);
}

const jsPercent = Math.round((staticJs.size / runtimeJs.length) * 1000) / 10;
console.log(
  `Lazy boundary check passed: startup JS ${staticJs.size}/${runtimeJs.length} modules (${jsPercent}%, ${bytes(staticJs)} bytes); `
  + `startup CSS ${startupCss.size} files (${bytes(startupCss)} bytes); ${lazyModules.length} heavy windows remain lazy.`
);
