import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareTendayRandomEvents, buildControlIncidentRoll, eventResultHtml } from "../apps/domains/events/gm-events.js";
import { EconomyEventDomain } from "../apps/domains/events/economy-events.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { normalizeLastEventRoll } from "../data/event-automation.js";
import {
  advanceTendayClock,
  applyPreparedTenday,
  dueTendaySchedule,
  normalizeTendayQd,
  preparedTendayReplay,
  tendayDependencySnapshot
} from "../apps/domains/events/tenday-preview.js";
import { buildTendayChangeSet } from "../engines/tenday/change-set.js";
import { buildTendayOperationPayload, compactTendayRows } from "../engines/tenday/operation-payload.js";

function copy(value) {
  return structuredClone(value);
}

function hash(value) {
  return JSON.stringify(value);
}

function changeSetFixture() {
  return {
    id: "tenday-holding",
    overview: { development: { food: 1, technology: 0, culture: 0, war: 0 } },
    people: {
      list: [{
        id: "resident-1",
        name: "Раненый житель",
        dead: false,
        age: 25,
        ageGroup: "Вз",
        injuredDays: 5,
        status: "Ранен",
        attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
        traitsText: "",
        notes: ""
      }]
    },
    buildings: {
      list: [{
        id: "building-1",
        name: "Стройка",
        constructionStatus: "building",
        buildProgress: 1,
        buildTarget: 4,
        productionLines: []
      }]
    },
    storage: {
      moneyCopper: 100,
      resources: [
        { id: "food-row", resourceId: "food", name: "Пища", qty: 10, roomId: "pantry" },
        { id: "wood-row", resourceId: "wood", name: "Древесина", qty: 2, roomId: "yard" }
      ],
      items: []
    },
    special: { market: { orders: [] } },
    gm: {
      modifiers: { food: 0, technology: 0, culture: 0, war: 0, defense: 0, reputation: 0, morale: 0 },
      calendaria: { lastQd: 0, lastDateText: "" }
    }
  };
}

function checkPreparedSnapshotContract() {
  assert.equal(normalizeTendayQd(1), 40, "a tenday run must never advance by less than 40 QD");
  assert.equal(normalizeTendayQd(79), 40, "partial tendays must be normalized down to a whole tenday");
  assert.equal(normalizeTendayQd(80), 80, "multiple whole tendays must be retained");

  const clockHolding = {
    gm: {
      calendaria: { lastQd: 40 },
      eventSchedule: [
        { id: "due", status: "scheduled", dueQd: 80 },
        { id: "later", status: "scheduled", dueQd: 120 },
        { id: "done", status: "resolved", dueQd: 40 }
      ]
    }
  };
  const clock = advanceTendayClock(clockHolding, 40);
  assert.deepEqual(clock, { before: 40, after: 80, delta: 40, beforePeriod: 1, afterPeriod: 2 }, "the internal tenday clock must advance with the prepared snapshot");
  assert.deepEqual(dueTendaySchedule(clockHolding).map((row) => row.id), ["due"], "only scheduled rows due at the resulting clock must be surfaced");

  const data = {
    holdings: [{ id: "one" }, { id: "two" }],
    catalog: {
      resources: [{ id: "food" }],
      eventRegions: [{ id: "north" }],
      markets: [{ id: "unrelated-market" }]
    }
  };
  assert.deepEqual(tendayDependencySnapshot(data, "two"), {
    holding: data.holdings[1],
    normalLaborQdPerTenday: 18,
    catalog: {
      resources: data.catalog.resources,
      marketEconomy: {},
      eventRegions: data.catalog.eventRegions,
      races: []
    }
  }, "stale protection must cover the holding, labor norm and catalogs (including races) used by a tenday forecast");

  const current = { id: "one", value: 1 };
  const prepared = { id: "one", value: 2, nested: { exact: true } };
  const sourceHash = hash(current);
  assert.equal(applyPreparedTenday(current, prepared, sourceHash, { hash, clone: copy }).ok, true, "an unchanged source must accept its exact prepared snapshot");
  assert.deepEqual(current, prepared, "apply must commit the prepared snapshot instead of rerunning random calculations");
  const stale = { id: "one", value: 9 };
  assert.equal(applyPreparedTenday(stale, prepared, sourceHash, { hash, clone: copy }).stale, true, "a changed source must reject a prepared snapshot");

  const appliedHolding = copy(prepared);
  appliedHolding.log = [{ operationId: "tenday-replay", type: "tenday" }];
  assert.equal(preparedTendayReplay(appliedHolding, "tenday-replay")?.type, "tenday", "a persisted tenday operation must make an identical Apply retry replay-safe");
  assert.equal(preparedTendayReplay(appliedHolding, "other"), null, "an unrelated operation must not mask a stale prepared tenday");
}

