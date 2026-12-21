import { constructionMoraleModifier, effectiveMoraleCaps, moraleState } from "../engines/settlement/morale-scale.js";
import assert from "node:assert/strict";
import { checkBuildingSocialEffects } from "./building-social-effects-check.mjs";
import { confirmSocialWork } from "./social-effects-fixtures.mjs";
import { checkBuildingPrerequisitePhases } from "./building-prerequisite-phase-check.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { BuildingMetaDomain } from "../apps/domains/building/meta-domain.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { clone } from "../data/utils.js";
import { setPoliticsRuntimeEffects } from "../engines/politics/runtime-effects.js";
import { settlementControlSummary, controlIncidentSeverity, controlTier } from "../engines/settlement/control.js";

function canonicalBuilding(templateId, id, extra = {}) {
  const template = clone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === templateId));
  return {
    ...template,
    id,
    templateId,
    constructionStatus: "built",
    lifecycle: "active",
    condition: "intact",
    assignedWorkerIds: [],
    ...extra
  };
}

function operationalDependency(templateId, id = `${templateId}-dependency`) {
  return {
    id,
    templateId,
    name: templateId,
    constructionStatus: "built",
    lifecycle: "active",
    condition: "intact"
  };
}

function person(id, extra = {}) {
  return {
    id,
    name: id,
    dead: false,
    injuredDays: 0,
    volunteerLabor: true,
    attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
    traitsText: "",
    ...extra
  };
}

function moraleHarness() {
  return {
    ...BuildingMetaDomain,
    ...ResidentDomain,
    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    },
    _buildingStatus(building = {}) {
      return { value: String(building.constructionStatus ?? "built") };
    },
    _gmSettlementModifiers(holding = {}) {
      return { morale: this._safeNumber(holding?.gm?.modifiers?.morale, 0) };
    },
    _buildingHasOvertimeProduction() {
      return false;
    }
  };
}

