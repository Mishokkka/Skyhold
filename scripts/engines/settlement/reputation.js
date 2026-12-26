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
 * Dead, GM-only hidden, and ship-bound (away or resting on ship) residents do not inflate the tier.
 */
export function populationReputationBonus(holding = {}) {
  const people = Array.isArray(holding?.people?.list) ? holding.people.list : [];
  const livingCount = people.filter((person) => person && person.visibility !== "gm" && isResidentInPopulation(person, holding)).length;
  const tier = POPULATION_REPUTATION_TIERS.find((row) => livingCount >= row.minPopulation)
    ?? POPULATION_REPUTATION_TIERS[POPULATION_REPUTATION_TIERS.length - 1];
  return {
    livingCount,
    bonus: tier.bonus,
    tierLabel: tier.label
  };
}