function checkExactChangeSet() {
  const before = changeSetFixture();
  const after = copy(before);
  after.storage.moneyCopper = 135;
  after.storage.resources[0].qty = 4;
  after.storage.resources[1].qty = 7;
  after.people.list[0].injuredDays = 0;
  after.people.list[0].status = "";
  after.buildings.list[0].buildProgress = 3;
  after.overview.development.food = 2;
  after.gm.calendaria.lastQd = 40;

  const changes = buildTendayChangeSet(before, after, {
    isFoodResource: (row) => row?.resourceId === "food",
    roomLabel: (_holding, roomId) => `room:${roomId}`
  });
  assert.equal(changes.money.delta, 35, "money delta must be calculated from persisted values");
  assert.equal(changes.food.delta, -6, "food delta must be calculated from all food resource rows");
  assert.equal(changes.resources.length, 2, "resource diff must contain every changed resource row");
  assert.equal(changes.resources[0].roomLabel.startsWith("room:"), true, "resource diff must preserve storage location context");
  assert.equal(changes.buildings.length, 1, "construction progress must be present in the exact diff");
  assert.equal(changes.residents[0].recovered, true, "resident recovery must be explicit in the exact diff");
  assert.equal(changes.development.length, 1, "development changes must be explicit in the exact diff");
  assert.equal(changes.clock.delta, 40, "internal time must be part of the exact diff");
  assert.equal(changes.hasChanges, true, "a non-empty snapshot diff must be marked as changed");
}

function checkBoundedOperationPayload() {
  const rows = Array.from({ length: 100 }, (_value, index) => ({ index, nested: { value: index } }));
  const compact = compactTendayRows(rows, 3);
  rows[0].nested.value = 999;
  assert.equal(compact.rows.length, 3, "operation payload rows must respect their bound");
  assert.equal(compact.total, 100, "operation payload must retain the original row count");
  assert.equal(compact.truncated, true, "operation payload must disclose truncation");
  assert.equal(compact.rows[0].nested.value, 0, "operation payload rows must be detached from the prepared report");

  const payload = buildTendayOperationPayload({
    qd: 40,
    report: { produced: rows, consumed: rows, income: rows, work: rows, skipped: rows },
    changeSet: { resources: rows, totals: { resourceRows: rows.length } },
    events: { events: rows },
    dueEvents: rows
  });
  assert.equal(payload.economy.produced.rows.length, 60, "production history in a tenday operation must be bounded");
  assert.equal(payload.changes.resources.rows.length, 80, "exact diff history in a tenday operation must be bounded");
  assert.equal(payload.events.rows.length, 40, "event snapshots in a tenday operation must be bounded");
  assert.equal(payload.dueEvents.rows.length, 40, "scheduled event snapshots in a tenday operation must be bounded");

  const normalizedRoll = normalizeLastEventRoll({
    kind: "tenday",
    eventId: "tenday:bounded",
    events: rows.map((row) => ({ ...row, eventId: `event-${row.index}`, title: `Event ${row.index}` }))
  });
  assert.equal(normalizedRoll.events.length, 40, "the current composite tenday roll must keep a bounded event bundle");
  assert.equal(normalizedRoll.eventCount, 100, "the current composite tenday roll must retain its complete event count");
  assert.equal(normalizedRoll.eventsTruncated, true, "the current composite tenday roll must disclose event truncation");
}

