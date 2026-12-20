import { normalizeThresholdMode } from "../../data/labor-budget.js";
import { canonicalFunctionProviders } from "./building-queries.js";
import { normalizeAgricultureOperation } from "./agriculture-normalizer.js";
import { normalizeCraftOperation } from "./craft-normalizer.js";
import { normalizeLivestockOperation } from "./livestock-normalizer.js";
import { list, whole } from "./operation-fields.js";
import { normalizeServiceOperation } from "./service-normalizer.js";

const normalizers = new Map(Object.entries({ craft: normalizeCraftOperation, agriculture: normalizeAgricultureOperation,
  livestock: normalizeLivestockOperation, service: normalizeServiceOperation }));

export function normalizeBuildingProduction(building) {
  if (building.production?.version !== 2) throw new TypeError("Требуется production.version: 2");
  const operations = list(building.production.operations, "production.operations").map((raw) => {
    const normalize = normalizers.get(raw?.kind);
    if (!normalize) throw new TypeError("Неизвестный вид операции");
    const op = normalize(raw);
    if (raw.thresholdMode !== undefined) op.thresholdMode = normalizeThresholdMode(raw.thresholdMode, building.activation?.thresholdMode);
    const finance = op.finance ?? {};
    if (typeof finance !== "object" || Array.isArray(finance)) throw new TypeError("Invalid finance");
    for (const field of ["dailyRateCopper", "operatingUpkeepCopper"]) if (finance[field] !== undefined) whole(finance[field], field);
    for (const field of ["minQd", "maxQd"]) if (op[field] !== undefined) whole(op[field], field);
    return op;
  });
  if (new Set(operations.map((op) => op.id)).size !== operations.length) throw new TypeError("Повторяющийся ID операции");
  const production = { version: 2, operations };
  canonicalFunctionProviders({ ...building, production });
  return production;
}
