import { startBuildingRepair } from "../../../core/building-state.js";
import { canReadResident, canReadWorkTarget } from "../../../data/access-guard.js";
import { CONSTRUCTION_CENTER_TEMPLATE_ID, buildingRequiresConstructionCenter } from "../../../data/building-development-tree.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { canonicalSignatureV1 } from "../../../data/sha256.js";
import { appendStorageLogEntries } from "../../../data/storage-log.js";
import { toNumber } from "../../../data/utils.js";
import { BUILDING_CATALOG_V74 } from "../../../data/v74/building-catalog.js";
import { resourceLabel } from "../../../core/resources.js";
import { buildingConstructionPrerequisitesMet } from "../../../engines/economy/building-service.js";
import { applyConstructionCancellation, planConstructionCancellation } from "../../../engines/economy/construction-stages.js";
import { buildingProductionStatus } from "../../../engines/production/building-queries.js";
import { constructionDependenciesV74, constructionDebitLog } from "../../../engines/production/construction.js";
import { normalizeBuildingProduction } from "../../../engines/production/operations.js";
import { storeProductionOutput } from "../../../engines/production/storage.js";
import { traitBadges } from "../../../generators/trait-definitions.js";
import { confirmation, exactFields, reject, requireBuilding, requireTarget, unavailable } from "./contract.js";
import { demolitionCommand } from "./demolition.js";

const developmentKeys = ["food", "technology", "culture", "war"];

function prerequisitesMet(holding, template) {
  const operational = holding.buildings.list.filter((building) => buildingProductionStatus(holding, building).operational);
  const has = (id) => operational.some((building) => [building.id, building.templateId, building.name].includes(id));
  const required = (template.requiredBuildingIds ?? []).filter(Boolean);
  const alternatives = (template.requiredAnyBuildingIds ?? []).filter(Boolean);
  if (!required.every(has) || (alternatives.length && !alternatives.some(has))
    || (buildingRequiresConstructionCenter(template) && !has(CONSTRUCTION_CENTER_TEMPLATE_ID))
    || !buildingConstructionPrerequisitesMet(holding, template)) return false;
  const seen = new Set();
  const totals = Object.fromEntries(developmentKeys.map((key) => [key, toNumber(holding.gm?.modifiers?.[key])]));
  for (const building of operational) {
    if (!developmentKeys.some((key) => toNumber(building.bonuses?.[key]))) continue;
    const key = String(building.templateId || building.name || building.id).toLowerCase();
    if (seen.has(key) && building.repeatSettlementEffects !== true) continue;
    seen.add(key);
    for (const field of developmentKeys) totals[field] += toNumber(building.bonuses?.[field]);
  }
  return developmentKeys.every((key) => totals[key] >= toNumber(template.requirements?.[key]));
}

function planConstruction({ command, holding, draft, user }) {
  if (command.buildingId) reject("Для нового проекта выберите чертёж, а не здание.");
  const { templateId } = exactFields(command.args, ["templateId"]);
  const catalog = draft.catalog?.buildings ?? BUILDING_CATALOG_V74;
  const template = catalog.find((row) => row.id === templateId && row.production?.version === 2);
  if (!template || template.unlocked === false || (!user.isGM && (template.visibility === "gm" || template.gmOnly === true))) unavailable();
  const visible = user.isGM ? holding : { ...holding, buildings: { ...holding.buildings,
    list: holding.buildings.list.filter((row) => canReadWorkTarget(holding, { sourceId: row.id }, user)) } };
  const allowed = prerequisitesMet(holding, template);
  if (!user.isGM && allowed !== prerequisitesMet(visible, template)) unavailable();
  if (!allowed) reject("Пока не выполнены требования чертежа.", COMMAND_ERROR.CONFLICT);
  const id = `b-${command.operationId}`;
  if (holding.buildings.list.some((row) => row.id === id)) reject("ID проекта уже использован.", COMMAND_ERROR.CONFLICT);
  const building = { ...structuredClone(template), id, templateId, visibility: template.visibility ?? "public",
    lifecycle: "planned", condition: "intact", status: "Проект", constructionStatus: "planned", built: false,
    buildProgress: 0, constructionCrewId: "", repair: { active: false, fromCondition: "intact", progress: 0, target: 0, startedAt: "" } };
  building.production = normalizeBuildingProduction(building);
  holding.buildings.list.push(building);
  return { buildingId: id };
}

export function constructionRefundName(row, resources = []) {
  const name = String(row.name ?? "").trim();
  if (name && name !== row.resourceId) return row.name;
  const entry = resources.find((resource) => resource.id === row.resourceId);
  return entry?.name || entry?.label || resourceLabel(row.resourceId);
}

