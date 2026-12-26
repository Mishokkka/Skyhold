import { constructionMoraleModifier } from "../settlement/morale-scale.js";
import { advanceBuildingProject, buildingOperationalState } from "../../core/building-state.js";
import { rollD6Pool, splitList } from "../../core/helpers.js";
import { resourceMatchesMaterialGroup } from "../../core/material-groups.js";
import { availableResourceBatchInventory, resourceBatchInventory, resourceBatchTotal } from "../../core/resource-batches.js";
import { isStorageMoneyResource, resourceDef, storageResourceId } from "../../core/resources.js";
import { canReadStorageRow, canReadWorkTarget } from "../../data/access-guard.js";
import { DEFAULT_NORMAL_LABOR_QD, holdingNormalLaborQd, residentLaborCapacity } from "../../data/labor-budget.js";
import { residentLaborUnavailableReason } from "../../data/labor-model.js";
import { appendStorageLogEntries } from "../../data/storage-log.js";
import { toNumber } from "../../data/utils.js";
import { workerTypeFromAttributes } from "../../generators/resident-rules.js";
import { constructionCenterSuccessBonus } from "../economy/construction-center.js";
import { constructionAttemptGate, constructionPeriodForHolding, resolveConstructionAttempt } from "../economy/construction-stages.js";
import { financeObligationBlockers } from "../economy/finance-obligations.js";
import { financePeriodIdentity } from "../economy/finance-period.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { planStorageCosts } from "../storage/group-payment.js";
import { workerTraits } from "../workers/building-qualification.js";
import { constructionContributionDetail, normalizeConstructionDiceRules } from "../workers/construction-dice.js";
import { constructionLeaderCoordinationBonus, constructionLeaderQualification, CONSTRUCTION_LEADER_WAGE_DAILY_COPPER,
  CONSTRUCTION_WORKER_WAGE_DAILY_COPPER } from "../workers/construction-leadership.js";
import { appendEconomyLedger } from "../economy/ledger.js";

const labelKey = (name) => String(name ?? "").trim().toLowerCase();
const broadTypes = { "все с сил": "strength", "все с лов": "agility", "все с раз": "wits", "все с эмп": "empathy" };
const eligibleResidents = (owner, blocked) => (owner.people?.list ?? []).filter((person) => !blocked.has(String(person.id))
  && !residentLaborUnavailableReason(owner, person));

function crewRoster(crew, people, firstCrew) {
  const ids = new Set(crew.memberIds ?? []);
  for (const person of people) {
    if (person.workAssignment === `construction:${crew.id}` || (firstCrew && person.workAssignment === "construction")) ids.add(person.id);
  }
  const members = people.filter((person) => ids.has(person.id) && person.id !== crew.leaderId);
  const leader = people.find((person) => person.id === crew.leaderId) ?? null;
  return { members, leader };
}

export function constructionWageAssignmentsV74(holding, { baseNormalQd = holdingNormalLaborQd(holding) } = {}) {
  const activeCrewIds = new Set((holding.buildings?.list ?? []).filter((building) => {
    const state = buildingOperationalState(building);
    return state.repairActive || ["planned", "building"].includes(state.lifecycle);
  }).map((building) => building.constructionCrewId));
  const assignments = new Map();
  const people = eligibleResidents(holding, new Set());
  const normalBudget = baseNormalQd ?? DEFAULT_NORMAL_LABOR_QD;
  for (const [index, crew] of (holding.constructionCrews ?? []).entries()) {
    if (!activeCrewIds.has(crew.id)) continue;
    const { members, leader } = crewRoster(crew, people, index === 0);
    const workerRate = Math.max(0, Math.floor(toNumber(crew.wageDailyCopper))) || CONSTRUCTION_WORKER_WAGE_DAILY_COPPER;
    for (const person of [...members, ...(leader ? [leader] : [])]) {
      const led = person === leader;
      const assignment = { sourceId: crew.id, functionId: led ? "construction-leader" : "construction",
        normalQd: residentLaborCapacity(person, normalBudget).normalQd, overtimeQd: 0,
        dailyRateCopper: led ? CONSTRUCTION_LEADER_WAGE_DAILY_COPPER : workerRate };
      if (!assignments.has(person.id)) assignments.set(person.id, assignment);
    }
  }
  return assignments;
}

export function prepareConstructionCrewV74(holding, crewId, { blockedWorkerIds = new Set() } = {}) {
  const crews = holding.constructionCrews ?? [];
  const crew = crews.find((row) => row.id === crewId);
  if (!crew) return null;
  const { members, leader } = crewRoster(crew, eligibleResidents(holding, blockedWorkerIds), crew === crews[0]);
  const leaderReady = constructionLeaderQualification(leader).eligible;
  const rules = normalizeConstructionDiceRules(holding.gm?.constructionDiceRules);
  const suitableTypes = splitList(crew.suitableWorkerTypes).map(labelKey);
  const contribution = (person) => constructionContributionDetail({ type: workerTypeFromAttributes(person.attributes),
    traits: workerTraits(person).map(labelKey), rules, suitableTypes,
    matchesType: (type, criterion) => broadTypes[criterion] ? toNumber(person.attributes?.[broadTypes[criterion]]) >= 5
      : labelKey(type) === criterion }).dice;
  const leaderDice = leaderReady ? contribution(leader) + constructionLeaderCoordinationBonus(leader, members.length) * rules.coordination : 0;
  const dice = members.reduce((sum, person) => sum + contribution(person), leaderDice)
    + toNumber(holding.gm?.efficiencyModifiers?.constructionCrew);
  const modifier = constructionMoraleModifier(holding.gm?.moraleSnapshot?.rawMorale ?? 0, dice);
  return { ...crew, members, leader, leaderReady, count: members.length, dice: Math.max(0, Math.trunc(modifier.overrideDice ?? dice + modifier.value)) };
}

