import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import assert from "node:assert/strict";
import { SkyholdData, registerBuildingOperationExecutor, requestBuildingOperation } from "../data/store.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { createSkyholdSplitStorage } from "../data/split-storage.js";
import { prepareSkyholdCommit } from "../data/commit-preparation.js";
import { MODULE_ID, SETTING_DATA, SETTING_META, SETTING_HOLDINGS, SETTING_CATALOG } from "../data/constants.js";
import { instantiateBuildingV74 } from "../data/v74/building-catalog.js";
import { createBuildingOperationExecutor } from "../apps/building-operation-executor.js";
import { getSkyholdDomainOwner, getSkyholdManager, registerSkyholdAppClass } from "../apps/registry.js";

// Run the real unique-building registry, command executor and split persistence
// with in-memory settings; this does not start Foundry or touch world data.
const previous = Object.fromEntries(["foundry", "game", "ui", "Handlebars"].map(key => [key, globalThis[key]]));
const original = { get: SkyholdData.get, view: SkyholdData.view, transaction: SkyholdData.transaction };
const rendered = [];
let failNextRender = false;
class Application {
  async _prepareContext() { return {}; }
  async render() {
    rendered.push(this);
    if (failNextRender) {
      failNextRender = false;
      throw new Error("test template failure");
    }
    this.rendered = true;
    return this;
  }
}