function checkSequentialEventCooldown() {
  const holding = {
    id: "event-holding",
    overview: { region: "", development: { food: 0, technology: 0, culture: 0, war: 0 }, reputation: 0 },
    people: { list: [] },
    buildings: { list: [] },
    storage: { resources: [], items: [] },
    gm: {
      modifiers: {},
      eventHistory: [],
      eventTables: {
        general: {
          version: 999,
          rows: [{
            id: "once-per-two-runs",
            title: "Редкое событие",
            text: "Происходит только один раз подряд.",
            weight: 1,
            cooldown: 1,
            effects: [{ type: "money", amount: 10 }]
          }]
        },
        external: { version: 999, rows: [] }
      }
    }
  };
  const app = {
    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    },
    _calculateMorale: () => 0,
    _reputationSummary: () => ({ total: 0 })
  };
  const calls = [];
  const control = buildControlIncidentRoll({ _calculateMorale: () => -30 }, { people: {
    list: Array.from({ length: 31 }, (_, index) => ({ id: `resident-${index}` }))
  } }, (count) => { calls.push(count); return Array(count).fill(6); });
  assert.deepEqual(calls, [4, 6]);
  assert.deepEqual(control.incidents.map(({ row }) => row.id), ["control-theft", "control-riot"]);
  for (const incident of control.incidents) {
    assert.deepEqual(incident.row.effects, []);
    assert.match(incident.row.text, /масштабное/);
    assert.ok(!eventResultHtml(incident).includes(incident.row.gmText));
    assert.ok(eventResultHtml(incident, { gmDetails: true }).includes(incident.row.gmText));
  }
  const settled = { crimeDice: 1, unrestDice: 0, orderRequirement: 2, generalControl: 1, unrestOnlyControl: 1, rawMorale: -5, disorderMorale: -5 };
  const settledCalls = [];
  const settledControl = buildControlIncidentRoll({
    _controlSummary: () => { throw new Error("must not recompute control when settled snapshot is passed"); }
  }, { people: { list: Array.from({ length: 31 }, (_, index) => ({ id: `resident-${index}` })) } },
  (count) => { settledCalls.push(count); return Array(count).fill(1); }, { control: settled });
  assert.deepEqual(settledCalls, [1, 0], "buildControlIncidentRoll must use the passed settled control snapshot");
  assert.equal(settledControl.crimeDice, 1);
  assert.equal(settledControl.unrestDice, 0);
  const singleEmpty = prepareTendayRandomEvents({
    _safeNumber: (v, f = 0) => Number.isFinite(Number(v)) ? Number(v) : f,
    _controlSummary: () => { throw new Error("must not recompute control for single settled tenday"); },
    _calculateMorale: () => { throw new Error("must not recompute morale when settled morale is passed"); },
    _reputationSummary: () => ({ total: 0 })
  }, { gm: { eventTables: { general: { version: 999, rows: [] }, external: { version: 999, rows: [] } } } },
  { periods: 1, operationId: "settled-single", control: settled, morale: -5 });
  assert.deepEqual(singleEmpty.warnings, ["В общей таблице нет активных событий."]);
  assert.equal(singleEmpty.entries[0].control.crimeDice, 1);
  assert.equal(singleEmpty.entries[0].control.unrestDice, 0);

  const result = prepareTendayRandomEvents(app, holding, { periods: 2, operationId: "operation-1" });
  assert.equal(result.events.length, 1, "the first event must enter history before the next tenday is rolled");
  assert.equal(result.warnings.length, 1, "the next tenday must report that cooldown left no eligible event");
  assert.deepEqual(holding.gm.eventHistory.map((row) => row.id), ["once-per-two-runs"], "event history must be updated period by period");
  assert.equal(result.lastRoll.eventId, "tenday:operation-1", "the composite tenday roll must be addressable by its operation id");
  assert.equal(result.lastRoll.effects.length, 1, "declarative event effects must survive in the composite result");
  assert.equal(result.lastRoll.effectStatus, "pending", "non-empty tenday effects must remain available for explicit GM application");
  assert.equal(result.events[0].decisionId, "operation-1:event:1", "every tenday event must receive a stable decision id");
  assert.equal(result.events[0].effectStatus, "pending", "an event with effects must enter the decision queue as pending");
  const pending = normalizeLastEventRoll(result.lastRoll);
  assert.equal(pending.canApplyEffects, true, "a pending decision bundle must remain actionable");
  result.lastRoll.events[0].effectStatus = "scheduled";
  const scheduled = normalizeLastEventRoll(result.lastRoll);
  assert.equal(scheduled.canApplyEffects, false, "scheduled decisions must not remain in the bulk apply set");
  assert.equal(scheduled.events[0].effectStatus, "scheduled", "decision state must survive holding normalization");
}

