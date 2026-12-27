import assert from "node:assert/strict";
import { SkyholdData } from "../data/store.js";
import { stableDataHash } from "../data/storage-commit.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { EconomyEventDomain } from "../apps/domains/events/economy-events.js";
import { buildTendayChangeSet } from "../engines/tenday/change-set.js";
import { hydrateTendayOperation } from "../engines/tenday/operation-payload.js";
import { projectStorageLogV74, projectTendayReportV74 } from "../engines/production/projection.js";
import { planTransportChain } from "../engines/transport/planner.js";
import { bookTransportOrder } from "../engines/transport/runtime.js";
import { createEconomyHarness, makeHolding } from "./economy-characterization-check.mjs";

const gmUser = { id: "gm-1", isGM: true };
const playerUser = { id: "player-1", isGM: false };
const chatMessages = [];

const savedGlobals = new Map(["game", "foundry", "ui", "Hooks", "CALENDARIA"].map((key) => [
  key,
  { exists: Object.hasOwn(globalThis, key), value: globalThis[key] }
]));

globalThis.game = { user: gmUser, settings: { get: () => undefined } };
globalThis.ui = { notifications: { warn() {}, info() {}, error() {} } };
globalThis.Hooks = { on: () => 1, off() {} };
globalThis.foundry = {
  utils: { deepClone: structuredClone },
  applications: { api: { ApplicationV2: class { async _prepareContext() { return {}; } async _onClose() {} }, HandlebarsApplicationMixin: (Base) => Base } },
  documents: {
    ChatMessage: {
      getSpeaker: (options) => options,
      getWhisperRecipients: () => [{ id: "gm-1" }],
      create: async (payload) => { chatMessages.push(payload); return payload; }
    }
  }
};

const { SkyholdTendayApp } = await import("../apps/tenday-app.js");
const { latestBuildingTendayReport, openBuilding, openTemplateBrowser } = await import("../apps/building-routes.js");
const { BuildingWindowV74 } = await import("../apps/buildings/building-window.js");
const { TemplateBrowserV74 } = await import("../apps/buildings/template-browser-v74.js");

function makeService(id, overrides = {}) {
  return {
    id,
    kind: "service",
    label: overrides.label ?? id,
    enabled: true,
    visibility: overrides.visibility ?? "public",
    fulfillsFunctions: overrides.fulfillsFunctions ?? ["income"],
    prerequisites: [],
    prerequisitesAny: [],
    minQd: overrides.minQd ?? 2,
    consumables: [],
    revenueMode: overrides.revenueMode ?? "fixed",
    fixedIncomeCopper: overrides.fixedIncomeCopper ?? 0,
    demandProfile: overrides.demandProfile ?? {},
    finance: { dailyRateCopper: 4, operatingUpkeepCopper: 2, ...(overrides.finance ?? {}) }
  };
}

function makeCraft(id, resourceId, overrides = {}) {
  return {
    id,
    kind: "craft",
    label: overrides.label ?? id,
    enabled: true,
    visibility: overrides.visibility ?? "public",
    recipe: { inputs: [], fuel: [], outputs: [{ resourceId, qty: 1 }], workQdTotal: 2, agingQd: 0, shelfLifeQd: null, ...(overrides.recipe ?? {}) },
    finance: { dailyRateCopper: 0, operatingUpkeepCopper: 0, ...(overrides.finance ?? {}) },
    runLimit: null,
    drainOnly: false,
    activeBatches: [],
    preferredRoomId: "outdoors"
  };
}