try {
  const gmUser = { id: "gm-1", isGM: true, active: true };
  const playerUser = { id: "player-1", isGM: false, active: true };
  const users = new Map([[gmUser.id, gmUser], [playerUser.id, playerUser]]);
  globalThis.ui = { notifications: { warn() {}, error() {}, info() {} } };
  globalThis.Handlebars = { partials: {}, registerHelper() {} };
  globalThis.game = {
    user: gmUser,
    users: Object.assign([...users.values()], {
      get: id => users.get(id),
      contents: [...users.values()]
    })
  };
  globalThis.foundry = {
    applications: {
      api: { ApplicationV2: Application, HandlebarsApplicationMixin: Base => Base },
      handlebars: { loadTemplates: async () => {} }
    }
  };
  const { registerBuiltinUniqueBuildings } = await import("../apps/unique-buildings/builtins.js");
  const { openUniqueBuilding } = await import("../apps/unique-buildings/registry.js");
  const { SkyholdMedicalBuildingApp } = await import("../apps/unique-buildings/medical-app.js");
  const { SkyholdFastiShopApp } = await import("../apps/unique-buildings/fasti-shop-app.js");
  registerBuiltinUniqueBuildings();

  const seed = structuredClone(DEFAULT_SKYHOLD_DATA);
  for (const kind of ["medical", "fasti-shop"]) seed.catalog.buildings.push({
    id: `audit-${kind}`, name: `Original ${kind}`, special: { kind }, img: "before.webp", materialCosts: []
  });
  const root = normalizeSkyholdData(seed);
  const holding = root.holdings[0];
  holding.gm.playersCanEditBuildings = false;
  holding.buildings.list.push(
    { id: "audit-instance", name: "Original instance", img: "med.webp", special: { kind: "medical" },
      functions: { medical: true }, medical: { enabled: true, maxPatients: 4 }, materialCosts: [] },
    { id: "audit-fasti", name: "Original fasti", img: "fasti.webp", special: { kind: "fasti-shop" }, materialCosts: [] }
  );
  const values = new Map([[SETTING_DATA, root], [SETTING_META, root.meta], [SETTING_HOLDINGS, root.holdings], [SETTING_CATALOG, root.catalog]]);
  const settings = {
    get(moduleId, key) { assert.equal(moduleId, MODULE_ID); return structuredClone(values.get(key)); },
    async set(moduleId, key, value) { assert.equal(moduleId, MODULE_ID); values.set(key, structuredClone(value)); return value; }
  };
  let storage = createSkyholdSplitStorage({ settings });
  const scopes = [];
  SkyholdData.get = () => storage.getData();
  SkyholdData.view = () => storage.getData();
  SkyholdData.transaction = async (updater, options) => {
    const draft = storage.getData();
    let skipped = false;
    let skippedValue;
    const result = await updater(draft, {
      skip(value) { skipped = true; skippedValue = value; return value; }
    });
    if (skipped) return skippedValue;
    const prepared = prepareSkyholdCommit(draft, options);
    await storage.persistData(prepared.data, { normalized: true, scope: prepared.scope });
    scopes.push(options.scope);
    // A new reader exposes accidental cache-only success and mimics reload.
    storage = createSkyholdSplitStorage({ settings });
    return result;
  };
  const executeBuilding = createBuildingOperationExecutor({ whisper: async () => {} });
  registerBuildingOperationExecutor(executeBuilding);

  const event = currentTarget => ({ currentTarget, preventDefault() {}, stopPropagation() {} });

  // 1. Unique building templates edit through gm-template-modify with catalog isolation and GM gate.
  for (const kind of ["medical", "fasti-shop"]) {
    const templateId = `audit-${kind}`;
    const readTemplate = () => SkyholdData.get().catalog.buildings.find(row => row.id === templateId);
    const holdingsBefore = structuredClone(SkyholdData.get().holdings);

    const patchName = await requestBuildingOperation({
      type: "gm-template-modify", action: "patch", expectedRevision: SkyholdData.get().meta.revision,
      args: { templateId, patch: { name: `Edited ${kind}` } }
    });
    assert.equal(patchName.ok, true);
    assert.equal(readTemplate().name, `Edited ${kind}`, "editing a unique template field must survive a fresh split-storage read");

    const patchMaterials = await requestBuildingOperation({
      type: "gm-template-modify", action: "patch", expectedRevision: SkyholdData.get().meta.revision,
      args: { templateId, patch: { materialCosts: [{ resourceId: "timber", qty: 2 }] } }
    });
    assert.equal(patchMaterials.ok, true);
    assert.equal(readTemplate().materialCosts.length, 1, "structural template changes must persist in the catalog");

    const patchImage = await requestBuildingOperation({
      type: "gm-template-modify", action: "patch", expectedRevision: SkyholdData.get().meta.revision,
      args: { templateId, patch: { img: "" } }
    });
    assert.equal(patchImage.ok, true);
    assert.equal(readTemplate().img, "", "unique template image changes must persist in the catalog");
    assert.deepEqual(SkyholdData.get().holdings, holdingsBefore, "template changes cannot rewrite placed buildings");
    assert.deepEqual(scopes.slice(-3), ["catalog", "catalog", "catalog"]);

    const writeCount = scopes.length;
    await assert.rejects(executeBuilding({
      operationId: `player-template-${kind}`, type: "gm-template-modify", action: "patch",
      expectedRevision: SkyholdData.get().meta.revision,
      args: { templateId, patch: { name: "Forbidden edit" } }
    }, { senderId: playerUser.id, remote: true }));
    assert.equal(scopes.length, writeCount, "players must never mutate unique templates");
  }

  // 2. Real unique-building factory opens the right subclasses for placed instances.
  const shopOptions = { holdingId: holding.id, buildingId: "audit-fasti" };
  const logError = console.error, notifyError = globalThis.ui.notifications.error;
  const failures = [], notices = [];
  try {
    console.error = (_, error) => failures.push(error);
    globalThis.ui.notifications.error = message => notices.push(message);
    failNextRender = true;
    const failed = openUniqueBuilding(shopOptions);
    assert.equal(openUniqueBuilding(shopOptions), failed, "a second click during opening must not duplicate the window");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(SkyholdFastiShopApp.instances.has(failed), false, "failed initial render must not block reopening");
    assert.equal(failures[0]?.message, "test template failure");
    assert.equal(notices.length, 1);
  } finally {
    console.error = logError;
    globalThis.ui.notifications.error = notifyError;
  }
  const openedFasti = openUniqueBuilding({ holdingId: holding.id, buildingId: "audit-fasti" });
  assert.equal(rendered.at(-1), openedFasti);
  assert.equal(openedFasti.rendered, true, "the next click must retry rendering");
  assert.ok(openedFasti instanceof SkyholdFastiShopApp, "factory must open SkyholdFastiShopApp for fasti-shop");
  const app = openUniqueBuilding({ holdingId: holding.id, buildingId: "audit-instance" });
  assert.ok(app instanceof SkyholdMedicalBuildingApp, "factory must open SkyholdMedicalBuildingApp for medical");
  const originalReturn = app.returnTo;
  const previousDocument = globalThis.document;
  try {
    const makeFrame = (zIndex) => {
      const frame = { isConnected: true, style: { zIndex: String(zIndex) }, closest: () => frame };
      return frame;
    };
    const uniqueFrame = makeFrame(100);
    const settingsFrame = makeFrame(104);
    globalThis.document = { querySelectorAll: () => [uniqueFrame, settingsFrame] };
    app.element = uniqueFrame;
    app.minimized = true;
    let maximized = 0;
    let foundryMaxZ = 101;
    app.maximize = async () => { maximized += 1; app.minimized = false; };
    app.bringToFront = () => { uniqueFrame.style.zIndex = String(++foundryMaxZ); };
    assert.equal(openUniqueBuilding({ holdingId: holding.id, buildingId: "audit-instance", returnTo: () => {} }), app,
      "reopening the same building must preserve the open editor");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(maximized, 1, "reopening a minimized unique window must restore it");
    assert.ok(Number(uniqueFrame.style.zIndex) > Number(settingsFrame.style.zIndex),
      "reopening a unique window from BuildingWindowV74 must raise its frame above bringWindowFrameToFront z-index");
    assert.equal(app.returnTo, originalReturn, "raising a parent from its own settings must not create a return cycle");
  } finally {
    app.element = undefined;
    app.minimized = false;
    delete app.maximize;
    delete app.bringToFront;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
  app.requestRender = () => null;

  const { SkyholdApp } = await import("../apps/skyhold-app.js");
  registerSkyholdAppClass({ instance: Object.create(SkyholdApp.prototype), prototype: SkyholdApp.prototype });
  const hbs = Handlebars.create();
  const template = name => readFileSync(new URL(`../../templates/unique-buildings/${name}.hbs`, import.meta.url), "utf8");
  hbs.registerPartial(`modules/${MODULE_ID}/templates/unique-buildings/parts/tabs.hbs`, template("parts/tabs"));
  const medical = hbs.compile(template("medical"));
  const fasti = hbs.compile(template("fasti-shop"));
  game.socket = { emit() {} };
  const storedGet = SkyholdData.get;
  for (const [user, canEdit] of [[gmUser, true], [playerUser, true], [playerUser, false]]) {
    game.user = user;
    const fixture = storedGet();
    const home = fixture.holdings[0];
    home.gm.playersCanEditBuildings = canEdit;
    const index = home.buildings.list.findIndex(row => row.id === app.buildingId);
    const clinic = home.buildings.list[index];
    const shop = home.buildings.list.find(row => row.id === openedFasti.buildingId);
    Object.assign(clinic, { effect: "Clinic effect", audio: { mode: "file", src: "clinic.ogg" }, labor: { capacityQd: 40 } });
    shop.img = "";
    home.people.list = ["public", "gm"].flatMap(visibility => [
      { id: `${visibility}-doctor`, name: `${visibility}-doctor`, visibility, age: 30,
        workAllocations: [{ id: visibility, sourceId: clinic.id, functionId: "medical", normalQd: 10, overtimeQd: 1 }] },
      { id: `${visibility}-patient`, name: `${visibility}-patient`, visibility, age: 30, injuredDays: 3 }
    ]);
    SkyholdData.get = () => fixture;
    const context = await app._prepareContext({});
    const { building } = context;
    const html = medical(context);
    assert.equal(context.canEdit, canEdit);
    assert.equal(building.basePath, `holdings.0.buildings.list.${index}`);
    assert.equal(building.audio.src, "clinic.ogg");
    assert.match(html, /src="med.webp" alt="Original instance"/);
    assert.match(html, /Clinic effect/);
    assert.equal(html.includes(`data-field="holdings.0.buildings.list.${index}.name"`), user.isGM);
    assert.equal(building.laborCapacityValue, 40);
    assert.equal(building.laborPlannedQd, user.isGM ? 22 : 11);
    assert.deepEqual(building.plannedWorkerRows.map(row => row.id), user.isGM ? ["public-doctor", "gm-doctor"] : ["public-doctor"]);
    assert.match(html, /10 QD \+ 1 OT/);
    assert.equal(building.medicalSummary.plannedDoctors, user.isGM ? 2 : 1);
    const blockedSummary = getSkyholdManager()._medicalBuildingSummary(home, clinic, null, new Map([[clinic.id, {
      assigned: 1, visibleAssigned: 1, active: false, publicActive: false, capacity: 0, publicCapacity: 0,
      blockReasons: [{ text: "Нет врача" }], publicBlockReasons: [{ text: "Нет врача" }]
    }]]), { isGM: user.isGM, plannedDoctors: 1 });
    assert.equal(blockedSummary.doctors, 0);
    const blockedHtml = medical({ ...context, building: { ...building, medicalSummary: blockedSummary, laborPlannedQd: 18 } });
    assert.match(blockedHtml, /0 \/ 1 \(18 QD\)/);
    assert.match(blockedHtml, /Нет врача/);
    assert.equal(building.medicalSummary.maxPatientsPath, `${building.basePath}.medical.maxPatients`);
    assert.equal(html.includes(`data-field="${building.medicalSummary.maxPatientsPath}"`), user.isGM);
    assert.equal(html.includes("Назначить врача в плане работ"), canEdit);
    assert.equal(building.medicalSummary.totalPatients, user.isGM ? 2 : 1);
    assert.match(html, /public-patient/);
    assert.match(html, /ранен 3 дн/);
    assert.equal(html.includes("gm-patient"), user.isGM);
    assert.equal(html.includes("gm-doctor"), user.isGM);
    assert.equal(building.medicalDoctorOptions.some(row => row.id === "public-doctor"), canEdit);
    assert.equal(building.medicalDoctorOptions.some(row => row.id === "gm-doctor"), user.isGM);
    assert.match(fasti(await openedFasti._prepareContext({})), /fa-crystal-ball/);
    shop.visibility = "gm";
    assert.equal((await openedFasti._prepareContext({})).hasBuilding, user.isGM);
    assert.equal(Boolean(openedFasti._getMutableBuilding().building), user.isGM);
    shop.visibility = "public";
    clinic.production = { version: 2, operations: [{ kind: "service", id: "secret", label: "SECRET", enabled: true,
      visibility: "gm", fulfillsFunctions: ["medical"] }] };
    home.people.list[0].workAllocations = [{ sourceId: clinic.id, functionId: "service:secret", normalQd: 18 }];
    const projected = (await app._prepareContext({})).building;
    assert.equal(projected.laborPlannedQd, user.isGM ? 29 : 0);
    if (!user.isGM) {
      assert.deepEqual(projected.plannedWorkerRows, []);
      assert.equal(projected.medicalSummary.capacity, 0);
      assert.equal(projected.medicalSummary.doctors, 0);
      assert.equal(projected.medicalSummary.doctorEfficiency, 0);
      assert.equal(projected.medicalSummary.inactiveReason, "Врачи не назначены.");
      assert.equal(getSkyholdManager()._medicalAssignments(home, null, { publicOnly: true }).get(clinic.id)?.capacity, 0,
        "publicOnly medicalAssignments must expose public capacity for Mass Combat parity");
      assert.equal(projected.medicalDoctorOptions.some(row => row.id === "public-doctor"), canEdit);
      assert.doesNotMatch(JSON.stringify(projected), /SECRET|service:secret/);
    }
    shop.img = "fasti.webp";
    assert.match(fasti(await openedFasti._prepareContext({})), /src="fasti.webp" alt="Original fasti"/);
  }

  // Autonomous unique building window when SkyholdApp.instance is null (manager closed).
  registerSkyholdAppClass({ instance: null, prototype: SkyholdApp.prototype });
  assert.equal(getSkyholdManager(), null, "getSkyholdManager must stay null when manager is closed");
  assert.ok(getSkyholdDomainOwner(), "getSkyholdDomainOwner must supply prototype fallback");
  for (const [user, canEdit] of [[gmUser, true], [playerUser, true], [playerUser, false]]) {
    game.user = user;
    const fixture = storedGet();
    const home = fixture.holdings[0];
    home.gm.playersCanEditBuildings = canEdit;
    const clinic = home.buildings.list.find(row => row.id === app.buildingId);
    Object.assign(clinic, { effect: "Clinic effect", labor: { capacityQd: 40 } });
    home.people.list = ["public", "gm"].flatMap(visibility => [
      { id: `${visibility}-doctor`, name: `${visibility}-doctor`, visibility, age: 30,
        workAllocations: [{ id: visibility, sourceId: clinic.id, functionId: "medical", normalQd: 10, overtimeQd: 0 }] },
      { id: `${visibility}-patient`, name: `${visibility}-patient`, visibility, age: 30, injuredDays: 2 }
    ]);
    SkyholdData.get = () => fixture;
    const context = await app._prepareContext({});
    assert.equal(context.hasBuilding, true);
    assert.equal(context.building.laborPlannedQd, user.isGM ? 20 : 10, "standalone medical window computes planned QD without open manager");
    assert.deepEqual(context.building.plannedWorkerRows.map(row => row.id), user.isGM ? ["public-doctor", "gm-doctor"] : ["public-doctor"]);
    assert.equal(context.building.medicalSummary.plannedDoctors, user.isGM ? 2 : 1);
    assert.equal(context.building.medicalSummary.totalPatients, user.isGM ? 2 : 1);
    assert.equal(context.building.medicalDoctorOptions.some(row => row.id === "public-doctor"), canEdit);
    assert.equal(context.building.medicalDoctorOptions.some(row => row.id === "gm-doctor"), user.isGM);
    const html = medical(context);
    assert.doesNotMatch(html, /Врачи не назначены/);
    assert.match(html, user.isGM ? /20 QD/ : /10 QD/);
  }
  {
    game.user = gmUser;
    const fixture = storedGet();
    const home = fixture.holdings[0];
    const clinic = home.buildings.list.find(row => row.id === app.buildingId);
    Object.assign(clinic, { constructed: true, labor: { capacityQd: 40 } });
    clinic.production = { version: 2, operations: [{ kind: "service", id: "care", label: "Лазарет", enabled: true, laborQd: 18, fulfillsFunctions: ["medical"] }] };
    home.people.list = [
      { id: "doc-free", name: "Doc Free", visibility: "public", age: 30, workAllocations: [] },
      { id: "doc-locked", name: "Doc Locked", visibility: "public", age: 30,
        workAllocations: [{ id: "a1", sourceId: clinic.id, functionId: "service:care", normalQd: 10, overtimeQd: 0 }] }
    ];
    home.workforcePlan = { locks: [{ personId: "doc-locked", sourceId: clinic.id, functionId: "service:care" }] };
    SkyholdData.get = () => fixture;
    const executed = [];
    const origExec = app._executePlayerWorkforceCommand;
    const origConfirm = SkyholdApp.prototype._confirmAction;
    let confirmCalls = 0;
    app._executePlayerWorkforceCommand = async (command) => { executed.push(command); return true; };
    SkyholdApp.prototype._confirmAction = async () => { confirmCalls += 1; return true; };
    try {
      await app._onBuildingWorkerChange({ preventDefault() {}, currentTarget: { value: "doc-free", dataset: { buildingWorkerField: "medical" } } });
      await app._onRemoveUniqueBuildingWorker({ preventDefault() {}, currentTarget: { dataset: { personId: "doc-locked" } } });
    } finally {
      app._executePlayerWorkforceCommand = origExec;
      SkyholdApp.prototype._confirmAction = origConfirm;
    }
    assert.equal(confirmCalls, 1, "removing a locked worker without open manager still invokes confirmation");
    assert.equal(executed.length, 2, "standalone medical window dispatches both assign and remove workforce commands");
  }
  SkyholdData.get = storedGet;
  registerSkyholdAppClass(null);
  assert.equal((await app._prepareContext({})).hasBuilding, false, "unregistered domain owner never leaks raw unprojected building");
  game.user = gmUser;

  // 3. GM edits placed medical instance through command pipeline with holdings-only scope.
  const catalogBefore = structuredClone(SkyholdData.get().catalog);
  await app._onFieldChange(event({ dataset: { field: "holdings.0.buildings.list.0.name" }, value: "Edited instance" }));
  await app._onFieldChange(event({ dataset: { field: "holdings.0.buildings.list.0.medical.maxPatients", type: "number" }, value: "9" }));
  await app._onLaborFieldChange(event({ dataset: { buildingLaborField: "capacityQd" }, value: "16" }));
  await app._onClearBuildingImage(event({}));
  const instance = SkyholdData.get().holdings[0].buildings.list.find(row => row.id === "audit-instance");
  assert.equal(instance.name, "Edited instance");
  assert.equal(instance.medical.maxPatients, 9);
  assert.equal(instance.labor.capacityQd, 16);
  assert.equal(instance.img, "");
  assert.deepEqual(scopes.slice(-4), ["holdings", "holdings", "holdings", "holdings"]);
  assert.deepEqual(SkyholdData.get().catalog, catalogBefore, "placed-building edits must leave templates unchanged");

  // 4. Player gate: read-only holding blocks all unique edits; editable holding allows only instance fields, never GM fields.
  game.user = playerUser;
  const writesWhenLocked = scopes.length;
  await app._onFieldChange(event({ dataset: { field: "holdings.0.buildings.list.0.name" }, value: "Blocked rename" }));
  await app._onFieldChange(event({ dataset: { field: "holdings.0.buildings.list.0.medical.maxPatients", type: "number" }, value: "99" }));
  await app._onLaborFieldChange(event({ dataset: { buildingLaborField: "capacityQd" }, value: "99" }));
  assert.equal(scopes.length, writesWhenLocked, "players cannot edit unique buildings when playersCanEditBuildings is disabled");

  // Enable player building edits through a real holdings transaction.
  game.user = gmUser;
  await SkyholdData.transaction((draft) => {
    draft.holdings[0].gm.playersCanEditBuildings = true;
  }, { scope: "holdings", reason: "test-enable-player-edit" });
  game.user = playerUser;
  app.buildingClient = null;
  app.revision = SkyholdData.get().meta.revision;
  const playerSocketEmit = () => {};
  game.socket = { emit: playerSocketEmit };
  const writesBeforeGmOnly = scopes.length;
  await app._onFieldChange(event({ dataset: { field: "holdings.0.buildings.list.0.medical.maxPatients", type: "number" }, value: "99" }));
  await app._onLaborFieldChange(event({ dataset: { buildingLaborField: "capacityQd" }, value: "99" }));
  assert.equal(scopes.length, writesBeforeGmOnly, "players must never mutate GM-only medical or labor fields");

  const playerRename = await executeBuilding({
    operationId: "player-unique-rename", type: "instance-edit", action: "patch",
    holdingId: holding.id, buildingId: "audit-instance",
    expectedRevision: SkyholdData.get().meta.revision, args: { name: "Player renamed" }
  }, { senderId: playerUser.id, remote: true });
  assert.equal(playerRename.ok, true);
  assert.equal(SkyholdData.get().holdings[0].buildings.list.find(row => row.id === "audit-instance").name, "Player renamed");

  // PR #39 audit regression: Lazaret medical worker assignment resolves v74 service:care via fulfillsFunctions
  const lazaret = instantiateBuildingV74("lazaret", { id: "lazaret-1", lifecycle: "active", condition: "intact" });
  const doctor = { id: "doc-1", name: "Лекарь", age: 30, visibility: "public", attributes: { wits: 4, empathy: 4 }, skills: { healing: 3 }, workAllocations: [] };
  await SkyholdData.transaction((draft) => {
    draft.holdings[0].buildings.list.push(lazaret);
    draft.holdings[0].people.list.push(doctor);
  }, { scope: "holdings", localAuthority: true });
  const workforceCommands = [];
  registerSkyholdAppClass({ instance: { _confirmAction: async () => true, rendered: false }, prototype: {} });
  game.user = gmUser;
  const lazaretApp = openUniqueBuilding({ holdingId: holding.id, buildingId: "lazaret-1", kind: "medical" });
  assert.ok(lazaretApp instanceof SkyholdMedicalBuildingApp);
  lazaretApp._executePlayerWorkforceCommand = async (command) => { workforceCommands.push(command); return true; };
  await lazaretApp._onBuildingWorkerChange(event({ dataset: { buildingWorkerField: "medical" }, value: "doc-1" }));
  assert.equal(workforceCommands.length, 1, "Lazaret medical assignment must resolve service:care target");
  assert.equal(workforceCommands[0].functionId, "service:care");
  assert.equal(workforceCommands[0].personId, "doc-1");

  // Smoke 6f9b873 S4/S6 UX: Hospital medical window displays its own building name instead of hardcoded "Лазарет".
  const hospital = instantiateBuildingV74("hospital", { id: "hospital-1", name: "Больница QA", lifecycle: "active", condition: "intact" });
  await SkyholdData.transaction((draft) => {
    draft.holdings[0].buildings.list.push(hospital);
  }, { scope: "holdings", localAuthority: true });
  const hospitalApp = openUniqueBuilding({ holdingId: holding.id, buildingId: "hospital-1", kind: "medical" });
  assert.ok(hospitalApp instanceof SkyholdMedicalBuildingApp);
  assert.equal(hospitalApp.title, "Больница QA");
  registerSkyholdAppClass(null);
} finally {
  Object.assign(SkyholdData, original);
  Object.assign(globalThis, previous);
}
console.log("Unique building editors: actual registry factory, command-routed field/image persistence after reload, GM/player gates and partition isolation passed.");
