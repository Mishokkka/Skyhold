import { materialGroup } from "../../../core/material-groups.js";
import { resourceLabel } from "../../../core/resources.js";
import { canReadWorkTarget } from "../../../data/access-guard.js";
import { isAvailableProductionStorageRoom } from "../../../engines/production/building-queries.js";
import { previewNextCraftConsumption } from "../../../engines/production/craft.js";

const season = { spring: "Зарость I", summer: "Зарость II", autumn: "Ухудно I", winter: "Ухудно II" };
const seasons = (values = []) => values.map((key) => season[key]).join(", ");
const days = (qd) => Math.ceil(Math.max(0, qd) / 4);
export function formatRecipeFlow(recipe) {
  if (!recipe) return "";
  const fmt = (rows, sep = " + ") => (rows ?? []).map((row) => {
    const group = row.resourceGroup || row.resourceId?.match(/^group:(.+)$/)?.[1];
    return `${row.qty} ${materialGroup(group)?.label || resourceLabel({ resourceId: row.resourceId, name: row.name })}`;
  }).join(sep);
  const inputPart = fmt(recipe.inputs ?? []);
  const fuelRows = recipe.fuel ?? [];
  const fuelOr = recipe.fuelMode === "or" && fuelRows.length > 1;
  const fuelPart = fuelOr ? fmt(fuelRows, " или ") : fmt(fuelRows, " + ");
  const inputs = [inputPart, fuelPart ? (fuelOr && inputPart ? `(${fuelPart})` : fuelPart) : ""].filter(Boolean).join(" + ");
  const outputs = fmt(recipe.outputs ?? []);
  if (!outputs) return "";
  return inputs ? `${inputs} → ${outputs}` : `→ ${outputs}`;
}

export function batchView(holding, user, op, batch, index) {
  const recipe = batch.recipeSnapshot;
  const due = batch.finishedAtQd + (recipe.agingQd ?? 0);
  const remaining = due - (holding.gm?.calendaria?.lastQd ?? 0);
  const progress = batch.finishedAtQd == null ? "Подготовка: " + Number(batch.workQdDone.toFixed(2)) + " / " + recipe.workQdTotal + " QD"
    : remaining > 0 ? "Выдержка: готово через " + days(remaining) + " дн. (день " + days(due) + ")" : "Готово к выдаче на склад";
  const room = holding.buildings.list.find((row) => row.id === op.preferredRoomId && isAvailableProductionStorageRoom(holding, row, user));
  const destination = op.preferredRoomId === "outdoors" ? "Под открытым небом" : room?.name || "Автовыбор";
  return { id: batch.batchId, label: "Партия " + (index + 1), progress, destination, output: formatRecipeFlow({ outputs: recipe.outputs }) };
}

function herdReport({ holding, user, lastReport }, buildingId, target) {
  if (!lastReport || !target) return [];
  const totals = new Map();
  const visibleRoom = (roomId) => user.isGM || !roomId || roomId === "outdoors"
    || holding.buildings.list.some((room) => room.id === roomId && isAvailableProductionStorageRoom(holding, room, user));
  const recordOutput = (row) => {
    if (row.sourceId !== buildingId || row.functionId !== target.functionId || !canReadWorkTarget(holding, row, user)) return;
    if (!visibleRoom(row.roomId)) return;
    const item = totals.get(row.resourceId) ?? { label: resourceLabel(row.resourceId), produced: 0, spoiled: 0, storageSpoiled: 0 };
    item.produced += row.qty;
    totals.set(row.resourceId, item);
  };
  const period = lastReport.production?.periods?.at(-1) ?? lastReport.production;
  for (const row of period?.outputs ?? []) recordOutput(row);
  for (const row of lastReport.ledger ?? []) {
    if (row.status !== "expired" || !visibleRoom(row.roomId)) continue;
    const qty = Math.abs(row.qty || row.meta?.spoiledQty || 0);
    if (!qty) continue;
    if (row.sourceId || row.functionId) {
      if (row.sourceId !== buildingId || row.functionId !== target.functionId || !canReadWorkTarget(holding, row, user)) continue;
      const item = totals.get(row.resourceId) ?? { label: resourceLabel(row.resourceId), produced: 0, spoiled: 0, storageSpoiled: 0 };
      item.spoiled += qty;
      totals.set(row.resourceId, item);
    } else if (totals.has(row.resourceId)) {
      totals.get(row.resourceId).storageSpoiled += qty;
    }
  }
  return [...totals.values()].map((item) => ({
    ...item,
    hasAttributedSpoilage: item.spoiled > 0,
    net: item.spoiled > 0 ? item.produced - item.spoiled : null
  }));
}