function createLiveHarness(initialData) {
  let state = normalizeSkyholdData(structuredClone(initialData));
  let commits = 0;
  let cycleCalls = 0;
  const oldView = SkyholdData.view;
  const oldGet = SkyholdData.get;
  const oldUpdate = SkyholdData.updateHolding;
  const oldSkip = SkyholdData.skipTransaction;
  SkyholdData.view = () => state;
  SkyholdData.get = () => structuredClone(state);
  SkyholdData.skipTransaction = (value) => ({ skippedTransaction: true, value });
  SkyholdData.updateHolding = async (holdingId, updater) => {
    const draft = structuredClone(state);
    const holding = draft.holdings.find((row) => String(row.id) === String(holdingId));
    const result = await updater(holding, draft);
    if (result?.skippedTransaction) return result.value;
    draft.meta = { ...(draft.meta ?? {}), revision: (Number(draft.meta?.revision) || 0) + 1 };
    state = normalizeSkyholdData(draft);
    commits += 1;
    return result;
  };
  const base = createEconomyHarness();
  const workflow = {
    ...base,
    ...EconomyEventDomain,
    _tendayReadinessContext: async () => ({ alerts: [] }),
    _schoolEducationContext: () => ({ active: false }),
    _prepareTendayRandomEvents: () => ({ entries: [], events: [], warnings: [] }),
    requestRender() {}
  };
  const origRunCycle = workflow._runTendayCycleV74;
  workflow._runTendayCycleV74 = async function (...args) {
    cycleCalls += 1;
    return origRunCycle.apply(this, args);
  };
  return {
    workflow,
    get data() { return state; },
    set data(next) { state = normalizeSkyholdData(structuredClone(next)); },
    get commits() { return commits; },
    get cycleCalls() { return cycleCalls; },
    reload() {
      state = normalizeSkyholdData(JSON.parse(JSON.stringify(state)));
      return state;
    },
    holding(id = state.holdings[0].id) {
      return state.holdings.find((row) => String(row.id) === String(id));
    },
    async prepare(qd = 40, operationId = `op-${commits + 1}`) {
      return workflow._prepareTendayOperation({
        holdingId: state.holdings[0].id,
        qd,
        dataView: state,
        operationId,
        preparedAt: `2026-12-12T00:0${commits}:00.000Z`
      });
    },
    async apply(prepared) {
      return workflow._applyPreparedTendayOperation(prepared);
    },
    async renderHistory(operation, user) {
      const prev = globalThis.game.user;
      globalThis.game.user = user;
      try {
        const holding = state.holdings[0];
        const app = new SkyholdTendayApp({ workflow, holdingId: holding.id });
        app.prepared = hydrateTendayOperation(operation, { holdingId: holding.id, holdingName: holding.name });
        app.phase = "history";
        return await app._prepareContext({});
      } finally {
        globalThis.game.user = prev;
      }
    },
    restore() {
      SkyholdData.view = oldView;
      SkyholdData.get = oldGet;
      SkyholdData.updateHolding = oldUpdate;
      SkyholdData.skipTransaction = oldSkip;
    }
  };
}

function buildScenarioData({ moneyCopper = 500 } = {}) {
  const base = makeHolding();
  base.id = "skyhold-3c2";
  base.name = "Скайхолд";
  base.visibility = "public";
  base.storage.moneyCopper = moneyCopper;
  base.storage.resources = [
    { id: "food-meat", resourceId: "preserved-meat", name: "Солонина", roomId: "outdoors", qty: 200,
      batches: [{ id: "lot-meat", qty: 200, ageQd: 0 }] }
  ];
  base.buildings.list = [
    {
      id: "public-hall",
      templateId: "guild-hall",
      name: "Ратушная мастерская",
      lifecycle: "active",
      condition: "intact",
      visibility: "public",
      labor: { version: 2, capacityQd: 80 },
      functions: { production: true, income: true },
      production: {
        version: 2,
        operations: [
          makeCraft("planks", "wood", { label: "Лесопилка", visibility: "public" }),
          makeService("court", { label: "Открытая пошлина", visibility: "public", fixedIncomeCopper: 9,
            finance: { dailyRateCopper: 4, operatingUpkeepCopper: 2 } }),
          makeService("black-ops", { label: "Тайная агентура", visibility: "gm", fulfillsFunctions: [], fixedIncomeCopper: 25,
            finance: { dailyRateCopper: 10, operatingUpkeepCopper: 6 } })
        ]
      }
    }
  ];
  base.people.list = [
    {
      id: "public-carpenter", name: "Плотник", age: 30, visibility: "public", volunteerLabor: true,
      workAllocations: [{ id: "a1", sourceId: "public-hall", functionId: "craft:planks", normalQd: 4, overtimeQd: 0 }]
    },
    {
      id: "public-clerk", name: "Писарь", age: 30, visibility: "public", volunteerLabor: false,
      workAllocations: [{ id: "a2", sourceId: "public-hall", functionId: "service:court", normalQd: 4, overtimeQd: 0 }]
    },
    {
      id: "secret-agent", name: "Секретный агент", age: 30, visibility: "public", volunteerLabor: false,
      workAllocations: [{ id: "a3", sourceId: "public-hall", functionId: "service:black-ops", normalQd: 4, overtimeQd: 0 }]
    }
  ];
  return { meta: { revision: 1, schemaVersion: 75, templateCatalogVersion: 22, sharedMarkets: { enabled: true } }, holdings: [base], catalog: { resources: [], eventRegions: [] } };
}

