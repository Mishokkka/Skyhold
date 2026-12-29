const POLITICS_EFFECTS = Symbol("fbl-skyhold-politics-effects");
let currentEffectsResolver = null;
const resolving = new WeakSet();

/** The application supplies the current context; pure consumers stay independent. */
export function setPoliticsRuntimeEffectsResolver(resolver = null) {
  currentEffectsResolver = typeof resolver === "function" ? resolver : null;
}

/** Preview-only state on the mutable tenday draft; symbols are not serialized. */
export function setPoliticsRuntimeEffects(holding, effects = null) {
  if (holding && typeof holding === "object") holding[POLITICS_EFFECTS] = effects;
}

export function politicsRuntimeEffects(holding) {
  if (!holding || typeof holding !== "object") return null;
  if (holding[POLITICS_EFFECTS]) return holding[POLITICS_EFFECTS];
  if (!currentEffectsResolver || resolving.has(holding)) return null;
  resolving.add(holding);
  try { return currentEffectsResolver(holding); }
  finally { resolving.delete(holding); }
}
