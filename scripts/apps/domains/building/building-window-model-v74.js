import { canReadStorageRow, buildingProductionOperations, canReadWorkTarget, productionOperationFunctionId } from "../../../data/access-guard.js";
import { buildingProductionStatus, isAvailableProductionStorageRoom } from "../../../engines/production/building-queries.js";
import { availableResourceBatchInventory } from "../../../core/resource-batches.js";
import { liveLivestockResourceId, resourceLabel, storageResourceId } from "../../../core/resources.js";
import { livestockHasSlaughterYield, livestockHeadcount } from "../../../engines/economy/livestock.js";
import { livestockProfileForSpecies } from "../../../data/livestock.js";
import { inferBuildingSpecialKind, specialWindowLabel } from "../../../core/building-specials.js";
import { buildingFieldPolicy } from "../building-commands/field-policy.js";
import { batchView, productionDetails } from "./production-view-v74.js";
import { constructionView } from "./construction-view-v74.js";
import { defenseText, upkeep } from "./readiness-v74.js";
import { describeBuildingCardV74 } from "./card-model-v74.js";
import { buildingField, choices, describeInstanceFields } from "./edit-fields-v74.js";
import { editorTabs, nativeEditor } from "./native-editor.js";
import { presentBuildingActions } from "./tab-model-v74.js";

export const PRODUCTION_SECTIONS = Object.freeze({
  craft: "Рецепты и партии", agriculture: "Поле и урожай", livestock: "Стадо и уход", service: "Услуги и доход"
});
const modes = choices([["continuous", "Работает постоянно"], ["runLimit", "Сделать ещё N партий"],
  ["drainOnly", "Доделать начатые и остановиться"], ["paused", "На паузе"]]);
const craftMode = (op) => !op.enabled || (op.runLimit === 0 && !op.drainOnly) ? "paused"
  : op.drainOnly ? "drainOnly" : op.runLimit == null ? "continuous" : "runLimit";

export function visibleBuildingProduction(holding, building, user) {
  return buildingProductionOperations(building).filter((op) =>
    canReadWorkTarget(holding, { sourceId: building.id, functionId: productionOperationFunctionId(op), visibility: op.visibility }, user));
}

export function describeProductionSections(operations, map) {
  return Object.entries(PRODUCTION_SECTIONS).flatMap(([kind, title]) => {
    const rows = operations.filter((op) => op.kind === kind).map(map);
    return rows.length ? [{ kind, title, rows }] : [];
  });
}

function productionFields(holding, operation, user, policy) {
  return (policy?.operation[operation.kind] ?? []).flatMap((key) => {
    if (operation.kind === "craft" && ["enabled", "runLimit", "drainOnly"].includes(key)) return [];
    if (key === "orders") {
      const yieldsOnSlaughter = livestockHasSlaughterYield(operation.profile);
      return policy.livestockOrders
        .filter((order) => yieldsOnSlaughter || user?.isGM || !["slaughterQty", "slaughterBreedingMales"].includes(order))
        .map((order) => buildingField(`orders.${order}`, operation.orders[order], {
          hint: !yieldsOnSlaughter && order === "slaughterQty"
            ? "Этот вид не даёт мяса, шкур и жира (выбраковка требует подтверждения ГМа; для продажи используйте выпуск на склад)."
            : ""
        }));
    }
    if (key === "preferredRoomId") return [buildingField(key, operation.preferredRoomId, { options: choices([
      ["auto", "Автовыбор"],
      ["outdoors", "Под открытым небом"],
      ...(holding.buildings?.list ?? []).filter((row) => isAvailableProductionStorageRoom(holding, row, user))
        .map((row) => [row.id, row.name])
    ]) })];
    if (key === "cropId") return [buildingField(key, operation.cropId, { disabled: operation.phase !== "empty",
      options: choices(operation.crops.map((row) => [row.id, row.label || row.name || resourceLabel(row.resourceId) || "Культура"])) })];
    if (key === "recipeId") {
      const recipes = (operation.allowedRecipes ?? [operation.recipe]).filter((row) => row.id && (user?.isGM || row.visibility !== "gm"));
      return recipes.length ? [buildingField(key, operation.recipeId, { options: choices(recipes.map((row, index) => [row.id, row.name || `Рецепт ${index + 1}`])) })] : [];
    }
    return [buildingField(key, key === "useWorkerQualification" ? operation[key] !== false : operation[key])];
  });
}

const formatQd = (value) => Number((Number(value) || 0).toFixed(2));

