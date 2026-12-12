import assert from "node:assert/strict";
import { SkyholdData } from "../data/store.js";
import { stableDataHash } from "../data/storage-commit.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { EconomyEventDomain } from "../apps/domains/events/economy-events.js";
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
    demandProfile: {},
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
  return { meta: { revision: 1, schemaVersion: 74, templateCatalogVersion: 21, sharedMarkets: { enabled: true } }, holdings: [base], catalog: { resources: [], eventRegions: [] } };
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

  console.log("Production v74 stage 3C-2: live tenday 40/80 QD, Apply/reload parity, deleted hidden service debt visibility, and period-2 stop passed.");
} finally {
  for (const [key, { exists, value }] of savedGlobals) {
    if (exists) globalThis[key] = value;
    else delete globalThis[key];
  }
}
