import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Linter } from "eslint";

const root = path.resolve(import.meta.dirname, "../..");
const productionRoot = path.join(root, "scripts");
const VALID_LITERAL_SCOPES = new Set(["holdings", "catalog", "both"]);
const CONSTANT_SCOPE_VALUES = new Map([
  ["HOLDINGS", "holdings"],
  ["CATALOG", "catalog"],
  ["BOTH", "both"]
]);

function productionJavaScriptFiles(directory = productionRoot) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const absolute = path.join(directory, entry);
    if (absolute === path.join(productionRoot, "dev")) continue;
    if (statSync(absolute).isDirectory()) files.push(...productionJavaScriptFiles(absolute));
    else if (absolute.endsWith(".js")) files.push(absolute);
  }
  return files;
}

function isSkyholdTransaction(node, file = "") {
  if (node?.type !== "CallExpression"
    || node.callee?.type !== "MemberExpression"
    || node.callee.computed === true
    || node.callee.property?.name !== "transaction") {
    return false;
  }
  if (node.callee.object?.type === "Identifier" && node.callee.object.name === "SkyholdData") return true;
  return file === "scripts/data/store.js" && node.callee.object?.type === "ThisExpression";
}

function resolveScopeValues(node) {
  if (node?.type === "Literal" && VALID_LITERAL_SCOPES.has(node.value)) return new Set([node.value]);
  if (node?.type === "MemberExpression" && node.computed !== true && node.object?.name === "COMMIT_SCOPES") {
    const mapped = CONSTANT_SCOPE_VALUES.get(node.property?.name);
    if (mapped) return new Set([mapped]);
  }
  if (node?.type === "ConditionalExpression") {
    const consequent = resolveScopeValues(node.consequent);
    const alternate = resolveScopeValues(node.alternate);
    if (consequent && alternate) return new Set([...consequent, ...alternate]);
  }
  return null;
}

function extractEqualityPredicate(node) {
  if (node?.type !== "BinaryExpression" || !["===", "!=="].includes(node.operator)) return null;
  if (node.left?.type === "Identifier" && node.right?.type === "Literal") {
    return { operator: node.operator, identifier: node.left.name, literal: node.right.value };
  }
  if (node.right?.type === "Identifier" && node.left?.type === "Literal") {
    return { operator: node.operator, identifier: node.right.name, literal: node.left.value };
  }
  return null;
}

function extractConditionalDescriptor(node) {
  if (node?.type !== "ConditionalExpression") return null;
  const consequent = resolveScopeValues(node.consequent);
  const alternate = resolveScopeValues(node.alternate);
  if (!consequent || !alternate) return null;
  return {
    test: extractEqualityPredicate(node.test),
    consequent: [...consequent].sort(),
    alternate: [...alternate].sort()
  };
}

function objectProperty(optionsNode, name) {
  if (optionsNode?.type !== "ObjectExpression") return null;
  return optionsNode.properties.find((property) => property?.type === "Property"
    && property.computed !== true
    && (property.key?.name === name || property.key?.value === name)) ?? null;
}

function extractReasonDescriptor(optionsNode) {
  const value = objectProperty(optionsNode, "reason")?.value;
  if (value?.type === "Literal" && typeof value.value === "string") return { exact: value.value, prefix: value.value };
  if (value?.type === "TemplateLiteral" && value.quasis.length) {
    const prefix = value.quasis[0]?.value?.cooked ?? "";
    return { exact: value.expressions.length === 0 ? prefix : "", prefix };
  }
  return { exact: "", prefix: "" };
}

export function checkTransactionScopeCharacterization() {
  const linter = new Linter({ configType: "flat" });
  const callsites = [];
  let activeFile = "";
  const explicitTransactionScopeRule = (context) => ({
    CallExpression(node) {
      if (!isSkyholdTransaction(node, activeFile)) return;
      const property = objectProperty(node.arguments[1], "scope");
      if (!property) {
        context.report({ node, message: "SkyholdData.transaction must declare an explicit storage scope." });
        return;
      }
      const scopes = resolveScopeValues(property.value);
      if (!scopes) {
        context.report({ node: property.value, message: "Transaction scope must resolve locally to holdings, catalog, or both." });
        return;
      }
      callsites.push({
        file: activeFile,
        reason: extractReasonDescriptor(node.arguments[1]),
        scopes: [...scopes].sort(),
        conditional: extractConditionalDescriptor(property.value)
      });
    }
  });
  const config = [{
    languageOptions: { ecmaVersion: "latest", sourceType: "module" },
    plugins: {
      skyhold: {
        rules: { "explicit-transaction-scope": { create: explicitTransactionScopeRule } }
      }
    },
    rules: { "skyhold/explicit-transaction-scope": "error" }
  }];
  const failures = [];

  for (const file of productionJavaScriptFiles()) {
    activeFile = path.relative(root, file).replaceAll(path.sep, "/");
    const source = readFileSync(file, "utf8");
    const messages = linter.verify(source, config, { filename: file });
    for (const message of messages) {
      failures.push(`${activeFile}:${message.line}:${message.column} ${message.message}`);
    }
  }

  const transactionCount = callsites.length;
  assert.ok(transactionCount > 0, "transaction scope inventory must cover production callsites");
  assert.deepEqual(failures, [], `every direct SkyholdData transaction needs an explicit, locally auditable scope:\n${failures.join("\n")}`);

  const findCallsite = (file, predicate) => callsites.find((entry) => entry.file === file && predicate(entry));
  assert.ok(
    findCallsite("scripts/apps/editors/content-pack-importer.js", (entry) => entry.reason.prefix === "content-pack:" && entry.scopes.join(",") === "both"),
    "content-pack import must retain both-partition scope"
  );
  assert.ok(
    findCallsite("scripts/data/holding-service.js", (entry) => entry.reason.exact === "holding-service:update-data" && entry.scopes.join(",") === "both"),
    "generic HoldingService updates must retain both-partition scope"
  );
  assert.ok(
    findCallsite("scripts/data/store.js", (entry) => entry.reason.exact === "import-laputa" && entry.scopes.join(",") === "both"),
    "Laputa import must retain both-partition scope"
  );
  assert.ok(
    findCallsite("scripts/apps/editors/country-hub-app.js", (entry) => entry.reason.exact === "region-catalog:delete" && entry.scopes.join(",") === "both"),
    "region deletion must retain both-partition scope because it rewrites holding references"
  );
  assert.ok(
    findCallsite("scripts/apps/editors/country-hub-app.js", (entry) => {
      if (entry.reason.prefix !== "region-catalog:" || !entry.conditional?.test) return false;
      const { test, consequent, alternate } = entry.conditional;
      if (test.identifier !== "key" || test.literal !== "value") return false;
      return test.operator === "==="
        ? consequent.join(",") === "both" && alternate.join(",") === "catalog"
        : consequent.join(",") === "catalog" && alternate.join(",") === "both";
    }),
    "region id changes (key === 'value') must map strictly to both-partition scope and other fields to catalog"
  );

  return { transactionCount };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = checkTransactionScopeCharacterization();
  console.log(`FBL Skyhold transaction scope characterization passed (${result.transactionCount} direct transactions).`);
}