function cancelConstruction(context) {
  const { command, holding, building, user } = context;
  exactFields(command.args, []);
  const plan = planConstructionCancellation({ holding, building, operationId: command.operationId });
  if (!plan.ok || plan.replay) reject("Этот проект нельзя отменить.", COMMAND_ERROR.CONFLICT);
  for (const row of plan.refund) row.name = constructionRefundName(row, context.draft?.catalog?.resources);
  const demolition = (options) => demolitionCommand({ ...context, command: { ...command, action: "demolish", args: {}, ...options } });
  const removal = demolition({ preview: true, token: undefined });
  if (removal.preview.requiresHerdDecision) reject("Сначала решите, что делать со стадом.");
  const previewDraft = structuredClone(holding);
  const targets = [];
  const refund = (owner, resource, amount) => {
    if (resource.roomId) requireTarget(owner, user, resource.roomId);
    const placed = storeProductionOutput(owner, resource, amount);
    for (const row of placed) {
      requireTarget(owner, user, row.roomId);
      if (row.roomId && ![building.id, "outdoors"].includes(row.roomId)) targets.push({ sourceId: row.roomId });
    }
    return placed;
  };
  const placements = plan.refund.flatMap((resource) => refund(previewDraft, resource, resource.qty).map((row) => ({
    ...row, resourceId: resource.resourceId, name: resource.name,
    roomLabel: row.roomId === "outdoors" ? "Под открытым небом" : holding.buildings.list.find((room) => room.id === row.roomId)?.name
  })));
  const preview = { ...removal.preview, progress: plan.progress, refund: plan.refund, placements };
  const prompt = confirmation(command, preview, { token: canonicalSignatureV1([removal.token, plan.stateKey, plan.lifecycleKey, placements]) });
  if (prompt) return prompt;
  const applied = applyConstructionCancellation({ holding, building, plan, dependencies: { addStorageWithOverflow: refund } });
  if (!applied.ok) reject(applied.message, COMMAND_ERROR.CONFLICT);
  appendStorageLogEntries(holding, applied.placements.map((row) => ({ ...row, sourceId: building.id,
    visibility: building.visibility === "gm" ? "gm" : "public", kind: "construction-refund", operationId: command.operationId })));
  const updated = demolition({ preview: true, token: undefined });
  const removed = demolition({ preview: false, confirmed: true, token: updated.token });
  return { ...removed, targets: [...removed.targets, ...targets], result: { refund: plan.refund } };
}

