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
  return { ...structuredClone(raw), id: text(raw.id, `${kind}.id`),
    enabled: choice(raw.enabled ?? true, [true, false], "enabled"),
    visibility: choice(raw.visibility ?? "public", ["public", "gm"], "visibility") };
}
