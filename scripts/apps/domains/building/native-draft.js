import { normalizeBuildingWorkerProfile, workerBackgroundGroupNames } from "../../../engines/workers/building-qualification.js";
import { materialGroup } from "../../../core/material-groups.js";
import { SOCIAL_BACKGROUND_OPTIONS } from "../../../generators/resident-rules.js";
import { TRAIT_DEFINITIONS } from "../../../generators/trait-definitions.js";
import { BUILDING_FIELD_POLICY } from "../building-commands/field-policy.js";
import { newLineRow } from "./line-editor.js";
import { parseBuildingFields } from "./edit-fields-v74.js";

const LEISURE_KEYS = ["functionId", "kind", "capacity", "qdPerCapacity", "minWorkers", "maxBonus"];
const MATERIAL_COST_KEYS = ["id", "resourceId", "resourceGroup", "name", "qty"];
const CONTENT_KEYS = ["id", "name", "qty", "capacity", "notes"];
const editedPathsByDraft = new WeakMap();

function trackEditedPath(draft, path) {
  let set = editedPathsByDraft.get(draft);
  if (!set) {
    set = new Set();
    editedPathsByDraft.set(draft, set);
  }
  set.add(path);
}

export function clearNativeEditedRoot(draft, root) {
  const set = draft ? editedPathsByDraft.get(draft) : null;
  if (!set) return;
  for (const path of set) if (path === root || path.startsWith(`${root}.`)) set.delete(path);
}

function pickDefined(source, keys) {
  if (!source || typeof source !== "object") return source;
  const result = {};
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) result[key] = source[key];
  }
  return result;
}

function newRow(kind, rows) {
  const rule = { attribute: "strength", minimum: 3 };
  if (kind === "rule") return rule;
  if (kind === "clause") return [rule];
  if (kind === "content") return { name: "", qty: 1, capacity: 0, notes: "" };
  if (kind === "resource") return { resourceId: "", qty: 1 };
  if (kind === "group") return { count: 1, group: workerBackgroundGroupNames()[0] };
  if (kind === "backgrounds") return { count: 1, backgrounds: [] };
  if (kind === "types") return { match: "РР*", percent: 25 };
  if (kind === "traits") return { match: TRAIT_DEFINITIONS[0]?.name ?? "", percent: 10 };
  if (kind === "modifierBackground") return { match: SOCIAL_BACKGROUND_OPTIONS[0] ?? "", percent: 10 };
  let suffix = rows.length + 1;
  while (rows.some((row) => row.id === `${kind}-${suffix}`)) suffix++;
  return newLineRow(kind, `${kind}-${suffix}`);
}

export function updateNativeDraft(source, draft, path, { add, remove, resource, value }) {
  const [root, ...parts] = path.split(".");
  const base = (key) => draft.has(key) ? draft.get(key) : source[key];
  if (root === "prerequisiteModes") {
    const modes = { ...base(root) };
    const id = parts.join(".");
    if (value === "built") delete modes[id];
    else modes[id] = value;
    draft.set(root, modes);
    return;
  }
  if (parts.some((key) => ["__proto__", "constructor", "prototype"].includes(key))) throw new TypeError("Недопустимое поле");
  let original = base(root);
  if (root === "operations") original ??= source.production?.operations;
  if (root === "workerProfile") original ??= normalizeBuildingWorkerProfile(null, source) ?? normalizeBuildingWorkerProfile({}, source);
  const record = { [root]: structuredClone(original) };
  const keys = [root, ...parts];
  const key = keys.pop();
  let parent = record;
  for (const part of keys) parent = parent[part] ??= {};
  if (add) {
    const rows = parent[key] ??= [];
    rows.push(newRow(add, rows));
  } else if (remove) {
    parent.splice(Number(key), 1);
    if (root === "workerProfile" && parts[0] === "admission" && parts[1] === "clauses" && parts.length === 4 && parent.length === 0) {
      record.workerProfile.admission.clauses.splice(Number(parts[2]), 1);
    }
  } else if (resource) {
    parent.resourceId = resource.id;
    if (!parts.includes("crops") || parts.includes("seeds")) parent.name = resource.label || resource.name || resource.id;
    if (root === "materialCosts") {
      if (resource.id.startsWith("group:")) parent.resourceGroup = resource.id.slice(6);
      else delete parent.resourceGroup;
    }
  } else if (root === "operations" && parts.length === 2 && key === "kind" && parent.kind !== value) {
    const { id, label, enabled, visibility, thresholdMode, finance } = parent;
    record.operations[parts[0]] = { ...newLineRow(value, id), label, enabled, visibility, thresholdMode, finance };
  } else {
    if (key === "speciesId" && value !== parent.speciesId) delete parent.profile;
    if (key === "revenueMode" && value !== "fixed") parent.fixedIncomeCopper = 0;
    if (key === "maxQd" && value == null) delete parent[key];
    else parent[key] = value;
  }
  if (root === "workerProfile" && ["suitableSelectors", "optimalSelectors"].includes(parts[0]) && !record.workerProfile.production) {
    record.workerProfile.production = { backgroundGroups: [], positiveTraits: [], negativeTraits: [] };
  }
  if (root === "operations" && parts[1] === "crops") {
    const op = record.operations[parts[0]];
    if (!op.crops.some(({ id }) => id === op.cropId)) op.cropId = op.crops[0]?.id;
  }
  trackEditedPath(draft, path);
  draft.set(root, record[root]);
  if (root === "requiredBuildingIds" || root === "requiredAnyBuildingIds") {
    const ids = new Set([...(base("requiredBuildingIds") ?? []), ...(base("requiredAnyBuildingIds") ?? [])]);
    draft.set("prerequisiteModes", Object.fromEntries(Object.entries(base("prerequisiteModes") ?? {}).filter(([id]) => ids.has(id))));
  }
}

