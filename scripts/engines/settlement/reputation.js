import { readableWorkHolding } from "../../data/access-guard.js";
import { isResidentInPopulation } from "../../data/resident-presence.js";

export const POPULATION_REPUTATION_TIERS = Object.freeze([
  Object.freeze({ minPopulation: 180, bonus: 4, label: "Город" }),
  Object.freeze({ minPopulation: 110, bonus: 3, label: "Городок" }),
  Object.freeze({ minPopulation: 60, bonus: 2, label: "Посёлок" }),
  Object.freeze({ minPopulation: 25, bonus: 1, label: "Поселение" }),
  Object.freeze({ minPopulation: 0, bonus: 0, label: "Хутор" })
]);

/**
 * Compute stepped reputation bonus from living public in-settlement resident count (capped at +4).
 * Uses a public work projection so GM and players always compute the identical tier even when
 * a resting ship crew member has work allocations only in a GM-only hidden building.
 */
export function populationReputationBonus(holding = {}) {
  const scoped = holding && typeof holding === "object"
    ? readableWorkHolding({ ...holding, visibility: "public" }, { isGM: false })
    : {};
  const people = Array.isArray(scoped?.people?.list) ? scoped.people.list : [];
  const livingCount = people.filter((person) => person && person.visibility !== "gm" && isResidentInPopulation(person, scoped)).length;
  const tier = POPULATION_REPUTATION_TIERS.find((row) => livingCount >= row.minPopulation)
    ?? POPULATION_REPUTATION_TIERS[POPULATION_REPUTATION_TIERS.length - 1];
  return {
    livingCount,
    bonus: tier.bonus,
    tierLabel: tier.label
  };
}
