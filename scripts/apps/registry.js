import { requestApplicationRender } from "./common/render-scheduler.js";
import { hasActiveProtectedSkyholdWindow } from "./common/window-focus-keeper.js";
import { politicsDecisionContext } from "./politics-decision-context.js";
import { politicsEffects, politicsPeriodIndex } from "../engines/politics/rules.js";
import { setPoliticsRuntimeEffectsResolver } from "../engines/politics/runtime-effects.js";

let SkyholdAppClass = null;
let calculationOwner = null;

export function registerSkyholdAppClass(cls) {
  SkyholdAppClass = cls;
  if (!cls) {
    calculationOwner = null;
    setPoliticsRuntimeEffectsResolver(null);
    return;
  }
  calculationOwner = Object.create(cls.prototype);
  setPoliticsRuntimeEffectsResolver((holding) => politicsEffects(holding, {
    ...politicsDecisionContext(holding, cls.instance ?? calculationOwner),
    periodIndex: politicsPeriodIndex(holding?.gm?.calendaria?.lastQd)
  }));
}

export function getSkyholdAppClass() {
  return SkyholdAppClass;
}

export function getSkyholdManager() {
  return SkyholdAppClass?.instance ?? null;
}

export function getSkyholdDomainOwner() {
  return SkyholdAppClass?.instance ?? calculationOwner;
}

export function requestSkyholdAppRender(options = {}) {
  const app = SkyholdAppClass?.instance ?? null;
  if (!app?.rendered) return null;
  if (options.deferForActiveWindow !== false && hasActiveProtectedSkyholdWindow({ recentMs: 5000 })) {
    app._pendingExternalRerender = true;
    return null;
  }
  const renderOptions = { force: false, focus: false, ...options };
  return requestApplicationRender(app, renderOptions);
}