export function constructionResourceMatchesGroup(row, group) {
  const definition = resourceDef(storageResourceId(row));
  return row.noAutoConsume !== true && definition?.noAutoConsume !== true && resourceMatchesMaterialGroup(row, group, definition);
}

const storagePlanning = {
  safeNumber: toNumber,
  normalizeRoomId: normalizeStorageRoomId,
  isMoneyResource: (resourceId, id, name) => isStorageMoneyResource({ resourceId, id, name }),
  storageResourceMatches: (row, cost) => storageResourceId(row) === storageResourceId(cost)
    && (storageResourceId(cost) !== "custom" || labelKey(row.name) === labelKey(cost.name)),
  resourceMatchesGroup: constructionResourceMatchesGroup,
  resourceBatches: (row, holding) => availableResourceBatchInventory(row, holding, { compact: false })
    .filter((lot) => storageExpiresInQd(holding, row, lot.ageQd) > 0)
};

function currentConstructionBlockers(holding) {
  const { periodKey: currentPeriodKey, periodIndex: currentPeriodIndex } = financePeriodIdentity(holding);
  return financeObligationBlockers({ finance: holding.finance, currentPeriodKey, currentPeriodIndex });
}

export function constructionDependenciesV74(holding, { rollDice = rollD6Pool, skippedWorkers = new Set(),
  blockers = currentConstructionBlockers(holding), user = null } = {}) {
  const volunteerIds = new Set((holding?.people?.list ?? []).filter((person) => person?.volunteerLabor === true).map((person) => String(person.id)));
  const blockedWorkerIds = new Set([...skippedWorkers,
    ...Object.entries(blockers.workers ?? {}).filter(([, state]) => state.blocked).map(([id]) => id)]
    .filter((id) => !volunteerIds.has(String(id))));
  const eligibleHolding = (owner) => ({ ...owner,
    people: { ...owner.people, list: eligibleResidents(owner, blockedWorkerIds) }
  });
  const plan = (owner, costs) => planStorageCosts({ holding: owner, costs,
    eligibleResourceRow: user ? (row) => canReadStorageRow(owner, row, user) : undefined,
    trackResourceSources: true, dependencies: storagePlanning });
  return {
    safeNumber: toNumber, buildingOperationalState, advanceBuildingProject, constructionPeriodForHolding, rollDice,
    constructionCrew: (owner, id) => prepareConstructionCrewV74(owner, id, { blockedWorkerIds }),
    constructionAttemptGate: (args) => constructionAttemptGate({ ...args, holding: eligibleHolding(args.holding) }),
    resolveConstructionAttempt: (args) => resolveConstructionAttempt({ ...args, holding: eligibleHolding(args.holding) }),
    planStorageCosts: plan,
    payStorageCosts(owner, costs) {
      const payment = plan(owner, costs);
      if (!payment.ok) throw new Error("Строительные материалы изменились после расчёта.");
      const debits = new Map();
      for (const cost of payment.costs) {
        const source = payment.resourceSources.get(cost);
        if (source) {
          if (!debits.has(source.row)) debits.set(source.row, new Map());
          const lots = debits.get(source.row);
          lots.set(source.batchId, (lots.get(source.batchId) ?? 0) + cost.qty);
        } else {
          if (!isStorageMoneyResource(cost)) throw new Error("Не удалось списать строительные материалы.");
          owner.storage.moneyCopper -= cost.qty;
        }
      }
      for (const [row, amounts] of debits) {
        row.batches = resourceBatchInventory(row, { compact: false })
          .map((lot) => ({ ...lot, qty: lot.qty - (amounts.get(lot.id) ?? 0) })).filter((lot) => lot.qty > 0);
        row.qty = resourceBatchTotal(row.batches);
      }
    },
    constructionSuccessBonus: constructionCenterSuccessBonus,
    appendLedger: (report, entry) => appendEconomyLedger(report, { ...entry, sourceId: entry.targetId,
      visibility: constructionVisibility(holding, entry.targetId, entry.roomId) })
  };
}

function constructionVisibility(holding, sourceId, roomId) {
  return [sourceId, roomId].every((id) => !id || canReadWorkTarget(holding, { sourceId: id }, { isGM: false })) ? "public" : "gm";
}

export function constructionDebitLog(holding, building, entries) {
  appendStorageLogEntries(holding, entries.map((entry) => ({ ...entry, sourceId: building.id,
    visibility: constructionVisibility(holding, building.id, entry.roomId) })));
}