function craftConsumptionHint(snapshot, op) {
  const recipe = op?.recipe;
  if (!snapshot?.holding || !recipe || !op.enabled || op.drainOnly || op.runLimit === 0) return "";
  const hasFuel = (recipe.fuel?.length ?? 0) > 0;
  const hasGroupedInput = (recipe.inputs ?? []).some((row) => row.resourceId?.startsWith("group:"));
  if (!hasFuel && !hasGroupedInput) return "";
  const preview = previewNextCraftConsumption(snapshot.holding, op, { user: snapshot.user });
  if (!preview.ok) return "На складе не хватает сырья или топлива для запуска новой партии.";
  const parts = [];
  if (hasFuel && preview.fuel.length) {
    parts.push(`Топливо следующей партии: ${preview.fuel.map((row) => `${row.qty} ${resourceLabel(row)}`).join(" + ")}`);
  }
  if (hasGroupedInput && preview.inputs.length) {
    parts.push(`Сырьё: ${preview.inputs.map((row) => `${row.qty} ${resourceLabel(row)}`).join(" + ")}`);
  }
  const usesHeatWood = (recipe.fuel ?? []).some((row) => row.resourceId === "group:heat.wood")
    && preview.fuel.some((row) => row.resourceId === "wood");
  if (usesHeatWood) {
    parts.push(snapshot.user?.isGM
      ? "чтобы зарезервировать древесину под стройку, включите «Без автотрат» для древесины в каталоге ресурсов"
      : "чтобы зарезервировать древесину под стройку, попросите ГМа включить «Без автотрат» для древесины в каталоге ресурсов");
  }
  return parts.length ? `${parts.join(" · ")}.` : "";
}

export function productionDetails(snapshot, building, op, target) {
  if (op.kind === "craft") {
    const recipe = op.recipe;
    const consumptionHint = craftConsumptionHint(snapshot, op);
    return { recipe: [formatRecipeFlow(recipe), "Партия — " + recipe.workQdTotal + " QD",
      recipe.agingQd && "Выдержка: " + days(recipe.agingQd) + " дн."].filter(Boolean).join(" · "),
      ...(consumptionHint ? { consumptionHint } : {}), draining: op.drainOnly };
  }
  if (op.kind === "agriculture") {
    const crop = op.crops.find((row) => row.id === op.cropId) ?? op.crops[0];
    if (!crop) return {};
    const total = op.phase === "growing" ? crop.growingQd : ["harvesting", "ready"].includes(op.phase) ? crop.harvestWorkQd : crop.sowingWorkQd;
    const left = Math.max(0, total - (op.phaseProgressQd ?? 0));
    const stageText = op.phase === "growing"
      ? `До следующего этапа: ${Number(left.toFixed(2))} QD · созреет через ${days(left)} дн.`
      : `Осталось труда: ${Number(left.toFixed(2))} QD (~${days(left)} чел.-дн.)`;
    return { field: ["Посев: " + seasons(crop.sowingSeasons), stageText].filter(Boolean).join(" · ") };
  }
  if (op.kind === "livestock") {
    const pasture = op.feedingMode !== "stored" && seasons(op.profile.grazingSeasons);
    const tendayCare = Number(op.profile.careWorkQdPerTenday) || ((Number(op.profile.careWorkQdPerDay) || 1) * 10);
    const careText = tendayCare < 10 ? ` · уход: ${tendayCare} QD/дес.` : "";
    return { feeding: (pasture ? "Бесплатный выпас: " + pasture + " · иначе стойловый корм" : "Стойловый корм") + careText,
      milk: op.milk !== false && Boolean(op.profile.milkPerHeadDay || op.profile.milkPerFullFlockDay),
      eggs: op.eggs !== false && Boolean(op.profile.eggPerHeadDay || op.profile.eggPerFullFlockDay), results: herdReport(snapshot, building.id, target) };
  }
  const effects = { income: "Доход", culture: "Досуг", defense: "Оборона", storage: "Склад", housing: "Жильё", medical: "Медицинская помощь" };
  return { service: [...new Set([target?.thresholdMode === "fixed" ? "Фиксированный" : "Календарный", "Порог: " + (target?.minQd ?? op.minQd) + " QD",
    ...(op.fulfillsFunctions ?? []).map((key) => effects[key]), building.service?.leisure?.kind && "Досуг", (building.control || building.service?.control) && "Контроль",
    op.revenueMode === "internal-demand" && "Сбыт", op.fixedIncomeCopper && "Доход: " + op.fixedIncomeCopper + " ММ/дес.",
    op.consumables?.length && "Расходники: " + op.consumables.map((row) => resourceLabel(row) + " × " + row.qty).join(", "),
    !target?.available ? "Нет допуска" : !target.compositionMet ? "Не выполнен обязательный состав специалистов" : target.idleReason || (target.allocatedQd ? "Работники назначены" : "Состав не назначен")].filter(Boolean))].join(" · ") };
}