function checkSchoolResolutionMilestone() {
  const attributes = { strength: 3, agility: 3, wits: 3, empathy: 3 };
  const holding = {
    people: { list: [
      { id: "child", name: "Ученик", age: 5, race: "Человек", dead: false, attributes: { ...attributes }, educationMilestones: [], notes: "" },
      { id: "teacher", name: "Учитель", background: "Учитель", age: 30, race: "Человек", dead: false, injuredDays: 0,
        workAllocations: [{ id: "teach", sourceId: "school-1", functionId: "culture", normalQd: 4 }] }
    ] },
    buildings: { list: [{ id: "school-1", templateId: "school", constructionStatus: "built", wageDailyCopper: 10,
      labor: { version: 2, capacityQd: 18 }, activation: { minOperationalQd: 4 }, functions: { culture: true },
      serviceState: { functionId: "culture", periodKey: "tenday:24", active: true, activeWorkerIds: ["teacher"], workedQd: 4 } }] },
    finance: {},
    log: []
  };
  const harness = {
    ...EconomyEventDomain,
    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    }
  };
  const period = { schoolPeriodKey: "tenday:24" };
  const result = harness._advanceResidentAges(holding, 1, period);
  assert.equal(result.educated, 1, "a working paid School must create one GM resolution at the first human childhood milestone");
  assert.deepEqual(holding.people.list[0].attributes, attributes, "School must never mutate attributes or traits automatically");
  assert.deepEqual(holding.people.list[0].educationMilestones, ["child-third-1"]);
  assert.equal(holding.log.length, 1);
  assert.equal(holding.log[0].payload?.needsResolution, true);
  assert.equal(holding.log[0].payload?.resolutionKind, "school-milestone");

  const stoppedLegacy = structuredClone(holding);
  stoppedLegacy.people.list[0].age = 5;
  stoppedLegacy.people.list[0].educationMilestones = [];
  stoppedLegacy.buildings.list[0].serviceState.workedQd = 0;
  assert.equal(harness._advanceResidentAges(stoppedLegacy, 1, period).educated, 0,
    "a current trace with zero teaching cannot award a legacy school milestone");
  delete stoppedLegacy.buildings.list[0].serviceState.activeWorkerIds;
  stoppedLegacy.people.list[0].age = 5;
  assert.equal(harness._advanceResidentAges(stoppedLegacy, 1, period).educated, 0,
    "a date stamp without worker evidence cannot turn a legacy assignment into active teaching");

  const school = { ...structuredClone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "school")),
    id: "school-2", templateId: "school", constructionStatus: "built", buildProgress: 5 };
  const child = { ...holding.people.list[0], age: 5, educationMilestones: [] };
  const staffHolding = { ...holding, buildings: { list: [school] },
    people: { list: [child, { ...holding.people.list[1] }] }, log: [] };
  staffHolding.people.list[1].workAllocations = [{ id: "teach", sourceId: school.id, functionId: "culture", normalQd: 4 }];
  school.serviceState = {
    functionId: "culture", periodKey: "tenday:24", active: false, activeWorkerIds: [],
    workedQd: 0, reason: "Служба не работала в этом десятнике."
  };
  assert.equal(harness._advanceResidentAges(structuredClone(staffHolding), 1, period).educated, 0,
    "a filled staff slot must not produce an education milestone when cultural service stopped");
  school.serviceState = {
    ...school.serviceState, active: true, activeWorkerIds: ["teacher"], workedQd: 4
  };
  assert.equal(harness._advanceResidentAges(structuredClone(staffHolding), 1, period).educated, 1,
    "the current staff school must create a milestone when it actually teaches");
  const planOnly = structuredClone(staffHolding);
  delete planOnly.buildings.list[0].serviceState;
  assert.equal(harness._advanceResidentAges(planOnly, 1, period).educated, 0,
    "a staffing forecast cannot grant a milestone without a trace from the completed period");
  const staleTrace = structuredClone(staffHolding);
  assert.equal(harness._advanceResidentAges(staleTrace, 1, { schoolPeriodKey: "tenday:25" }).educated, 0,
    "the earlier paid school period cannot stand in for the one that crosses the birthday boundary");
  assert.equal(harness._advanceResidentAges(structuredClone(staffHolding), 1, period).educated, 1,
    "the same trace grants the milestone on its actual boundary");
  const hiddenSchool = structuredClone(staffHolding);
  hiddenSchool.people.list[0].notes = "Публичная заметка";
  hiddenSchool.buildings.list[0].visibility = "gm";
  const privateAging = harness._advanceResidentAges(hiddenSchool, 1, period);
  assert.equal(privateAging.educated, 1, "visibility does not disable an operating school");
  assert.match(privateAging.education[0], /Ученик.*первая треть детства/, "the GM report receives the resident and the milestone");
  assert.equal(hiddenSchool.log[0].payload.resolutionKind, "school-milestone");
  assert.equal(hiddenSchool.people.list[0].notes, "Публичная заметка", "the ordinary resident card cannot reveal that a hidden school worked");

  const mixedStaff = structuredClone(staffHolding);
  mixedStaff.people.list.find(person => person.id === "teacher").background = "Дровосек";
  mixedStaff.people.list.push({ id: "trainee", name: "Грамотный подросток", age: 14, race: "Человек", background: "Учитель",
    workAllocations: [{ id: "apprentice", sourceId: school.id, functionId: "culture", normalQd: 4 }] });
  mixedStaff.buildings.list[0].serviceState.activeWorkerIds.push("trainee");
  assert.equal(harness._advanceResidentAges(mixedStaff, 1, period).educated, 0,
    "a literate child and an unqualified adult cannot combine into one teacher");

  child.shipAssignment = { shipId: "ship", away: true };
  const away = harness._advanceResidentAges(staffHolding, 1, period);
  assert.equal(away.educated, 0, "a child away at sea ages without attending school");
  assert.equal(child.age, 6);
}