try {
  // 1. 40 QD and 80 QD live tenday -> Preview -> Apply -> reload -> verify identical history, chat, and storage log for GM vs Player
  {
    const h = createLiveHarness(buildScenarioData({ moneyCopper: 500 }));
    try {
      const p40 = await h.prepare(40, "live-40");
      assert.equal(p40.ok, true, p40.message);
      const callsAfterPreview = h.cycleCalls;
      assert.equal(callsAfterPreview, 1);

      const chatBefore = chatMessages.length;
      const applied = await h.apply(p40);
      assert.equal(applied.ok, true, applied.message);
      assert.equal(h.cycleCalls, callsAfterPreview, "Apply must NOT re-simulate the tenday cycle");
      assert.equal(chatMessages.length, chatBefore + 1, "Apply posts exactly one summary chat card");

      // Idempotent replay produces zero duplicate commits and zero duplicate chat cards
      const replay = await h.apply(p40);
      assert.equal(replay.ok, true);
      assert.equal(replay.replay, true);
      assert.equal(h.commits, 1);
      assert.equal(chatMessages.length, chatBefore + 1, "replay must not duplicate chat card");

      // Stale source/dependency hash check
      const pStale = await h.prepare(40, "stale-check");
      assert.equal(pStale.ok, true);
      h.data.holdings[0].storage.moneyCopper += 7;
      const staleApply = await h.apply(pStale);
      assert.equal(staleApply.ok, false);
      assert.equal(staleApply.stale, true, "Apply rejects stale dependencyHash");

      // Reload & compare Preview vs reloaded history
      h.reload();
      const op40 = h.holding().log.find((row) => row.operationId === "live-40");
      assert.ok(op40, "40 QD tenday operation persisted in holding log");
      const hydrated40 = hydrateTendayOperation(op40, { holdingId: h.holding().id, holdingName: h.holding().name });
      assert.deepEqual(hydrated40.report.production, p40.report.production, "reloaded 40 QD history preserves exact v74 production report");

      // Public chat card hides hidden GM service ("Тайная агентура" / +25 income / -6 upkeep / -20 wage)
      const chatHtml = chatMessages.at(-1).content;
      assert.equal(chatHtml.includes("Тайная агентура"), false);
      assert.equal(chatHtml.includes("black-ops"), false);
      assert.equal(chatHtml.includes("25"), false, "hidden GM income must not leak into public chat totals");

      // GM vs player history window & storage log
      const gmCtx = await h.renderHistory(op40, gmUser);
      const playerCtx = await h.renderHistory(op40, playerUser);
      assert.ok(JSON.stringify(gmCtx.economySections).includes("Тайная агентура") || JSON.stringify(gmCtx.economySections).includes("25"));
      assert.equal(JSON.stringify(playerCtx).includes("Тайная агентура"), false, "player history UI must not leak hidden GM operation");
      assert.equal(JSON.stringify(playerCtx).includes("black-ops"), false);
      const gmLog = projectStorageLogV74(h.holding(), gmUser);
      const playerLog = projectStorageLogV74(h.holding(), playerUser);
      assert.ok(gmLog.length > playerLog.length, "GM storage log includes hidden service entries");
      assert.equal(JSON.stringify(playerLog).includes("black-ops"), false, "player storage log excludes hidden service entries");

      // 80 QD batch -> Preview -> Apply -> reload
      const p80 = await h.prepare(80, "live-80");
      assert.equal(p80.ok, true, p80.message);
      assert.equal(p80.report.production.periods.length, 2, "80 QD combines both periods");
      const applied80 = await h.apply(p80);
      assert.equal(applied80.ok, true);
      h.reload();
      const op80 = h.holding().log.find((row) => row.operationId === "live-80");
      const hydrated80 = hydrateTendayOperation(op80, { holdingId: h.holding().id, holdingName: h.holding().name });
      assert.deepEqual(hydrated80.report.production, p80.report.production, "reloaded 80 QD history matches Preview production report");
      assert.equal(h.holding().gm.calendaria.lastQd, 120);
      const playerReport80 = projectTendayReportV74(h.holding(), hydrated80.report, playerUser);
      assert.equal(JSON.stringify(playerReport80).includes("black-ops"), false);
    } finally {
      h.restore();
    }
  }

  // 2. Delete hidden paid service of a public building AFTER tenday 1 (debt!), reload, settle carried debt in tenday 2
  {
    const h = createLiveHarness(buildScenarioData({ moneyCopper: 0 }));
    try {
      const p1 = await h.prepare(40, "debt-p1");
      assert.equal(p1.ok, true, p1.message);
      assert.ok(p1.report.finance.outstandingCopper > 0, "empty treasury creates carried-over debt for hidden service");
      assert.equal((await h.apply(p1)).ok, true);

      // Delete hidden paid service ("black-ops") from public building and refill treasury
      const updated = structuredClone(h.data);
      const hall = updated.holdings[0].buildings.list.find((b) => b.id === "public-hall");
      hall.production.operations = hall.production.operations.filter((op) => op.id !== "black-ops");
      updated.holdings[0].people.list.find((p) => p.id === "secret-agent").workAllocations = [];
      updated.holdings[0].storage.moneyCopper = 500;
      h.data = updated;
      h.reload();

      // Historical view of Tenday 1 after deleting hidden service still hides it from player
      const op1 = h.holding().log.find((row) => row.operationId === "debt-p1");
      const playerCtx1 = await h.renderHistory(op1, playerUser);
      assert.equal(JSON.stringify(playerCtx1).includes("black-ops"), false);
      assert.equal(JSON.stringify(playerCtx1).includes("Тайная агентура"), false);

      // Tenday 2 settles the carried-over operating upkeep debt + wage debt of the deleted hidden service!
      const p2 = await h.prepare(40, "debt-p2");
      assert.equal(p2.ok, true, p2.message);
      const hiddenPaid = p2.report.ledger.filter((row) => row.domain === "treasury" && row.visibility === "gm" && row.qty < 0);
      assert.ok(hiddenPaid.length >= 2, "carried-over operating upkeep and wage debt of deleted hidden service are paid and tagged visibility=gm");
      assert.equal((await h.apply(p2)).ok, true);
      h.reload();

      const op2 = h.holding().log.find((row) => row.operationId === "debt-p2");
      const gmCtx2 = await h.renderHistory(op2, gmUser);
      const playerCtx2 = await h.renderHistory(op2, playerUser);
      const gmFinanceRows = gmCtx2.economySections.find((section) => section.key === "finance")?.rows ?? [];
      assert.ok(gmFinanceRows.some((row) => String(row.text).includes("Секретный агент") && String(row.text).includes("оплачено")),
        "GM history shows settled carried wage debt of deleted hidden service");
      assert.ok(gmFinanceRows.some((row) => String(row.text).includes("эксплуатация") && String(row.text).includes("оплачено")),
        "GM history shows settled carried operating upkeep debt of deleted hidden service");
      assert.equal(playerCtx2.economySections.some((section) => section.key === "finance"), false,
        "player history excludes GM finance breakdown");
      assert.equal(JSON.stringify(playerCtx2).includes("black-ops"), false, "settled carried debt of deleted hidden service stays hidden in player history");
      assert.equal(JSON.stringify(chatMessages.at(-1).content).includes("black-ops"), false, "settled carried debt stays hidden in public chat");
      const gmLog2 = projectStorageLogV74(h.holding(), gmUser);
      const playerLog2 = projectStorageLogV74(h.holding(), playerUser);
      assert.ok(gmLog2.some((row) => row.functionId === "service:black-ops"), "GM storage log retains settled hidden service payment");
      assert.equal(playerLog2.some((row) => row.functionId === "service:black-ops" || row.visibility === "gm"), false,
        "player storage log hides carried debt settlement of deleted hidden service");
    } finally {
      h.restore();
    }
  }

  // 3. 80 QD batch stop on period #2 (transport needsResolution) -> ZERO writes to period #1, markets, transport, or chat
  {
    const raw = buildScenarioData({ moneyCopper: 1000 });
    raw.catalog.eventRegions = [
      { value: "home", label: "Home", marketTransportModes: ["airship"], marketLinks: [{ target: "port", distanceKm: 40, mode: "airship", risk: 0 }] },
      { value: "port", label: "Port", marketTransportModes: ["airship"], marketLinks: [{ target: "home", distanceKm: 40, mode: "airship", risk: 0 }] }
    ];
    raw.holdings[0].overview = { ...(raw.holdings[0].overview ?? {}), region: "home" };
    raw.meta.transportV2 = { version: 2, clockQd: 0, runs: [] };
    const riskyPeriod2Service = {
      id: "p2-risk", kind: "regular", from: "port", to: "home",
      firstQd: 45, intervalQd: 40, capacity: 100, loadingQd: 1, travelQd: 4, unloadingQd: 1, dispatchCopper: 5, riskBps: 10000
    };
    const cargo = [{ lotId: "p2-wood", resourceId: "wood", name: "wood", qty: 5, unitLoad: 1, unitCopper: 2 }];
    const plan = planTransportChain({ cargo, services: [riskyPeriod2Service], runs: raw.meta.transportV2.runs });
    bookTransportOrder({
      state: raw.meta.transportV2,
      holding: raw.holdings[0],
      services: [riskyPeriod2Service],
      plan,
      id: "order-p2-stop",
      direction: "inbound",
      commercial: { targetRoomId: "outdoors" }
    });
    const h = createLiveHarness(raw);
    try {
      const beforeHash = stableDataHash(h.data);
      const chatBefore = chatMessages.length;
      const blocked = await h.prepare(80, "batch-p2-stop");
      assert.equal(blocked.ok, false);
      assert.equal(blocked.blocked, true);
      assert.ok(Array.isArray(blocked.transportReview) && blocked.transportReview.length > 0, "period #2 incident returns transportReview shape for tenday-app");
      assert.equal(stableDataHash(h.data), beforeHash, "period #2 stop leaves period #1 holding, markets, and transport completely untouched");
      assert.equal(h.commits, 0);
      assert.equal(chatMessages.length, chatBefore, "period #2 stop posts zero chat messages");
    } finally {
      h.restore();
    }
  }

  // 4. CodeRabbit PR #39 R3 regressions:
  //    (a) Soldier & sheriff fixed-role wages + builder & soldier morale assignments
  //    (b) Construction appendLedger updates report.ledgerTotals & report.ledgerCount
  //    (c) Unpaid carried-over debts (allocation.skipped) stay visible in report.finance.obligations
  //    (d) v74 School (service:education) awards school-milestone when crossing a 240-day year boundary
  {
    const raw = buildScenarioData({ moneyCopper: 1000 });
    const hData = raw.holdings[0];
    hData.gm = { ...(hData.gm ?? {}), calendaria: { lastQd: 920 } };
    hData.storage.resources.push({ id: "build-wood", resourceId: "wood", name: "Дерево", roomId: "outdoors", qty: 20,
      batches: [{ id: "lot-build-wood", qty: 20, ageQd: 0 }] });
    hData.constructionCrews = [{ id: "crew-1", name: "Бригада", memberIds: ["builder-1", "builder-2"], leaderId: "foreman-1" }];
    hData.buildings.list.push(
      {
        id: "school-v74", templateId: "school", name: "Школа", lifecycle: "active", condition: "intact", visibility: "public",
        labor: { version: 2, capacityQd: 36 }, functions: { culture: true },
        production: {
          version: 2,
          operations: [makeService("education", { label: "Обучение", fulfillsFunctions: ["culture"], minQd: 4, revenueMode: "none",
            finance: { dailyRateCopper: 4, operatingUpkeepCopper: 0 } })]
        }
      },
      {
        id: "site-v74", templateId: "storage-barn", name: "Стройка", constructionStatus: "building", lifecycle: "building", condition: "intact", visibility: "public",
        constructionCrewId: "crew-1", buildProgress: 0, buildTarget: 3, buildDifficulty: 0,
        materialCosts: [{ resourceId: "wood", qty: 6 }],
        labor: { version: 2, capacityQd: 0 }, functions: { storage: true },
        production: { version: 2, operations: [] }
      }
    );
    hData.people.list.push(
      { id: "soldier-1", name: "Солдат", age: 25, workAssignment: "soldier", workAllocations: [] },
      { id: "sheriff-1", name: "Шериф", age: 35, workAssignment: "sheriff", wageDailyOverrideCopper: 10, workAllocations: [] },
      { id: "builder-1", name: "Строитель 1", age: 28, workAllocations: [] },
      { id: "builder-2", name: "Строитель 2", age: 29, workAllocations: [] },
      { id: "foreman-1", name: "Прораб", age: 40, traitsText: "Лидер", attributes: { wits: 4, empathy: 4 }, workAllocations: [] },
      { id: "teacher-1", name: "Учитель", age: 32, background: "Учитель", volunteerLabor: true,
        workAllocations: [{ id: "t1", sourceId: "school-v74", functionId: "service:education", normalQd: 4, overtimeQd: 0 }] },
      { id: "pupil-1", name: "Ученик", age: 5, race: "Человек", attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
        educationMilestones: [], notes: "" }
    );
    const h = createLiveHarness(raw);
    try {
      // Wire real _schoolEducationContext instead of stub for this scenario
      h.workflow._schoolEducationContext = EconomyEventDomain._schoolEducationContext.bind(h.workflow);
      let recordedAssignments = null;
      const origMorale = h.workflow._recordTendayMoraleSnapshot;
      h.workflow._recordTendayMoraleSnapshot = function (owner, report, context, opts) {
        recordedAssignments = context?.plannedAssignmentsByWorkerId ?? null;
        return origMorale?.call(this, owner, report, context, opts);
      };
      const origRandom = Math.random;
      Math.random = () => 0.99;
      let prepared;
      try {
        prepared = await h.prepare(40, "r3-regressions");
      } finally {
        Math.random = origRandom;
      }
      assert.equal(prepared.ok, true, prepared.message);

      // (a) Soldier (18*12/2 = 108) & sheriff (18*10/2 = 90) paid + builder & soldier present in morale assignments
      const soldierOb = prepared.report.finance.obligations.find((row) => row.recipientId === "soldier-1");
      const sheriffOb = prepared.report.finance.obligations.find((row) => row.recipientId === "sheriff-1");
      assert.equal(soldierOb?.paidCopper, 108, "soldier with empty workAllocations must accrue and receive military wage");
      assert.equal(sheriffOb?.paidCopper, 90, "sheriff with wageDailyOverrideCopper must accrue and receive wage");
      assert.ok(recordedAssignments?.has("builder-1"), "construction workers must be included in morale assignments map");
      assert.ok(recordedAssignments?.has("soldier-1"), "fixed-role soldiers must be included in morale assignments map");

      // (b) Construction appendLedger updates report.ledgerTotals & report.ledgerCount
      const constructionRows = prepared.report.ledger.filter((row) => row.domain === "construction" && row.kind === "resource" && row.qty < 0);
      assert.ok(constructionRows.length >= 1, "construction stage debited wood in ledger");
      const manualTotals = prepared.report.ledger.filter((r) => !r.meta?.internalTransfer && r.kind === "resource" && r.qty < 0)
        .reduce((sum, r) => sum + Math.abs(r.qty), 0);
      assert.equal(prepared.report.ledgerTotals.resourcesOut, manualTotals, "construction debit updates report.ledgerTotals.resourcesOut");
      assert.equal(prepared.report.ledgerCount, prepared.report.ledger.length, "construction debit updates report.ledgerCount");

      // (d) v74 School (service:education) grants school-milestone across 920 -> 960 QD year boundary
      const pupil = prepared.preparedHolding.people.list.find((p) => p.id === "pupil-1");
      assert.equal(pupil.age, 6);
      assert.deepEqual(pupil.educationMilestones, ["child-third-1"], "v74 school using service:education must award school milestone");
    } finally {
      h.restore();
    }

    // (c) Unpaid carried-over debt (allocation.skipped) remains visible in report.finance.obligations when treasury is 0
    const debtRaw = buildScenarioData({ moneyCopper: 0 });
    debtRaw.holdings[0].finance = {
      obligations: [{
        id: "finance-obligation:wage:resident:public-clerk:public-clerk:none:tenday%3A0",
        kind: "wage", recipientKind: "resident", recipientId: "public-clerk", sourceId: "public-clerk",
        periodKey: "tenday:0", periodIndex: 0, dueCopper: 10, paidCopper: 0, waivedCopper: 0, outstandingCopper: 10, status: "unpaid"
      }]
    };
    const hDebt = createLiveHarness(debtRaw);
    try {
      const debtPrepared = await hDebt.prepare(40, "r3-unpaid-skipped");
      assert.equal(debtPrepared.ok, true, debtPrepared.message);
      assert.ok(debtPrepared.report.finance.obligations.some((row) => row.id.includes("public-clerk") && row.outstandingCopper === 10),
        "unpaid carried-over debt in allocation.skipped must remain listed in report.finance.obligations");
      assert.ok(Array.isArray(debtPrepared.report.finance.upkeepSkipped), "report.finance exposes upkeepSkipped");
      assert.ok(debtPrepared.report.treasury.lines.some((line) => line.includes("Обязательства:")),
        "report.treasury.lines retains the obligation summary line");
    } finally {
      hDebt.restore();
    }
  }

  // 5. Phase-A audit parity regressions:
  //    (a) reconcileFinanceObligationOrphans marks debts of removed residents/buildings orphaned
  //    (b) settleProductionDemand prunes sold-out items (no qty=0 ghosts)
  //    (c) change-set.js reports v74 craftBatches & agriculture phase changes
  //    (d) _projectTendayFood projects v74 food production
  {
    const raw = buildScenarioData({ moneyCopper: 0 });
    const hData = raw.holdings[0];
    hData.finance = {
      obligations: [{
        id: "finance-obligation:wage:resident:gone-worker:gone-worker:none:tenday%3A0",
        kind: "wage", recipientKind: "resident", recipientId: "gone-worker", sourceId: "gone-worker",
        periodKey: "tenday:0", periodIndex: 0, dueCopper: 15, paidCopper: 0, waivedCopper: 0, outstandingCopper: 15, status: "unpaid"
      }]
    };
    hData.buildings.list.push(
      {
        id: "open-craft-shop", name: "Мастерская партий", lifecycle: "active", condition: "intact", visibility: "public",
        labor: { version: 2, capacityQd: 40 }, functions: { production: true },
        production: {
          version: 2,
          operations: [makeCraft("slow-craft", "wood", { recipe: { inputs: [], fuel: [], outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 4, agingQd: 0, shelfLifeQd: null } })]
        }
      },
      {
        id: "item-stall", name: "Лавка предметов", lifecycle: "active", condition: "intact", visibility: "public",
        labor: { version: 2, capacityQd: 40 }, functions: { income: true },
        production: {
          version: 2,
          operations: [makeService("sell-items", {
            label: "Продажа предметов", fulfillsFunctions: ["income"], minQd: 1, revenueMode: "internal-demand",
            demandProfile: { throughputUnits: 10, demandSource: "market-flow", demandBudgetBaseCopper: 100, sourceIds: ["market-flow"] },
            finance: { dailyRateCopper: 0, operatingUpkeepCopper: 0 }
          })]
        }
      },
      {
        id: "bakery-food", name: "Пекарня", lifecycle: "active", condition: "intact", visibility: "public",
        labor: { version: 2, capacityQd: 40 }, functions: { production: true },
        production: {
          version: 2,
          operations: [makeCraft("bake-bread", "bread", { recipe: { inputs: [], fuel: [], outputs: [{ resourceId: "bread", qty: 5 }], workQdTotal: 1, agingQd: 0, shelfLifeQd: 40 } })]
        }
      }
    );
    hData.people.list.push(
      { id: "slow-crafter", name: "Ремесленник", age: 30, volunteerLabor: true,
        workAllocations: [{ id: "sc1", sourceId: "open-craft-shop", functionId: "craft:slow-craft", normalQd: 2, overtimeQd: 0 }] },
      { id: "item-seller", name: "Лавочник", age: 30, volunteerLabor: true,
        workAllocations: [{ id: "is1", sourceId: "item-stall", functionId: "service:sell-items", normalQd: 2, overtimeQd: 0 }] },
      { id: "baker-food", name: "Пекарь", age: 30, volunteerLabor: true,
        workAllocations: [{ id: "bf1", sourceId: "bakery-food", functionId: "craft:bake-bread", normalQd: 2, overtimeQd: 0 }] }
    );
    hData.storage.items = [{
      id: "sold-out-sword", name: "Меч", qty: 1, forSale: true, roomId: "outdoors",
      itemData: { name: "Меч", system: { quantity: 1, cost: "10 C" } }
    }];
    const h = createLiveHarness(raw);
    try {
      const prepared = await h.prepare(40, "audit-parity-5");
      assert.equal(prepared.ok, true, prepared.message);
      // (a) Orphaned obligation reconciled
      assert.ok(prepared.report.finance.orphanedIds.includes("finance-obligation:wage:resident:gone-worker:gone-worker:none:tenday%3A0"),
        "debt of removed resident must be reconciled as orphaned");
      assert.equal(prepared.preparedHolding.finance.obligations.find((o) => o.recipientId === "gone-worker")?.orphaned, true);
      // (b) Sold-out item pruned from holding.storage.items
      assert.equal(prepared.report.trade.sold, 1);
      assert.equal(prepared.preparedHolding.storage.items.length, 0, "sold-out item must be removed instead of leaving a qty=0 ghost");
      // (c) change-set.js reports v74 craftBatches change
      const shopDiff = prepared.changeSet.buildings.find((row) => row.id === "open-craft-shop");
      assert.ok(shopDiff?.changes?.some((c) => c.key === "craftBatches" && c.before === 0 && c.after === 1),
        "change-set.js must surface v74 active craft batch changes");
      // (d) _projectTendayFood includes v74 bakery output (200 existing meat + 10 fresh bread = 210)
      const projected = await h.workflow._projectTendayFood(h.holding());
      assert.equal(projected.available, 210, "_projectTendayFood must include v74 food production");
    } finally {
      h.restore();
    }
  }

  // 6. PR #39 audit regressions: building-routes lastReport hydration/projection, window deduplication, tenday-app work filtering
  {
    const h = createLiveHarness(buildScenarioData({ moneyCopper: 500 }));
    try {
      const missingApp = new SkyholdTendayApp({ workflow: h.workflow, holdingId: "missing-holding" });
      const missing = await missingApp._prepareContext({});
      assert.equal(missing.isError, true);
      assert.equal(missing.holdingMissing, true);

      const p = await h.prepare(40, "audit-routes-6");
      assert.equal(p.ok, true);
      p.report.work.push(
        "Политика: тайное влияние +1.",
        "Мастерская: Политика (-5%): потеряно 1 из 20 ед. выпуска.",
        "Мастерская: возврат сырья — Wood +1.",
        "Агентство Найма: за месяц создана подсказка для решения ГМа о кандидатах.",
        "Агентство Найма (черновик ГМа): Агентство Найма (Специалисты и учёные): добавлено в черновик ГМа заявок — 2."
      );
      const applied = await h.apply(p);
      assert.equal(applied.ok, true);
      const savedHolding = h.holding();
      const gmLast = latestBuildingTendayReport(savedHolding, gmUser);
      const playerLast = latestBuildingTendayReport(savedHolding, playerUser);
      assert.ok(gmLast?.production?.operations?.some((row) => row.functionId === "service:black-ops"), "GM lastReport hydrates full tenday log");
      assert.equal(playerLast?.production?.operations?.some((row) => row.functionId === "service:black-ops"), false,
        "player lastReport hides GM-only operations");
      assert.ok(playerLast?.production?.operations?.some((row) => row.functionId === "service:court"),
        "player lastReport still receives visible operations");

      // tenday-app player context filters GM politics (when disabled) & hiring-agency hints from report.work
      savedHolding.gm.playersCanViewPolitics = false;
      const opEntry = savedHolding.log.find((row) => row.operationId === "audit-routes-6");
      const playerCtx = await h.renderHistory(opEntry, playerUser);
      const playerText = JSON.stringify(playerCtx);
      assert.equal(playerText.includes("тайное влияние"), false, "player tenday report must hide politics when playersCanViewPolitics is false");
      assert.equal(playerText.includes("Политика (-5%)"), false, "player tenday report must hide craft politics loss when playersCanViewPolitics is false");
      assert.equal(playerText.includes("возврат сырья"), false, "player tenday report must hide political input refund when playersCanViewPolitics is false");
      assert.equal(playerText.includes("подсказка для решения ГМа"), false, "player tenday report must hide GM hiring-agency hint");
      assert.equal(playerText.includes("Агентство Найма (черновик ГМа)"), false, "player tenday report must hide GM hiring-agency draft notice");

      // Window deduplication for openBuilding & openTemplateBrowser
      const origBldRender = BuildingWindowV74.prototype.render;
      const origTplRender = TemplateBrowserV74.prototype.render;
      let bldRenders = 0, tplRenders = 0;
      BuildingWindowV74.prototype.render = async function () { bldRenders += 1; this.rendered = true; return this; };
      TemplateBrowserV74.prototype.render = async function () { tplRenders += 1; this.rendered = true; return this; };
      try {
        const w1 = await openBuilding({ holdingId: savedHolding.id, buildingId: "public-hall", standard: true });
        const w2 = await openBuilding({ holdingId: savedHolding.id, buildingId: "public-hall", standard: true });
        assert.equal(w1, w2, "openBuilding must reuse already-open BuildingWindowV74 for same holding/building");
        assert.equal(bldRenders, 2);
        const t1 = await openTemplateBrowser({ holdingId: savedHolding.id });
        const t2 = await openTemplateBrowser({ holdingId: savedHolding.id });
        assert.equal(t1, t2, "openTemplateBrowser must reuse already-open TemplateBrowserV74 for same holding");
        assert.equal(tplRenders, 2);
        BuildingWindowV74.instances.delete(w1);
        TemplateBrowserV74.instances.delete(t1);
      } finally {
        BuildingWindowV74.prototype.render = origBldRender;
        TemplateBrowserV74.prototype.render = origTplRender;
      }
    } finally {
      h.restore();
    }
  }

  {
    const field = (phase, phaseProgressQd, harvestedQty = 0) => ({
      buildings: { list: [{ id: "field", production: { operations: [
        { id: "crop", kind: "agriculture", phase, phaseProgressQd, harvestedQty }
      ] } }] }
    });
    const agriculture = (before, after) => buildTendayChangeSet(before, after).buildings[0].changes.find((row) => row.key === "agriculture");
    const growth = agriculture(field("growing", 1), field("growing", 41));
    assert.equal(growth.beforeText, "Рост (1 QD)");
    assert.equal(growth.afterText, "Рост (41 QD)");
    const harvest = agriculture(field("harvesting", 0, 2), field("harvesting", 0, 7));
    assert.equal(harvest.beforeText, "Уборка (0 QD, собрано: 2)");
    assert.equal(harvest.afterText, "Уборка (0 QD, собрано: 7)");
  }

  console.log("Production v74 stage 3C-2: live tenday 40/80 QD, Apply/reload parity, deleted hidden service debt visibility, and period-2 stop passed.");
} finally {
  for (const [key, { exists, value }] of savedGlobals) {
    if (exists) globalThis[key] = value;
    else delete globalThis[key];
  }
}