export function nativeInput(control) {
  if (control.multiple) return { value: Array.from(control.selectedOptions, ({ value }) => value) };
  if (control.dataset.v74Group) {
    const group = materialGroup(control.value);
    return group ? { resource: { id: `group:${group.id}`, label: group.label } } : null;
  }
  const value = control.type === "checkbox" ? control.checked : control.value;
  const type = control.dataset.v74Type;
  const nullable = type === "nullableWhole" || type === "nullableNonnegative";
  if (control.type === "number") {
    if (value === "") return { value: nullable ? null : "" };
    if (!Number.isFinite(Number(value))) return { value };
  }
  return { value: parseBuildingFields([{ path: "field", type, value }]).field };
}

export function hasNativeCollection(draft) {
  return ["operations", "workerProfile", "materialCosts", "contents"].some((root) => draft?.has(root));
}

export function nativePatch(draft, blueprint, creating = false) {
  const patch = Object.fromEntries(draft ?? []);
  const edited = draft ? editedPathsByDraft.get(draft) : null;
  if (blueprint && (creating || patch.operations)) {
    patch.production = { version: 2, operations: patch.operations ?? [] };
    delete patch.operations;
  }
  const sections = BUILDING_FIELD_POLICY.gm.gmSections;
  for (const [sectionKey, fields] of Object.entries(sections)) {
    if (!Object.hasOwn(patch, sectionKey) || !patch[sectionKey] || typeof patch[sectionKey] !== "object") continue;
    if (sectionKey === "service") {
      const editedLeisure = edited ? [...edited].filter((p) => p.startsWith("service.leisure.")).map((p) => p.slice("service.leisure.".length)) : null;
      const keys = editedLeisure?.length ? LEISURE_KEYS.filter((k) => editedLeisure.includes(k)) : LEISURE_KEYS;
      patch.service = { leisure: pickDefined(patch.service.leisure, keys) };
    } else if (!blueprint || !creating) {
      const editedKeys = edited ? [...edited].filter((p) => p.startsWith(`${sectionKey}.`)).map((p) => p.slice(sectionKey.length + 1)) : null;
      const allowed = Object.keys(fields);
      const keys = editedKeys?.length ? allowed.filter((k) => editedKeys.includes(k)) : allowed;
      patch[sectionKey] = pickDefined(patch[sectionKey], keys);
    }
  }
  if (!blueprint) {
    if (Array.isArray(patch.materialCosts)) patch.materialCosts = patch.materialCosts.map((row) => pickDefined(row, MATERIAL_COST_KEYS));
    if (Array.isArray(patch.contents)) patch.contents = patch.contents.map((row) => pickDefined(row, CONTENT_KEYS));
  }
  return patch;
}
