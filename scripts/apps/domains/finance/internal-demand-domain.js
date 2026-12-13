import { settlementHungerFactor } from "../../../engines/economy/hunger.js";
import { normalizeInternalDemandConfig } from "../../../data/economy/internal-demand.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";

function finite(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, finite(value, min)));
}

export const FinanceInternalDemandDomain = {
_internalDemandConfig(holding = {}) {
  return normalizeInternalDemandConfig(holding?.gm?.economy?.internalDemand);
},

_internalDemandSatisfactionFactor(holding, config = this._internalDemandConfig(holding)) {
  let satisfaction = config.satisfactionOverrideFactor;
  if (satisfaction === null) {
    const living = (holding?.people?.list ?? []).filter((person) => person && isResidentInPopulation(person, holding));
    if (!living.length) satisfaction = 1;
    else {
      const total = living.reduce((sum, person) => {
        const calculated = this._calculatePersonMorale?.(person, holding);
        return sum + finite(calculated?.total ?? person?.moraleDelta, 0);
      }, 0);
      const average = total / living.length;
      satisfaction = clamp(1 + average / config.moraleScale, config.minimumSatisfactionFactor, config.maximumSatisfactionFactor);
    }
  }
  return clamp(satisfaction * settlementHungerFactor(holding), 0, config.maximumSatisfactionFactor);
}
};