function checkResidentAgeAttributeBudgets() {
  const holding = {
    people: { list: [{
      id: "growing-child",
      name: "Взрослеющий",
      age: 17,
      race: "Человек",
      dead: false,
      attributes: { strength: 3, agility: 3, wits: 2, empathy: 2 },
      educationMilestones: [],
      notes: ""
    }] },
    buildings: { list: [] },
    finance: {},
    log: []
  };
  const harness = {
    ...EconomyEventDomain,
    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    }
  };
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const young = harness._advanceResidentAges(holding, 1);
    assert.equal(young.changed, 1, "crossing into youth must count as one changed resident");
    assert.equal(holding.people.list[0].ageGroup, "Мл");
    assert.equal(Object.values(holding.people.list[0].attributes).reduce((sum, value) => sum + value, 0), 15, "a naturally grown young resident must receive the young attribute budget");

    harness._advanceResidentAges(holding, 37);
    assert.equal(holding.people.list[0].age, 55);
    assert.equal(holding.people.list[0].ageGroup, "Ст");
    assert.equal(Object.values(holding.people.list[0].attributes).reduce((sum, value) => sum + value, 0), 13, "crossing several later age groups must reach the old attribute budget");
    assert.match(holding.people.list[0].notes, /Ре → Мл/);
    assert.match(holding.people.list[0].notes, /Мл → Вз/);
    assert.match(holding.people.list[0].notes, /Вз → Ст/);
  } finally {
    Math.random = originalRandom;
  }
}

export function checkTendayCharacterization() {
  checkPreparedSnapshotContract();
  checkExactChangeSet();
  checkBoundedOperationPayload();
  checkSequentialEventCooldown();
  checkSchoolResolutionMilestone();
  checkResidentAgeAttributeBudgets();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkTendayCharacterization();
  console.log("FBL Skyhold tenday characterization checks passed.");
}
