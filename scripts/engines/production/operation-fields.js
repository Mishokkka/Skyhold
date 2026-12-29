export function text(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Invalid ${field}`);
  return value.trim();
}

export function whole(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError(`Invalid ${field}`);
  return value;
}

export function choice(value, options, field) {
  if (!options.includes(value)) throw new TypeError(`Invalid ${field}`);
  return value;
}

export function list(value, field) {
  if (!Array.isArray(value)) throw new TypeError(`Invalid ${field}`);
  return value;
}

export function ingredient(row) {
  const resourceId = text(row?.resourceId, "resourceId");
  const name = resourceId === "custom" || row.name ? text(row.name, "resource name") : "";
  return { resourceId, qty: whole(row.qty, "qty", 1), ...(name ? { name } : {}) };
}

export function operationFields(raw, kind) {
  if (raw?.kind !== kind) throw new TypeError(`Invalid ${kind} kind`);
  const fields = normalizedOperationCopy(raw, kind);
  return { ...fields, id: text(raw.id, `${kind}.id`),
    enabled: choice(raw.enabled ?? true, [true, false], "enabled"),
    visibility: choice(raw.visibility ?? "public", ["public", "gm"], "visibility") };
}

export function normalizedOperationCopy(raw, kind) {
  const fields = structuredClone(raw);
  if (Object.hasOwn(fields, "moraleYieldRemainder")) {
    const entries = Object.entries(fields.moraleYieldRemainder ?? {}).filter(([key, units]) =>
      key && !["__proto__", "constructor", "prototype"].includes(key) && Number.isSafeInteger(units) && units !== 0 && Math.abs(units) < 100);
    if ((kind === "agriculture" || kind === "livestock") && entries.length) fields.moraleYieldRemainder = Object.fromEntries(entries);
    else delete fields.moraleYieldRemainder;
  }
  return fields;
}