export function checkSettlementEffectsCharacterization() {
  checkBuildingSocialEffects();
  checkBuildingPrerequisitePhases();
  const harness = moraleHarness();
  for (const [raw, percent] of [[-30, -30], [-29, -20], [-15, -20], [-14, -10], [-1, -10], [0, 0], [14, 0], [15, 10], [29, 10], [30, 15]]) {
    assert.equal(moraleState(raw).yieldPercent, percent);
  }
  assert.equal(constructionMoraleModifier(30, 0).overrideDice, 0, "positive morale cannot invent construction dice for a zero-dice crew");
  assert.equal(constructionMoraleModifier(15, 0).overrideDice, 0, "Hope cannot invent construction dice for a zero-dice crew");
  assert.equal(constructionMoraleModifier(30, 4).value, 2, "Home still grants +2 dice to a crew with base dice");
  assert.equal(constructionMoraleModifier(-30, 4).overrideDice, 0, "Riot halves and subtracts 3 down to zero");
  assert.deepEqual(effectiveMoraleCaps(), { leisureCap: 12, servicesCap: 10, leisureKindDefaultMax: 6 });
  assert.deepEqual(effectiveMoraleCaps({ leisureCap: "", servicesCap: null, leisureKindDefaultMax: 0 }),
    { leisureCap: 12, servicesCap: 10, leisureKindDefaultMax: 0 });
  assert.deepEqual(effectiveMoraleCaps({ leisureCap: -2, servicesCap: 0, leisureKindDefaultMax: 3.9 }, { servicesCap: 2 }),
    { leisureCap: 0, servicesCap: 2, leisureKindDefaultMax: 3 });
  const village = { people: { list: [{ id: "dead", dead: true }, { id: "away", shipAssignment: { shipId: "ship", away: true } }] }, buildings: { list: [] },
    gm: { moraleSnapshot: { ration: { modifier: 9 }, residents: { active: { ration: { value: 9 }, work: { value: 0 } } } } } };
  const app = { ...harness, _housingMorale: () => ({ value: 0 }), _traitMoraleModifier: () => ({ value: 0 }) };
  assert.equal(app._moraleSummary(null).state.label, "Нет населения");
  assert.equal(app._moraleSummary(village).state.label, "Нет населения");
  const active = { id: "active", moraleBase: 1 };
  village.people.list.push(active);
  assert.equal(app._calculatePersonMorale(active, village).total, 10);
  assert.equal(app._calculateMorale(village), 19, "food contributes once outside the personal mean");
  village.gm.moraleSnapshot.ration.modifier = 0;
  for (const sign of [-1, 1]) {
    active.moraleBase = sign * 0.05;
    assert.equal(app._calculateMorale(village), sign);
    active.moraleBase = sign * 5;
    assert.equal(app._calculateMorale(village), sign * 30);
  }
  const worker = person("split-worker");
  const splitHolding = {
    people: { list: [worker] },
    buildings: { list: [
      { id: "hard-job", name: "Тяжёлая работа", workerMoraleDelta: -2, wageDailyCopper: 18 },
      { id: "good-job", name: "Престижная работа", workerMoraleDelta: 1, wageDailyCopper: 18 }
    ] },
    constructionCrews: [],
    finance: {}
  };
  const weighted = harness._workMoraleForPeriod(worker, splitHolding, {
    assignments: [
      { sourceId: "hard-job", functionId: "production", normalQd: 10, overtimeQd: 0 },
      { sourceId: "good-job", functionId: "culture", normalQd: 10, overtimeQd: 0 }
    ]
  });
  assert.equal(weighted.conditions, -1, "split work conditions use a QD-weighted symmetric whole-number average");
  assert.equal(weighted.pay, 0, "volunteer status is evaluated once after all assignments");
  assert.equal(weighted.value, -1);

  const residents = Array.from({ length: 150 }, (_value, index) => person(`resident-${index + 1}`));
  const bathWorkersA = [residents[0].id, residents[1].id];
  const bathWorkersB = [residents[2].id, residents[3].id];
  const bathA = canonicalBuilding("bathhouse", "bath-a", { assignedWorkerIds: bathWorkersA });
  const well = operationalDependency("well");
  const oneBathHolding = { people: { list: residents }, buildings: { list: [well, bathA] }, finance: {}, gm: { modifiers: {} }, special: { list: [] } };
  confirmSocialWork(oneBathHolding, bathA, bathWorkersA);
  const oneBath = harness._buildingMoraleSummary(oneBathHolding);
  assert.equal(oneBath.total, 2, "a +3 service covering 100 of 150 residents rounds to +2");
  oneBathHolding.gm.moraleCaps = { servicesCap: 0 };
  assert.equal(harness._buildingMoraleSummary(oneBathHolding).total, 0);
  delete oneBathHolding.gm.moraleCaps;
  const bathB = canonicalBuilding("bathhouse", "bath-b", { assignedWorkerIds: bathWorkersB });
  const twoBathHolding = { ...oneBathHolding, buildings: { list: [well, bathA, bathB] } };
  confirmSocialWork(twoBathHolding, bathB, bathWorkersB);
  const twoBath = harness._buildingMoraleSummary(twoBathHolding);
  assert.equal(twoBath.total, 3, "a repeated service adds capacity but not a second fixed +3 bonus");
  assert.equal(twoBath.sources.find((row) => row.id === "bath-b")?.value, 0);
  assert.equal(twoBath.sources.find((row) => row.id === "bath-b")?.coverage, 0, "ignored repeated service keeps coverage at 0");
  assert.equal(twoBath.sources.find((row) => row.id === "bath-a")?.capacity, 200);
  const bathRepeatB = canonicalBuilding("bathhouse", "bath-b", { assignedWorkerIds: bathWorkersB, repeatSettlementEffects: true });
  const twoAllowedBathHolding = { ...oneBathHolding, buildings: { list: [well, bathA, bathRepeatB] } };
  confirmSocialWork(twoAllowedBathHolding, bathRepeatB, bathWorkersB);
  const twoAllowedBath = harness._buildingMoraleSummary(twoAllowedBathHolding);
  const allowedRepeatSource = twoAllowedBath.sources.find((row) => row.id === "bath-b");
  assert.equal(allowedRepeatSource?.coverage, 1, "repeatAllowed service retains its actual coverage");
  assert.equal(allowedRepeatSource?.capacity, 200);
  assert.equal(allowedRepeatSource?.coverageTarget, 150);

  const unpleasant = [
    canonicalBuilding("gallows", "gallows-a", { moraleDelta: -2 }),
    canonicalBuilding("gallows", "gallows-b", { moraleDelta: -2 })
  ];
  const unpleasantSummary = harness._buildingMoraleSummary({ people: { list: residents.slice(0, 10) }, buildings: { list: unpleasant }, finance: {} });
  assert.equal(unpleasantSummary.total, -4, "every active repeated negative building stacks its penalty");

  const sheriff = person("sheriff", { name: "Шериф", role: "Шериф", background: "солдат" });
  const deputy = person("deputy", { background: "солдат",
    workAllocations: [{ id: "dep-1", sourceId: "sheriff-post-instance", functionId: "service:service", normalQd: 18, overtimeQd: 0 }] });
  const deputy2 = person("deputy-2", {
    workAllocations: [{ id: "dep-2", sourceId: "sheriff-post-instance", functionId: "service:service", normalQd: 18, overtimeQd: 0 }] });
  const population = [sheriff, deputy, deputy2, ...Array.from({ length: 22 }, (_value, index) => person(`citizen-${index + 1}`))];
  const sheriffPost = canonicalBuilding("sheriff-post", "sheriff-post-instance");
  const controlled = settlementControlSummary({ people: { list: population }, buildings: { list: [sheriffPost] }, finance: {} }, { rawMorale: -12 });
  assert.equal(controlled.population, 25);
  assert.equal(controlled.orderRequirement, 3, "one point of general Control is required per ten residents, rounded up");
  assert.equal(controlled.generalControl, 3, "the standalone Sheriff and two staffed Post positions contribute general Control");
  assert.equal(controlled.crimeDeficit, 0);
  assert.equal(controlled.institutionalProtection, 5);
  assert.equal(controlled.disorderMorale, -7);
  assert.equal(controlled.unrestDice, 2, "full guard does not reduce unrest");

  const uncovered = settlementControlSummary({ people: { list: [...population, ...Array.from({ length: 20 }, (_value, index) => person(`extra-${index + 1}`))] }, buildings: { list: [sheriffPost] }, finance: {} }, { rawMorale: -12 });
  assert.equal(uncovered.institutionalCoverage, 30);
  assert.equal(uncovered.institutionalProtection, 3);
  assert.equal(uncovered.disorderMorale, -9);
  assert.deepEqual([null, undefined, "", 0, -2, -3, -5, -6].map((value) => controlTier(value)?.tier ?? null),
    [null, null, null, "IV", "III", "II", "II", "I"]);
  const sample = (count, rawMorale, buildings = []) => settlementControlSummary({
    people: { list: Array.from({ length: count }, (_, index) => person(`p-${index}`)) }, buildings: { list: buildings }
  }, { rawMorale });
  for (const [count, dice, risk] of [[0, 0, 0], [10, 1, 17], [11, 2, 31], [50, 5, 60], [51, 6, 67], [100, 10, 84], [101, 11, 87]]) {
    const result = sample(count, -30);
    assert.deepEqual([result.crimeDice, result.crimeRiskPercent], [dice, risk]);
    assert.equal(result.unrestDice, count ? 6 : 0);
  }
  for (const [morale, dice, severity] of [[-30, 6, "riot"], [-29, 6, "sabotage"], [-15, 3, "sabotage"], [-14, 3, "protest"], [-1, 1, "protest"], [0, 0], [15, 0], [30, 0]]) {
    const result = sample(10, morale);
    assert.equal(result.unrestDice, dice);
    if (severity) assert.equal(controlIncidentSeverity(result).id, severity);
  }
  const political = { people: { list: [person("speaker")] } };
  setPoliticsRuntimeEffects(political, { control: 2, unrestControl: -2 });
  const penalized = settlementControlSummary(political, { rawMorale: -1 });
  assert.deepEqual([penalized.orderReserve, penalized.unrestDice], [1, 3]);
  assert.equal(settlementControlSummary(political).unrestDice, 0);
  assert.equal(settlementControlSummary(political, { rawMorale: -1, includePolitics: false }).unrestDice, 1);
  const gallows = canonicalBuilding("gallows", "gallows");
  const guard = sample(10, -1, [gallows]);
  assert.deepEqual([guard.generalControl, guard.unrestOnlyControl, guard.unrestDice], [1, 1, 0]);
  const flat = (id, ceiling, capacity) => canonicalBuilding("gallows", id, { control: { generalFlat: 12, unrestOnlyFlat: 5, ceiling, capacity } });
  const mixed = sample(120, -30, [flat("low", -10, 200), flat("high", 0, 100), flat("none", null, 200)]);
  assert.deepEqual(mixed.sources.map((row) => row.usedCoverage), [100, 20, 0]);
  assert.deepEqual([mixed.institutionalProtection, mixed.crimeDice, mixed.unrestDice, mixed.unrestRiskPercent], [18, 0, 1, 17]);
  assert.equal(sample(101, -30, [flat("high", 0, 100)]).institutionalProtection, 20);
  const precinct = canonicalBuilding("guard-precinct", "sheriff-post-instance");
  const thinHolding = { people: { list: [deputy, ...population.slice(3)] },
    buildings: { list: [operationalDependency("guard-house"), operationalDependency("town-hall"), operationalDependency("construction-center"), precinct] } };
  assert.equal(settlementControlSummary(thinHolding).institutionalCoverage, 0, "default precinct requires two guards");
  precinct.workerProfile = sheriffPost.workerProfile;
  assert.equal(settlementControlSummary(thinHolding).sources[0]?.effectiveCapacity, 10, "one eligible worker cannot protect all 120 residents");
  const splitGuards = [1, 1, 1, 3, 8, 4].map((qd, index) => person(`split-guard-${index}`, {
    background: index === 0 ? "солдат" : "",
    workAllocations: [{ id: `sg-${index}`, sourceId: sheriffPost.id, functionId: "service:service", normalQd: qd, overtimeQd: 0 }]
  }));
  assert.equal(settlementControlSummary({ people: { list: splitGuards }, buildings: { list: [sheriffPost] }, finance: {} })
    .sources[0]?.effectiveCapacity, 10, "floating-point sum of 18 QD across six workers keeps full 10-resident coverage");

  for (const row of population.slice(1, 7)) {
    row.attributes = { ...row.attributes, wits: 4 };
    row.workAllocations = [{ id: `hq-${row.id}`, sourceId: "hq", functionId: "service:service", normalQd: 18, overtimeQd: 0 }];
  }
  population[1].background = "солдат";
  population[2].background = "ветеран";
  population[3].background = "сторож";
  population[4].background = "писарь";
  const headquarters = canonicalBuilding("main-headquarters", "hq");
  const headquartersDependencies = [
    operationalDependency("garrison-administration"),
    operationalDependency("military-academy"),
    operationalDependency("telegraph-station"),
    operationalDependency("construction-center")
  ];
  const hqControl = settlementControlSummary({ people: { list: population }, buildings: { list: [...headquartersDependencies, headquarters] }, finance: {} }, { rawMorale: -20 });
  assert.equal(hqControl.generalControl, 1, "the appointed Sheriff remains the only general-control source in this fixture");
  assert.equal(hqControl.unrestOnlyControl, 2, "Main Headquarters contributes only against unrest");
  assert.equal(hqControl.crimeDeficit, 2, "unrest-only Control never prevents theft checks");

  const normalized = normalizeSkyholdData({
    meta: { ...DEFAULT_SKYHOLD_DATA.meta },
    catalog: { buildings: [] },
    holdings: [{
      id: "snapshot-holding",
      name: "Snapshot",
      type: "settlement",
      people: { list: [person("living"), { ...person("dead"), dead: true }] },
      buildings: { list: [] },
      gm: {
        moraleSnapshot: {
          schema: 99,
          operationId: "op",
          periodKey: "period",
          ration: { tier: "enhanced", modifier: 99, diversityBonus: 99, fullySupplied: true },
          residents: {
            living: { ration: { tier: "hunger", value: -99 }, work: { value: 99, pay: 99, overtime: 99, conditions: 99, totalQd: 20, reason: "ok" } },
            dead: { ration: { tier: "enhanced", value: 1 }, work: { value: 1 } },
            missing: { ration: { tier: "normal", value: 0 }, work: { value: 0 } }
          }
        }
      }
    }]
  });
  const snapshot = normalized.holdings[0].gm.moraleSnapshot;
  assert.deepEqual(normalized.holdings[0].gm.moraleCaps, effectiveMoraleCaps());
  normalized.holdings[0].gm.moraleCaps = { leisureCap: 0, servicesCap: 0, leisureKindDefaultMax: 0 };
  assert.deepEqual(normalizeSkyholdData(normalized).holdings[0].gm.moraleCaps, normalized.holdings[0].gm.moraleCaps);
  assert.equal(snapshot.schema, 1);
  assert.equal(snapshot.ration.modifier, 9, "enhanced rations plus the approved diversity bonus allow a total of +9");
  assert.equal(snapshot.ration.diversityBonus, 7, "the diversity component remains bounded separately");
  assert.equal(snapshot.ration.fullySupplied, true);
  assert.equal(snapshot.residents.living.ration.value, -20);
  assert.equal(snapshot.residents.living.work.value, 3);
  assert.equal(snapshot.residents.living.work.pay, 2);
  assert.equal(snapshot.residents.living.work.overtime, 0);
  assert.deepEqual(Object.keys(snapshot.residents), ["living"], "snapshot normalization removes dead and missing resident rows");
  assert.deepEqual(normalizeSkyholdData(normalized).holdings[0].gm.moraleSnapshot, snapshot, "valid morale snapshot limits survive a reload");
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkSettlementEffectsCharacterization();
  console.log("FBL Skyhold settlement effects: QD-weighted work morale, pooled service coverage, negative repeats, weighted Control and morale snapshots passed.");
}