function agriculturePhaseSummary(operation) {
  if (operation.kind !== "agriculture") return "";
  const crop = (operation.crops ?? []).find((row) => row.id === operation.cropId) ?? operation.crops?.[0];
  if (!crop) return "";
  const phase = operation.phase ?? "empty";
  if (phase === "sowing") return `Посев: ${formatQd(operation.phaseProgressQd)} / ${crop.sowingWorkQd} QD`;
  if (phase === "growing") return `Рост: ${formatQd(operation.phaseProgressQd)} / ${crop.growingQd} QD`;
  if (phase === "ready") return `Готово к уборке: 0 / ${crop.harvestWorkQd} QD (урожай ${operation.harvestTotalQty || crop.outputQty})`;
  if (phase === "harvesting") {
    const total = operation.harvestTotalQty || crop.outputQty;
    return `Уборка: ${formatQd(operation.phaseProgressQd)} / ${crop.harvestWorkQd} QD (собрано ${operation.harvestedQty ?? 0} из ${total})`;
  }
  return "Поле пусто";
}

function herdControls(holding, op, user, actions) {
  const { herd, profile, speciesId } = op;
  const count = livestockHeadcount(herd);
  const herdSummary = `${profile.label} · Взрослые: ${herd.adults} (производители: ${herd.breedingMales}) · Молодняк: ${count - herd.adults} · Готовая шерсть: ${herd.woolReady} · Вместимость: ${count}/${profile.capacity}`;
  const herdForms = [];
  const add = (action, fields, moving = false) => {
    const entry = actions.find((row) => row.action === action);
    if (!entry) return;
    fields.push(buildingField("adults", moving ? 0 : 1, { kind: "whole", label: "Взрослые" }),
      buildingField("breedingMales", 0, { kind: "whole", label: "Из них производители" }));
    if (moving) fields.push(buildingField("youngCount", 0, { kind: "whole", label: "Молодняк" }));
    herdForms.push({ ...entry, fields, formKey: `${action}:${op.id}` });
  };
  if (herd.adults && liveLivestockResourceId(speciesId)) add("releaseLivestock", []);
  if (!actions.some((row) => row.action !== "releaseLivestock")) return { herdSummary, herdForms };
  const stock = [...new Set([speciesId, ...(count ? [] : op.speciesOptions ?? [])])].flatMap((id) => {
    const resourceId = liveLivestockResourceId(id);
    const free = (id === speciesId ? profile : livestockProfileForSpecies(id)).capacity - count;
    if (!resourceId || free <= 0) return [];
    const qty = (holding.storage?.resources ?? []).filter((row) => storageResourceId(row) === resourceId && (row.roomId ?? row.storageRoomId ?? "outdoors") === "outdoors"
      && canReadStorageRow(holding, row, user))
      .flatMap((row) => availableResourceBatchInventory(row, holding)).reduce((sum, lot) => sum + lot.qty, 0);
    return qty ? [[id, `${resourceLabel(resourceId)} (доступно: ${Math.min(qty, free)})`]] : [];
  });
  if (stock.length) add("settleLivestock", [buildingField("speciesId", stock[0][0], { label: "Вид", options: choices(stock) })]);
  const destinations = [];
  if (count) for (const building of holding.buildings.list) {
    if (!canReadWorkTarget(holding, { sourceId: building.id, visibility: building.visibility }, user)
      || !buildingProductionStatus(holding, building).operational) continue;
    for (const other of visibleBuildingProduction(holding, building, user)) {
      if (other === op || other.kind !== "livestock" || !other.enabled) continue;
      const occupied = livestockHeadcount(other.herd);
      const same = other.speciesId === speciesId;
      if (!same && (occupied || !other.speciesOptions?.includes(speciesId))) continue;
      const free = (same ? other.profile : livestockProfileForSpecies(speciesId)).capacity - occupied;
      if (free > 0) destinations.push([JSON.stringify([building.id, other.id]), `${building.name} — ${other.speciesOptions?.length > 1 ? other.profile.label : other.label || other.profile.label} (мест: ${free})`]);
    }
  }
  if (destinations.length) add("transferLivestock", [buildingField("destination", destinations[0][0],
    { label: "Загон", options: choices(destinations) })], true);
  return { herdSummary, herdForms };
}

