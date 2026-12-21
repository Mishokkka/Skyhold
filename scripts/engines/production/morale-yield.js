import { isResidentInPopulation } from "../../data/resident-presence.js";
import { moraleState } from "../settlement/morale-scale.js";

export function frozenYieldPercent(holding) {
  const raw = holding.gm?.moraleSnapshot?.rawMorale;
  if (!raw || !holding.people?.list?.some((person) => isResidentInPopulation(person, holding))) return 0;
  return moraleState(raw).yieldPercent ?? 0;
}

export function applyMoraleYield(holding, operation, key, quantity) {
  const percent = frozenYieldPercent(holding);
  if (!percent || !quantity) return quantity;
  const remainder = operation.moraleYieldRemainder ??= {};
  const units = quantity * percent + (Object.hasOwn(remainder, key) ? remainder[key] : 0);
  const adjustment = Math.trunc(units / 100);
  if (units % 100) remainder[key] = units % 100;
  else {
    delete remainder[key];
    if (!Object.keys(remainder).length) delete operation.moraleYieldRemainder;
  }
  return Math.max(0, quantity + adjustment);
}