function builderRerollMonthKey(holding = {}, now = () => new Date()) {
  const key = String(holding?.gm?.calendaria?.lastDateKey ?? "").trim();
  const match = key.match(/^(-?\d+)\D+(\d+)/);
  if (match) return `${match[1]}-${match[2]}`;
  const date = now();
  return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}`;
}

function applyBuilderReroll({ holding, crew, dicePool, firstRolls, rollDice, now = () => new Date() }) {
  const leader = crew?.leader ?? null;
  const hasBuilder = leader && traitBadges(leader?.traitsText ?? leader?.traits)
    .some((trait) => String(trait?.name ?? "").trim().toLowerCase() === "builder");
  if (!hasBuilder) return { rolls: firstRolls, used: false, note: "" };
  const rawCrew = (holding?.constructionCrews ?? []).find((item) => String(item?.id ?? "") === String(crew?.id ?? "")) ?? null;
  if (!rawCrew) return { rolls: firstRolls, used: false, note: "" };
  const monthKey = builderRerollMonthKey(holding, now);
  if (String(rawCrew.builderRerollMonth ?? "") === monthKey) {
    return { rolls: firstRolls, used: false, note: `Builder уже использован в этом месяце (${monthKey}).` };
  }
  const secondRolls = rollDice(Math.max(1, dicePool));
  const firstSuccesses = firstRolls.filter((value) => value >= 6).length;
  const secondSuccesses = secondRolls.filter((value) => value >= 6).length;
  rawCrew.builderRerollMonth = monthKey;
  rawCrew.builderRerollLastLeaderId = String(leader.id ?? "");
  rawCrew.builderRerollLastAt = now().toISOString();
  if (secondSuccesses > firstSuccesses) {
    return {
      rolls: secondRolls, used: true,
      note: `Builder: ${leader.name || "лидер"} перебросил кубы строительства за ${monthKey}. Было ${firstSuccesses}, стало ${secondSuccesses}.`
    };
  }
  return {
    rolls: firstRolls, used: true,
    note: `Builder: ${leader.name || "лидер"} перебросил кубы строительства за ${monthKey}, но оставлен первый результат (${firstSuccesses} против ${secondSuccesses}).`
  };
}

function rollConstruction({ command, holding, building, user, rollDice, now }) {
  const { crewId } = exactFields(command.args, ["crewId"]);
  const state = buildingProductionStatus(holding, building);
  if (typeof crewId !== "string" || building.constructionCrewId !== crewId
    || (!state.repairActive && !["planned", "building"].includes(state.lifecycle))) unavailable();
  const deps = constructionDependenciesV74(holding, { rollDice });
  const crew = deps.constructionCrew(holding, crewId);
  const people = crew ? [...crew.members, ...(crew.leader ? [crew.leader] : [])] : [];
  if (people.some((person) => !canReadResident(person, user))) unavailable();
  const period = deps.constructionPeriodForHolding(holding);
  const gate = deps.constructionAttemptGate({ holding, crewId, crew, period });
  if (gate.replay) reject(gate.message, COMMAND_ERROR.CONFLICT);
  if (!gate.ok || !crew?.dice) reject("Бригада сейчас не может начать работы.", COMMAND_ERROR.CONFLICT);
  const successBonus = deps.constructionSuccessBonus(holding, crewId);
  if (successBonus && !user.isGM && !deps.constructionSuccessBonus({ ...holding, buildings: { list: holding.buildings.list
    .filter((row) => canReadWorkTarget(holding, { sourceId: row.id }, user)) } }, crewId)) unavailable();
  const targets = [];
  const dicePool = Math.max(1, crew.dice + toNumber(building.buildDifficulty));
  const firstRolls = deps.rollDice(dicePool);
  const reroll = applyBuilderReroll({ holding, crew, dicePool, firstRolls, rollDice: deps.rollDice, now });
  const rolls = reroll.rolls;
  const rolledSuccesses = rolls.filter((die) => die >= 6).length;
  const successes = rolledSuccesses + successBonus;
  const progress = deps.resolveConstructionAttempt({ holding, building, crewId, crew, period, operationId: command.operationId,
    successes, dependencies: { ...deps,
      planStorageCosts(owner, costs) {
        const payment = deps.planStorageCosts(owner, costs);
        for (const cost of [...payment.costs, ...payment.missing]) {
          if (!cost.roomId) continue;
          requireTarget(owner, user, cost.roomId);
          if (cost.roomId !== "outdoors") targets.push({ sourceId: cost.roomId });
        }
        return payment;
      },
      appendStorageLog: (owner, entries) => constructionDebitLog(owner, building, entries)
    } });
  if (!progress.attempted) reject("Бросок строительства не применён.", COMMAND_ERROR.CONFLICT);
  building.status = progress.completed ? "Построено" : progress.kind === "repair" ? "Ремонтируется" : "Строится";
  return {
    targets,
    residentIds: people.map((person) => person.id),
    chat: {
      gmOnly: holding.visibility === "gm" || building.visibility === "gm",
      holdingName: String(holding.name || "Владение"),
      buildingName: String(building.name || "Постройка"),
      crewName: String(crew.name || crew.names || "Стройбригада"),
      dicePool, rolls, rolledSuccesses, successBonus, successes,
      appliedStages: progress.appliedStages, requestedStages: progress.requestedStages,
      oldProgress: progress.oldProgress, nextProgress: progress.nextProgress, target: progress.target,
      completed: progress.completed, kind: progress.kind, missingText: String(progress.missingText || ""),
      rerollNote: reroll.note
    },
    result: {
      dicePool, rolls, successBonus,
      oldProgress: progress.oldProgress, nextProgress: progress.nextProgress, target: progress.target,
      completed: progress.completed, appliedStages: progress.appliedStages, requestedStages: progress.requestedStages,
      ...(progress.missingText ? { missingText: String(progress.missingText) } : {}),
      ...(reroll.note ? { rerollNote: reroll.note } : {})
    }
  };
}

export function constructionCommand(context) {
  const { command, building, user } = context;
  if (command.action === "plan") return planConstruction(context);
  requireBuilding(building);
  if (command.action === "cancel") return cancelConstruction(context);
  if (command.action === "roll") return rollConstruction(context);
  if (command.action !== "startRepair") reject("Недопустимое действие строительства.");
  if (!user.isGM) unavailable();
  exactFields(command.args, []);
  const state = buildingProductionStatus(context.holding, building);
  if (state.lifecycle !== "active" || state.condition === "intact" || state.repairActive) reject("Сейчас нельзя начать ремонт.");
  const base = Math.max(1, toNumber(building.originalBuildTarget ?? building.baseBuildTarget ?? building.buildTarget, 6));
  const ratio = { damaged: 1 / 3, heavilyDamaged: 2 / 3, destroyed: 1 }[state.condition];
  startBuildingRepair(building, Math.ceil(base * ratio));
  building.status = "Ремонтируется";
  return {};
}