function productionRow(snapshot, building, operation, policy, target, bundleQd) {
  const { holding, user } = snapshot;
  const id = operation.id;
  const craft = operation.kind === "craft";
  const mode = craft && craftMode(operation);
  const modeUsesLimit = mode === "runLimit";
  const actionList = target?.actions ?? [];
  const handles = new Set(actionList.map(({ action }) => action));
  const batches = craft ? operation.activeBatches.map((batch, index) => ({
    ...batchView(holding, user, operation, batch, index), canCancel: handles.has("cancelCraftBatch") })) : [];
  const harvestQd = target?.nextDeadline?.kind === "harvest"
    ? target.nextDeadline.qd - (holding.gm?.calendaria?.lastQd ?? 0) : null;
  return {
    id, title: operation.speciesOptions?.length > 1 ? operation.profile.label : target?.label || PRODUCTION_SECTIONS[operation.kind], target, batches,
    ...productionDetails(snapshot, building, operation, target),
    phaseSummary: agriculturePhaseSummary(operation),
    ...(operation.kind === "livestock" ? herdControls(holding, operation, user, presentBuildingActions(actionList)) : {}),
    fields: productionFields(holding, operation, user, policy), formKey: `settings:${id}`, modeKey: `mode:${id}`,
    mode: craft && handles.has("setCraftMode")
      ? [buildingField("mode", mode, { label: "Режим работы", options: modes }),
        { ...buildingField("runLimit", operation.runLimit || 1, { kind: "whole", label: "Сколько ещё партий", disabled: !modeUsesLimit }),
          hidden: !modeUsesLimit }] : null,
    actions: presentBuildingActions(actionList.filter(({ action }) => action === "startSowing" || action === "cancelAllCraftBatches")),
    canDrain: batches.length > 0 && handles.has("setCraftMode") && mode !== "drainOnly",
    harvestWarning: harvestQd !== null && harvestQd < bundleQd
      ? `Окно уборки закроется через ${Math.max(0, harvestQd)} QD, до конца расчёта на ${bundleQd} QD.` : ""
  };
}

export function describeBuildingWindowV74(snapshot, buildingId, tab = "overview", draft) {
  const { holding, user, workTargets, lastReport, bundleQd = 80 } = snapshot;
  const building = holding?.buildings?.list?.find((row) => row.id === buildingId);
  const card = describeBuildingCardV74(holding, building, user, { workTargets, lastReport });
  if (!card) return { unavailable: true };
  const policy = buildingFieldPolicy(holding, user);
  const operations = visibleBuildingProduction(holding, building, user);
  const targets = new Map(card.targets.map((target) => [target.functionId, target]));
  const allowedTabs = [["overview", "Основное"]];
  if (user.isGM || card.project || card.lifecycle !== "active" || card.condition !== "intact") allowedTabs.push(["construction", "Строительство"]);
  allowedTabs.push(["production", "Производство"]);
  allowedTabs.push(...editorTabs(snapshot, building));
  const selected = allowedTabs.some(([id]) => id === tab) ? tab : "overview";
  if (selected === "overview") {
    card.targets = card.acceptsWorkers ? card.targets.map((row) => row.idleReason === card.idleReason ? { ...row, idleReason: "" } : row) : [];
  }
  const fields = describeInstanceFields(building, policy, { holding, user });
  const separate = (path) => fields.flatMap((group) => group.fields).filter((field) => field.path === path);
  const actions = presentBuildingActions(card.actions);
  const uniqueKind = inferBuildingSpecialKind(building);
  const roll = actions.filter((entry) => entry.action === "roll");
  if (policy && card.project && !roll.length) roll.push({ label: "Бросок стройбригады", disabledReason: "Сначала назначьте бригаду" });
  return {
    construction: selected === "construction" ? constructionView(snapshot, building, card) : null,
    isGM: user.isGM, showCrew: Boolean(policy && card.project && ["overview", "construction"].includes(selected)),
    crewFields: card.project ? separate("constructionCrewId") : [], overtimeFields: separate("overtimeAllowed"),
    instanceGroups: fields.map((group) => ({ ...group, fields: group.fields.filter((field) => !["constructionCrewId", "overtimeAllowed"].includes(field.path)) })),
    baseCost: upkeep(building.baseUpkeepMonthlyCopper), operatingCost: upkeep(building.operatingUpkeepMonthlyCopper),
    canAudio: Boolean(policy?.gmInstance), roll, constructionActions: actions.filter((entry) => ["cancel", "startRepair"].includes(entry.action)),
    card, name: card.name, icon: building.icon || "fa-solid fa-house", img: building.img, notes: building.notes, description: defenseText(building.description),
    tabs: allowedTabs.map(([id, label]) => ({ id, label, selected: selected === id })), tab: selected,
    overview: selected === "overview", production: selected === "production", rules: selected === "rules",
    sections: describeProductionSections(operations, (op) =>
      productionRow(snapshot, building, op, policy, targets.get(productionOperationFunctionId(op)), bundleQd)),
    native: nativeEditor(snapshot, building, selected, draft),
    fields, editType: policy?.gmInstance ? "gm-building-modify" : "instance-edit",
    repairHint: !user?.isGM && building.lifecycle === "active" && building.condition !== "intact" && !building.repair?.active,
    canDescribe: Boolean(policy && !policy.gmInstance), uniqueKind, uniqueLabel: specialWindowLabel(uniqueKind, building.templateId),
    actions: actions.filter((entry) => entry.action !== "roll"),
    canDiscardHerd: operations.some((op) => op.kind === "livestock" && (op.herd.adults || op.herd.young.length)),
    crewId: card.actions.some(({ action }) => action === "roll") ? building.constructionCrewId : undefined
  };
}
