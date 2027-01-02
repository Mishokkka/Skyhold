import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Handlebars from "handlebars";

// V2 inserts an intrinsically narrow frame before its first positioning.
// The real frame mixin must not mistake that initial layout for a user resize.
class OpeningApplication {
  constructor(options = {}) {
    this.position = { left: null, top: null, ...this.constructor.DEFAULT_OPTIONS.position, ...options.position };
    this.bounds = { left: 0, top: 0, width: 200, height: 820 };
    this.handlers = new Map();
    this.element = {
      contains: () => false,
      querySelectorAll: () => [], querySelector: () => null,
      addEventListener: (name, callback) => this.handlers.set(name, callback), removeEventListener() {},
      getBoundingClientRect: () => ({ ...this.bounds })
    };
  }
  async _prepareContext() { return {}; }
  async _onRender() {}
  async _onClose() {}
  setPosition(position) {
    Object.assign(this.position, position);
    this.bounds = { ...this.position,
      left: this.position.left ?? (1360 - this.position.width) / 2,
      top: this.position.top ?? (900 - this.position.height) / 2 };
    return this.position;
  }
  async render(options = {}) {
    options.isFirstRender = !this.rendered;
    if (options.isFirstRender) options.position = Object.assign(this.position, options.position);
    this.rendered = true;
    await this._onRender({}, options);
    if (options.position) this.setPosition(options.position);
    return this;
  }
  async close(options) { await this._onClose(options); this.rendered = false; return this; }
}

export async function checkWorkforcePlannerWindow() {
const previous = Object.fromEntries(["foundry", "game", "requestAnimationFrame"].map(key => [key, globalThis[key]]));
const frames = [];
try {
  globalThis.requestAnimationFrame = callback => { frames.push(callback); };
  globalThis.game = { user: { isGM: true }, settings: {
    get() { assert.fail("frame checks must not read world data"); },
    set() { assert.fail("frame checks must not write world data"); }
  } };
  globalThis.foundry = { applications: { api: { ApplicationV2: OpeningApplication, HandlebarsApplicationMixin: Base => Base } } };
  const { SkyholdWorkforcePlanner } = await import("../apps/workforce-planner-app.js");
  const { SkyholdData, handleSkyholdSocketPayload } = await import("../data/store.js");
  const { mergeHoldingDefaults } = await import("../data/normalizers.js");
  const { buildWorkforceModel } = await import("../apps/domains/workforce-planner.js");
  for (const isGM of [true, false]) {
    game.user.isGM = isGM;
    for (const position of [undefined, { width: 960, height: 620 }]) {
      const app = new SkyholdWorkforcePlanner({ holdingId: "demo" }, { position });
      const expected = position ?? SkyholdWorkforcePlanner.DEFAULT_OPTIONS.position;
      await app.render({ force: true });
      assert.deepEqual(app.bounds, { ...expected, left: (1360 - expected.width) / 2, top: (900 - expected.height) / 2 },
        "first render must use the configured size and center, not the intrinsic 200px frame");
      assert.equal(app._lastWindowFrame.width, expected.width);
      app.setPosition({ width: 920, height: 600 });
      frames.splice(0).forEach(callback => callback());
      app.setPosition({ left: 180, top: 120 });
      await app.render({ force: true });
      assert.deepEqual(app.bounds, { left: 180, top: 120, width: 920, height: 600 }, "rerender must preserve a user's frame");
      SkyholdWorkforcePlanner.instances.set("demo", app);
      let returnedCount = 0;
      const firstReturn = () => { returnedCount += 10; };
      const secondReturn = () => { returnedCount += 1; };
      assert.equal(SkyholdWorkforcePlanner.open({ holdingId: "demo", sourceId: "wood", functionId: "craft:logs", returnTo: firstReturn }), app);
      assert.equal(app.targetKey, "wood::craft:logs");
      assert.equal(SkyholdWorkforcePlanner.open({ holdingId: "demo", sourceId: "mill", functionId: "craft:flour", returnTo: secondReturn }), app);
      assert.equal(app.targetKey, "mill::craft:flour", "re-opening an open planner must update its target from sourceId/functionId");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(app.bounds.width, 920, "opening an existing window must preserve its resized width");
      await app.close({});
      assert.equal(returnedCount, 1, "closing must invoke the updated returnTo callback once");
      assert.equal(app._windowFrameSyncHandler, null, "close must release frame observation");
      assert.equal(SkyholdWorkforcePlanner.instances.has("demo"), false);
      frames.splice(0).forEach(callback => callback());
    }
  }
  const originalUpdateHolding = SkyholdData.updateHolding;
  const originalView = SkyholdData.view;
  const gmUser = { id: "gm", isGM: true, active: true };
  const playerUser = { id: "player", isGM: false, active: true };
  const usersList = [gmUser, playerUser];
  const usersMap = new Map(usersList.map((row) => [row.id, row]));
  game.users = Object.assign(usersList, { get: (id) => usersMap.get(id) });
  let saves = 0, requests = 0, viewReads = 0;
  let activeHolding = null;
  let worldRevision = 7;
  SkyholdData.view = () => {
    viewReads += 1;
    return { meta: { revision: worldRevision }, holdings: activeHolding ? [activeHolding] : [] };
  };
  SkyholdData.updateHolding = async (_id, updater) => {
    const draft = structuredClone(activeHolding);
    const result = await updater(draft, { meta: { revision: 7 }, holdings: [draft] });
    saves += 1;
    return result;
  };
  game.socket = {
    emit(_channel, payload) {
      if (payload?.type !== "workforceOperationRequest") return;
      requests += 1;
      const previousUser = game.user;
      Promise.resolve().then(async () => {
        try {
          game.user = gmUser;
          await handleSkyholdSocketPayload(payload, payload.userId);
        } finally {
          game.user = previousUser;
        }
      });
    }
  };
  const origEmit = game.socket.emit;
  game.socket.emit = (_channel, payload) => {
    if (payload?.type === "workforceOperationResponse") {
      Promise.resolve().then(() => handleSkyholdSocketPayload(payload, payload.gmId));
      return;
    }
    return origEmit(_channel, payload);
  };
  try {
    for (const isGM of [true, false]) {
      game.user = isGM ? gmUser : playerUser;
      const holding = mergeHoldingDefaults({ id: "preview", visibility: "public", gm: { playersCanEditBuildings: true },
        people: { list: [{ id: "worker", name: "Работник", age: 30, ageGroup: "Вз", visibility: "public",
          attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 } }] },
        buildings: { list: [{ id: "wood", name: "Лесоповал", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact",
          labor: { version: 2, capacityQd: 36 }, workersMax: 2, workersMin: 1, wageDailyCopper: 12, functions: { production: true },
          production: { version: 2, operations: [{ id: "logs", kind: "craft", label: "Древесина", enabled: true, visibility: "public", minQd: 0,
            finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 2 }], workQdTotal: 2 } }] } }] } });
      activeHolding = holding;
      const retained = new SkyholdWorkforcePlanner({ holdingId: holding.id });
      retained._reset(holding, 6);
      const goal = { sourceId: "wood", functionId: "craft:logs", preparedUnits: 4 };
      retained.draft.plan.productionGoals.push(goal);
      activeHolding = structuredClone(holding);
      activeHolding.workforcePlan.productionGoals = [{ ...goal, visibility: "gm" }];
      await retained._prepareContext({});
      assert.equal(retained._model.draft.plan.productionGoals[0].visibility, "gm");
      assert.equal(goal.visibility, undefined);
      activeHolding.buildings.list[0].production.operations[0].visibility = "gm";
      await retained._prepareContext({});
      assert.equal(retained._model.tasks.some((task) => task.functionId === goal.functionId), isGM);
      activeHolding = holding;
      const app = new SkyholdWorkforcePlanner({ holdingId: holding.id });
      app.permissions = { isGM, canEditBuildings: true };
      app.planningOptions = { isGM };
      app.requestRender = () => {};
      app._reset(holding, 7);
      app.draft.plan.productionGoals.push({ sourceId: "wood", functionId: "craft:logs", preparedUnits: 4 });
      app._model = buildWorkforceModel(app.base, app.draft, app.service, app.planningOptions);
      const draftBefore = structuredClone(app.draft), holdingBefore = structuredClone(holding), savesBefore = saves;
      const action = (name) => app._action({ preventDefault() {} }, { dataset: { action: `workforce-${name}` } });
      await action("suggest");
      assert.ok(app.preview?.changes.length, "automatic assignment must first produce a reviewable proposal");
      assert.deepEqual(app.draft, draftBefore, "a proposal cannot silently change the editable draft");
      await assert.rejects(app._save(false), /проверку черновика/, "an unaccepted proposal must block saving even when the draft is already dirty");
      assert.equal(saves, savesBefore, "blocked preview saving must not reach persistence");
      worldRevision++;
      await action("accept-preview");
      assert.deepEqual(app.draft, draftBefore, "an outdated proposal must not modify the draft before rerender");
      await action("refresh");
      assert.equal(app.preview.revision, worldRevision);
      worldRevision++;
      await action("accept-preview");
      assert.equal(app.revision, 7, "stale reconciliation cannot replace the draft base");
      worldRevision = 7;
      if (!isGM) {
        for (const reason of ["offline", "revoked", "hidden"]) {
          await action("suggest");
          assert.ok(app.preview);
          gmUser.active = reason !== "offline";
          holding.gm.playersCanEditBuildings = reason !== "revoked";
          holding.visibility = reason === "hidden" ? "gm" : "public";
          await action("accept-preview");
          assert.deepEqual(app.draft, draftBefore, reason);
          await action("discard");
          assert.equal(app.preview, null, reason);
          gmUser.active = true;
          holding.gm.playersCanEditBuildings = true;
          holding.visibility = "public";
        }
      }
      await action("suggest");
      await action("accept-preview");
      assert.equal(app.preview, null);
      assert.ok(app.draft.edited.includes("worker"), "acceptance must apply the proposed assignments to the draft");
      assert.equal(saves, savesBefore, "accepting into a draft must not save world data");
      assert.deepEqual(holding, holdingBefore, "proposal and acceptance must leave world data untouched");
      await app._save(false);
      if (!isGM) assert.equal(app.message, "План сохранён. Десятник проводит ГМ.");
      assert.equal(saves, savesBefore + 1, "an accepted draft reaches persistence only after explicit save");
    }
    for (const isGM of [true, false]) {
      game.user = isGM ? gmUser : playerUser;
      const operation = (id, label, visibility) => ({ id, kind: "service", label, enabled: true, visibility,
        revenueMode: "none", finance: { dailyRateCopper: 4 } });
      const holding = mergeHoldingDefaults({ id: "refresh-visibility", visibility: "public", gm: { playersCanEditBuildings: true },
        people: { list: [{ id: "worker", name: "Работник", age: 30, visibility: "public", workAllocations: [
          { id: "public-row", sourceId: "hall", functionId: "service:public", normalQd: 2, overtimeQd: 0 },
          { id: "secret-row", sourceId: "hall", functionId: "service:secret", normalQd: 6, overtimeQd: 0 }
        ] }] },
        buildings: { list: [{ id: "hall", name: "Зал", visibility: "public", constructionStatus: "built", lifecycle: "active",
          condition: "intact", labor: { version: 2, capacityQd: 36 }, production: { version: 2,
            operations: [operation("public", "Общая служба", "public"), operation("secret", "Тайная служба", "gm")] } }] } });
      const app = new SkyholdWorkforcePlanner({ holdingId: holding.id });
      app.permissions = { isGM, canEditBuildings: true };
      app._reset(holding, 7);
      app.draft.edited.push("worker");
      app.draft.allocations.worker.find((row) => row.id === "public-row").normalQd = 4;
      const label = app._allocationText(app.initial.allocations.worker, buildWorkforceModel(holding, app.initial, app.service, { isGM }));
      assert.equal(label, `Зал · Общая служба: 2 + 0 QD${isGM ? "; Зал · Тайная служба: 6 + 0 QD" : ""}`);

      const fresh = structuredClone(holding);
      fresh.workforcePlan.locks = [{ personId: "worker", sourceId: "hall", functionId: "service:secret" }];
      fresh.workforcePlan.productionGoals = [{ sourceId: "hall", functionId: "service:secret", preparedUnits: 3 }];
      fresh.people.list[0].workAllocations.find((row) => row.id === "secret-row").normalQd = 7;
      if (!isGM) app.draft.allocations.worker = app.draft.allocations.worker.filter((row) => row.id !== "secret-row");
      app._model = buildWorkforceModel(fresh, app.draft, app.service, { isGM });
      app._previewRefresh(fresh, 8);
      assert.deepEqual(app.preview.changes.map(({ task, before, after }) => [task, before, after]), [[
        "Актуальные назначения → ваш черновик",
        `Зал · Общая служба: 2 + 0 QD${isGM ? "; Зал · Тайная служба: 7 + 0 QD" : ""}`,
        `Зал · Общая служба: 4 + 0 QD${isGM ? "; Зал · Тайная служба: 7 + 0 QD" : ""}`
      ]]);
      assert.deepEqual(app.preview.draft.allocations.worker.map(({ id, normalQd }) => [id, normalQd]), [["public-row", 4], ["secret-row", 7]],
        "refresh preserves the latest GM-only shift even when the stale player draft has no copy");
      activeHolding = fresh;
      worldRevision = 8;
      app.requestRender = () => {};
      const action = (name) => app._action({ preventDefault() {} }, { dataset: { action: `workforce-${name}` } });
      await action("accept-preview");
      assert.equal(app.revision, 8);
      assert.deepEqual(app.history, []);
      assert.equal((await app._prepareContext({})).canUndo, false);
      const refreshed = structuredClone(app.draft);
      assert.deepEqual(refreshed.plan.locks, fresh.workforcePlan.locks);
      assert.deepEqual(refreshed.plan.productionGoals, fresh.workforcePlan.productionGoals);
      app._change((draft) => { draft.allocations.worker[0].normalQd = 1; });
      await action("undo");
      assert.deepEqual(app.draft, refreshed);
      assert.equal(app.draft.allocations.worker.find((row) => row.id === "secret-row").normalQd, 7);
      worldRevision = 7;
    }
    for (const isGM of [true, false]) {
      game.user = isGM ? gmUser : playerUser;
      const holding = mergeHoldingDefaults({ id: "guard", visibility: "public", gm: { playersCanEditBuildings: true },
        people: { list: [{ id: "worker-0", name: "Работник", age: 30, ageGroup: "Вз", visibility: "public",
          attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 },
          workAllocations: [{ id: "w0", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 }] }] },
        buildings: { list: [{ id: "wood", name: "Лесоповал", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact",
          labor: { version: 2, capacityQd: 36 }, workersMax: 2, workersMin: 1, wageDailyCopper: 12, functions: { production: true },
          production: { version: 2, operations: [{ id: "logs", kind: "craft", label: "Древесина", enabled: true, visibility: "public", minQd: 0,
            overtimeAllowed: true, finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
            recipe: { outputs: [{ resourceId: "wood", qty: 2 }], workQdTotal: 2 } }] } }] } });
      activeHolding = holding;
      const app = new SkyholdWorkforcePlanner({ holdingId: holding.id });
      app.permissions = { isGM, canEditBuildings: true }; app.planningOptions = { isGM };
      app.requestRender = () => {}; app._reset(holding, 8);
      {
        const saved = structuredClone(holding);
        saved.people.list[0].workAllocations[0].normalQd = 9;
        saved.buildings.list.push({ ...structuredClone(saved.buildings.list[0]), id: "second", name: "Второй" });
        const panel = new SkyholdWorkforcePlanner({ holdingId: saved.id });
        panel.requestRender = () => {};
        panel._reset(saved, 8);
        panel.permissions = app.permissions; panel.planningOptions = { isGM };
        panel.personId = "worker-0";
        panel._model = buildWorkforceModel(panel.base, panel.draft, panel.service, { isGM });
        panel.groups = (await import("../apps/domains/workforce-planner-view.js")).workforceTaskGroups(panel._model);
        await panel._onRender({}, {});
        panel.focusState = { attrs: [["data-action", "workforce-task"]] };
        panel.handlers.get("focusin")();
        assert.equal(panel.focusState, null, "Tab navigation supersedes a pending render snapshot");
        const fields = {};
        for (const [kind, value] of Object.entries({ personSource: "wood::craft:logs", personBuildingId: "second", personTargetKey: "second::craft:logs", personQd: "2" })) {
          const control = { dataset: { workforceField: kind }, value, closest: () => control };
          fields[`[data-workforce-field="${kind}"]`] = control;
          panel.handlers.get("change")({ type: "change", target: control });
          panel._personContext(panel._model, panel._model.people[0], true);
        }
        panel.element.querySelector = (selector) => fields[selector];
        const sourceInput = `qd:${panel.personId}:${panel.personSource}`;
        panel.inputValues.set(sourceInput, 8);
        await panel._action({ preventDefault() {} }, { dataset: { action: "workforce-person-assign" } });
        assert.equal(panel.draft.allocations[panel.personId][0].normalQd, 9);
        assert.equal(panel.inputValues.get(sourceInput), 8);
        panel.inputValues.delete(sourceInput);
        const targetInput = `ot:${panel.personId}:${panel.personTargetKey}`;
        panel.inputValues.set(targetInput, 1);
        await panel._action({ preventDefault() {} }, { dataset: { action: "workforce-person-assign" } });
        assert.equal(panel.draft.allocations[panel.personId][0].normalQd, 9);
        assert.equal(panel.inputValues.get(targetInput), 1);
        panel.inputValues.delete(targetInput);
        await panel._action({ preventDefault() {} }, { dataset: { action: "workforce-person-assign" } });
        assert.deepEqual(panel.draft.allocations[panel.personId].map((row) => [row.sourceId, row.normalQd]), [["wood", 7], ["second", 2]], panel.message);
        assert.equal(saved.people.list[0].workAllocations[0].normalQd, 9);
      }
      app.targetKey = "wood::craft:logs";
      app._model = buildWorkforceModel(app.base, app.draft, app.service, app.planningOptions);
      await app.render({});
      const field = { dataset: { workforceField: "qd", personId: "worker-0", key: "wood::craft:logs" },
        type: "number", value: "8" };
      field.closest = () => field;
      let highlighted = false;
      field.classList = { toggle(name, active) { assert.equal(name, "is-pending"); highlighted = active; } };
      for (const [kind, initial] of [["qd", "4"], ["ot", "0"]]) {
        field.dataset.workforceField = kind;
        for (const value of ["5", initial]) {
          field.value = value;
          app.handlers.get("input")({ target: field, type: "input" });
          assert.equal(highlighted, value !== initial);
          assert.equal(app.unapplied, highlighted);
        }
      }
      field.dataset.workforceField = "production-goal";
      for (const value of ["10", "0"]) {
        field.value = value;
        app.handlers.get("input")({ target: field, type: "input" });
        assert.equal(app.unapplied, value !== "0");
      }
      field.value = "10";
      app.handlers.get("input")({ target: field, type: "input" });
      await app._action({ preventDefault() {} }, { dataset: { action: "workforce-production-goal" } });
      app._model = buildWorkforceModel(app.base, app.draft, app.service, app.planningOptions);
      for (const value of ["12", "10"]) {
        field.value = value;
        app.handlers.get("input")({ target: field, type: "input" });
        assert.equal(app.unapplied, value !== "10", "reverting production-goal to its applied non-zero value clears unapplied");
      }
      app._reset(holding, 8);
      app._model = buildWorkforceModel(app.base, app.draft, app.service, app.planningOptions);
      const cleanCtx = await app._prepareContext({});
      const gapRows = app._rows.call({ view: "tasks", filter: "gap", query: "", sort: "free" }, {
        ...cleanCtx.model, tasks: [
          { ...cleanCtx.model.tasks[0], key: "care", buildingId: "care", name: "Ясли", category: "required", dailyNeed: 2, careGap: 4, missedDays: 4, effectiveRemaining: 0 },
          { ...cleanCtx.model.tasks[0], key: "goal", buildingId: "goal", name: "Амбар", category: "chosen", effectiveRemaining: 2 }
        ]
      });
      assert.deepEqual(gapRows.map(group => group.remaining), [4, 2], "missing daily care sorts before a smaller unfinished goal");
      assert.equal(cleanCtx.canDiscard, false, "clean up-to-date draft must disable discard");
      app._reset(holding, 8);
      app._model = buildWorkforceModel(app.base, app.draft, app.service, app.planningOptions);
      field.dataset.workforceField = "qd";
      field.value = "8";
      if (!isGM) {
        await app._action({ preventDefault() {} }, { dataset: { action: "workforce-tenday" } });
        assert.match(app.message, /Десятник проводит ГМ/);
      }
      app.handlers.get("change")({ target: field, type: "change" });
      assert.equal(app.dirty, true, "Unapplied GM/player form input must protect the draft from silent replacement or closing");
      assert.equal(app.draft.allocations["worker-0"][0].normalQd, 4);
      await assert.rejects(app._save(false), /неприменённые значения/, "Global save must not silently persist the old displayed value");
      const action = (name) => app._action({ preventDefault() {} }, { dataset: { action: `workforce-${name}`, personId: "worker-0", key: "wood::craft:logs" } });
      await action("tenday");
      assert.match(app.message, /сохраните план/, "Calculation must explain that the on-screen draft has not been saved");
      app.history.push(structuredClone(app.initial));
      await action("remove");
      assert.equal(app.draft.allocations["worker-0"][0].normalQd, 4);
      await action("all-free");
      assert.equal(app.draft.allocations["worker-0"][0].normalQd, 4, "all-free must not overwrite unapplied row input");
      app.inputValues.delete("qd:worker-0:wood::craft:logs");
      app.inputValues.set("ot:worker-0:wood::craft:logs", 2);
      await action("remove");
      await action("all-free");
      assert.equal(app.draft.allocations["worker-0"][0].normalQd, 4, "overtime input also protects remove and all-free");
      app.inputValues.delete("ot:worker-0:wood::craft:logs");
      app.inputValues.set("qd:worker-0:wood::craft:logs", 8);
      await action("suggest");
      assert.ok(app.preview);
      app.seenRevision = 7;
      const blockedPreviewCtx = await app._prepareContext({});
      assert.equal(blockedPreviewCtx.canAcceptPreview, false, "proposal acceptance is disabled while unapplied input exists");
      assert.equal(blockedPreviewCtx.canUndo, false, "undo is disabled while unapplied input exists");
      assert.equal(blockedPreviewCtx.canDiscard, true);
      await action("accept-preview");
      assert.match(app.message, /неприменённые/);
      await action("undo");
      assert.equal(app.history.length, 1);
      assert.equal(app.inputValues.get("qd:worker-0:wood::craft:logs"), 8, "Undo must not silently erase pending input");
      worldRevision = 9;
      await action("refresh");
      assert.equal(app.preview.revision, 9);
      await action("accept-preview");
      assert.equal(app.revision, 8);
      assert.equal(app.unapplied, true, "Reconciliation cannot silently discard typed values");
      worldRevision = 7;
      await action("discard");
      assert.equal(app.preview.discard, true);
      app.handlers.get("input")({ target: field, type: "input" });
      assert.equal(app.preview, null, "Editing cancels a destructive confirmation");
      await action("discard");
      worldRevision += 1;
      const updated = await app._prepareContext({});
      assert.equal(updated.preview, null, "Background updates invalidate old confirmations");
      worldRevision += 1;
      await action("suggest");
      assert.match(app.message, /Общий план изменился/);
      assert.equal(app.preview, null);
      await action("discard-inputs");
      worldRevision += 1;
      await action("accept-preview");
      assert.equal(app.unapplied, true, "a newer update blocks confirmation even before rendering");
      for (const command of ["close", "discard", "discard-inputs"]) {
        worldRevision += 1;
        if (command === "close") await app.close({});
        else await action(command);
        const fresh = await app._prepareContext({});
        assert.ok(fresh.preview?.discard, `${command}: a deferred update predating the click must not hide confirmation`);
        assert.equal(Boolean(fresh.preview.inputsOnly), command === "discard-inputs");
        assert.equal(Boolean(fresh.preview.closeAfterDiscard), command === "close");
        await action("cancel-preview");
        assert.equal(app.unapplied, true);
      }
      worldRevision = 7;
      await app._prepareContext({});
      app.message = "";
      await action("accept-preview");
      assert.equal(app.message, "", "accept-preview with no active preview must be a clean no-op");
      assert.equal(app.inputValues.get("qd:worker-0:wood::craft:logs"), 8);
      app.message = "Сначала примените или сбросьте неприменённые значения.";
      await action("discard"); await action("accept-preview");
      assert.equal(app.dirty, false);
      assert.equal(app.message, "", "full discard must clear stale draft error messages");
      assert.equal(app.rendered, true, "Reset must keep the window open");
      app.handlers.get("change")({ target: field, type: "change" });
      await app.close({}); assert.equal(app.preview.closeAfterDiscard, true);
      await action("cancel-preview"); await action("assign");
      assert.equal(app.inputValues.size, 0, "Applying the row must remove its pending-input guard");
      assert.equal(app.draft.allocations["worker-0"][0].normalQd, 8);
      app.inputValues.set("qd:unavailable:former-task", 3);
      await action("discard-inputs"); await action("cancel-preview");
      assert.equal(app.unapplied, true);
      await action("discard-inputs"); await action("accept-preview");
      assert.equal(app.unapplied, false);
      assert.equal(app.draft.allocations["worker-0"][0].normalQd, 8);
      assert.equal(app.history.length, 1);
      assert.equal(app.dirty, true);
      await app.close({}); await action("accept-preview");
      assert.equal(app.rendered, false, "Accepting close-time discard must actually close the window");
      assert.equal(app.dirty, false);
    }

    // rerenderOpen respects skipFocused via shared focus-aware scheduler; template distinguishes confirmations.
    {
      const priorDoc = globalThis.document;
      try {
        const inputEl = { tagName: "INPUT", type: "number" };
        const buttonEl = { tagName: "BUTTON", type: "button" };
        const focusOutListeners = [];
        let renderCalls = 0;
        const focusApp = new SkyholdWorkforcePlanner({ holdingId: "focus-check" });
        focusApp.requestRender = () => { renderCalls += 1; };
        focusApp.element = {
          contains: (node) => node === inputEl || node === buttonEl,
          addEventListener: (name, cb) => { if (name === "focusout") focusOutListeners.push(cb); }
        };
        SkyholdWorkforcePlanner.instances.set("focus-check", focusApp);
        globalThis.document = { activeElement: inputEl };
        SkyholdWorkforcePlanner.rerenderOpen({ skipFocused: true });
        assert.equal(renderCalls, 0, "rerenderOpen({ skipFocused: true }) must defer while an editable field has focus");
        focusOutListeners.at(-1)({ relatedTarget: inputEl });
        assert.equal(renderCalls, 0, "moving between editable fields keeps the deferred render pending");
        focusOutListeners.at(-1)({ relatedTarget: buttonEl });
        assert.equal(renderCalls, 1, "leaving editable fields flushes the deferred render");
        globalThis.document = { activeElement: buttonEl };
        SkyholdWorkforcePlanner.rerenderOpen({ skipFocused: true });
        assert.equal(renderCalls, 2, "non-editable button focus must not defer rerenderOpen");
        globalThis.document = { activeElement: inputEl };
        SkyholdWorkforcePlanner.rerenderOpen();
        assert.equal(renderCalls, 3, "rerenderOpen() with default skipFocused=false renders immediately");
        SkyholdWorkforcePlanner.instances.delete("focus-check");
      } finally {
        if (priorDoc === undefined) delete globalThis.document;
        else globalThis.document = priorDoc;
      }

      const tpl = Handlebars.compile(readFileSync(path.resolve("templates/workforce-planner.hbs"), "utf8"));
      const baseCtx = { hasHolding: true, holdingName: "Тест", canEdit: true, adultCapacity: { normalQd: 18, overtimeQd: 4 },
        model: { free: 18, normalQd: 0, overtimeQd: 0, requiredGap: 0, chosenGap: 0, wage: 0 }, rows: [], canAcceptPreview: true };
      const { DEFAULT_BUILDING_TEMPLATES } = await import("../data/building-templates.js");
      const pasture = structuredClone(DEFAULT_BUILDING_TEMPLATES.find(row => row.id === "pasture"));
      pasture.production.operations[0].herd.adults = 2;
      const previousHolding = activeHolding;
      const previousUser = game.user;
      activeHolding = mergeHoldingDefaults({ id: "care", visibility: "public", gm: { playersCanEditBuildings: true },
        buildings: { list: [{ ...pasture, id: "cows", templateId: "pasture", lifecycle: "active", constructionStatus: "built", condition: "intact", visibility: "public" }] } });
      let careContext;
      try {
        for (const user of [gmUser, playerUser]) {
          game.user = user;
          const careWindow = new SkyholdWorkforcePlanner({ holdingId: activeHolding.id });
          Object.assign(careWindow, { view: "people", query: "missing", filter: "free", page: 5, candidatePage: 3 });
          const scrolled = [];
          const activeLine = { scrollIntoView: (opts) => scrolled.push(opts) };
          const activeGroup = { tagName: "DETAILS", open: false, dataset: { fblsDisclosure: "workforce-building:cows" },
            addEventListener() {}, querySelector: (sel) => sel === ".fbls-workforce-line.is-active" ? activeLine : null };
          careWindow.disclosures.states.set("workforce-building:cows", false);
          const plannerFrame = {
            ...careWindow.element,
            isConnected: true,
            style: { zIndex: "100" },
            closest: () => plannerFrame,
            querySelectorAll: (sel) => sel.includes("data-fbls-disclosure") ? [activeGroup] : [],
            querySelector: (sel) => sel === ".fbls-workforce-building.is-active" ? activeGroup : null
          };
          const callerFrame = { isConnected: true, style: { zIndex: "104" }, closest: () => callerFrame };
          careWindow.element = plannerFrame;
          careWindow.minimized = true;
          let maximized = 0;
          let foundryMaxZ = 101;
          careWindow.maximize = async () => { maximized += 1; careWindow.minimized = false; };
          careWindow.bringToFront = () => { plannerFrame.style.zIndex = String(++foundryMaxZ); };
          const prevDoc = globalThis.document;
          globalThis.document = { querySelectorAll: () => [plannerFrame, callerFrame] };
          try {
            SkyholdWorkforcePlanner.instances.set(activeHolding.id, careWindow);
            SkyholdWorkforcePlanner.open({ holdingId: activeHolding.id, sourceId: "cows", functionId: "livestock:herd" });
            await new Promise(resolve => setImmediate(resolve));
            SkyholdWorkforcePlanner.instances.delete(activeHolding.id);
            assert.equal(maximized, 1, "reopening a minimized planner must restore it");
            assert.ok(Number(plannerFrame.style.zIndex) > Number(callerFrame.style.zIndex),
              "reopening the planner from a raised building window must bring it above the caller frame");
            careContext = await careWindow._prepareContext({});
            assert.ok(careContext.rows.some(row => row.active && row.tasks.some(task => task.active)));
            assert.equal(careContext.filters.find(row => row.selected).value, "all");
            assert.deepEqual(careContext.dailyPlan.map(row => row.day), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
            await careWindow._onRender(careContext, {});
            assert.equal(activeGroup.open, true, "revealTask must expand a previously collapsed active building group");
            assert.equal(scrolled.length, 1, "revealTask must scroll the active task line into view");
          } finally {
            if (prevDoc === undefined) delete globalThis.document;
            else globalThis.document = prevDoc;
          }
        }
      } finally { activeHolding = previousHolding; game.user = previousUser; }
      const dailyHtml = tpl({ ...baseCtx, rail: true, tasksView: true, task: careContext.task, dailyPlan: careContext.dailyPlan,
        preview: { changes: [{ name: "Первый", free: 0 }, { name: "Второй" }] } });
      assert.match(dailyHtml, /День 1: <b>0<\/b>/);
      assert.match(dailyHtml, /День 10: <b>0<\/b>/);
      assert.match(dailyHtml, /останется 0 QD/);
      assert.equal(dailyHtml.match(/останется /g)?.length, 1, "missing free time is not a zero balance");
      const multiRowsHtml = tpl({
        ...baseCtx,
        tasksView: true,
        rows: [{
          id: "farmstead", name: "Хоздвор", multiple: true, taskCount: 3, normalQd: 0, overtimeQd: 0,
          tasks: [
            { key: "farmstead::livestock:rabbits", name: "Хоздвор", functionName: "Кролики", categoryLabel: "Обязательный уход", dailyNeed: 0, periodicCare: true, careGap: 2, effectiveNeed: 2, effectiveRemaining: 2, normalQd: 0, overtimeQd: 0, assignable: true, warnings: [] },
            { key: "farmstead::livestock:cows", name: "Хоздвор", functionName: "Коровы", categoryLabel: "Обязательный уход", dailyNeed: 1, periodicCare: false, careGap: 10, effectiveNeed: 10, effectiveRemaining: 10, normalQd: 0, overtimeQd: 0, assignable: true, warnings: [] },
            { key: "farmstead::craft:cheese", name: "Хоздвор", functionName: "Сыр", categoryLabel: "Выбранная задача", dailyNeed: 0, periodicCare: false, careGap: 0, effectiveNeed: 4, effectiveRemaining: 4, normalQd: 0, overtimeQd: 0, assignable: true, warnings: [] }
          ]
        }]
      });
      assert.match(multiRowsHtml, /Кролики<\/strong><span>Обязательный уход · не хватает 2 QD<\/span>/, "periodic care row must show physical careGap in QD, not effective QD");
      assert.match(multiRowsHtml, /Коровы<\/strong><span>Обязательный уход · не хватает 10 QD<\/span>/);
      assert.match(multiRowsHtml, /Сыр<\/strong><span>Выбранная задача · осталось 4 эфф\. QD<\/span>/);
      const inputsHtml = tpl({ ...baseCtx, unapplied: true, preview: { title: "Сбросить весь неприменённый ввод?", discard: true, inputsOnly: true } });
      assert.match(inputsHtml, /Сбросить только ввод/);
      assert.match(inputsHtml, /Продолжить редактирование/);
      assert.doesNotMatch(inputsHtml, /Изменений назначений нет/);
      const discardHtml = tpl({ ...baseCtx, dirty: true, preview: { title: "Вернуться к общему плану?", discard: true } });
      assert.match(discardHtml, /Сбросить черновик/);
      assert.doesNotMatch(discardHtml, /Изменений назначений нет/);
      const closeHtml = tpl({ ...baseCtx, dirty: true, preview: { title: "Закрыть окно без сохранения?", discard: true, closeAfterDiscard: true } });
      assert.match(closeHtml, /Сбросить и закрыть/);
      const blockedProposalHtml = tpl({ ...baseCtx, unapplied: true, canAcceptPreview: false, preview: { title: "Подобрано: 1 жителей · 4 QD", changes: [] } });
      assert.match(blockedProposalHtml, /Чтобы принять результат, примените или сбросьте неприменённые значения\./);
      assert.match(blockedProposalHtml, /data-action="workforce-accept-preview"\s+disabled/);
    }

    // L1: Revoking visibility or edit permission leaves dirty and pending planners closeable.
    {
      const warnings = [];
      const priorUi = globalThis.ui;
      globalThis.ui = { notifications: { warn: (msg) => warnings.push(String(msg)) } };
      try {
        game.user = playerUser;
        const holding = mergeHoldingDefaults({
          id: "revoked-holding",
          visibility: "public",
          gm: { playersCanEditBuildings: true },
          people: { list: [{ id: "worker-0", name: "Работник", age: 30, ageGroup: "Вз", visibility: "public",
            attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 },
            workAllocations: [{ id: "w0", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 }] }] },
          buildings: { list: [{ id: "wood", name: "Лесоповал", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact",
            labor: { version: 2, capacityQd: 36 }, workersMax: 2, workersMin: 1, wageDailyCopper: 12, functions: { production: true },
            production: { version: 2, operations: [{ id: "logs", kind: "craft", label: "Древесина", enabled: true, visibility: "public", minQd: 0,
              overtimeAllowed: true, finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
              recipe: { outputs: [{ resourceId: "wood", qty: 2 }], workQdTotal: 2 } }] } }] }
        });
        activeHolding = holding;
        const openPlanner = async () => {
          const app = new SkyholdWorkforcePlanner({ holdingId: holding.id });
          app.rendered = true;
          app.requestRender = () => {};
          await app._prepareContext({});
          return app;
        };
        for (const hideHolding of [true, false]) {
          holding.visibility = "public";
          holding.gm.playersCanEditBuildings = true;
          const dirtyApp = await openPlanner();
          dirtyApp.draft.allocations["worker-0"][0].normalQd = 8;
          dirtyApp.draft.edited.push("worker-0");
          assert.equal(dirtyApp.dirty, true);

          const pendingApp = await openPlanner();
          pendingApp.pending = {
            holdingId: holding.id, operationId: "pending-revoked-1", expectedRevision: 7,
            allocationsByPersonId: { "worker-0": [["wood", "craft:logs", 8, 0]] }, locks: [], productionGoals: []
          };
          if (hideHolding) holding.visibility = "gm";
          else holding.gm.playersCanEditBuildings = false;
          const error = hideHolding ? /Поселение недоступно/ : /Редактирование общего плана работ недоступно/;
          const requestsBeforeRevoked = requests, savesBeforeRevoked = saves;
          await assert.rejects(dirtyApp._save(false), error);
          await assert.rejects(pendingApp._save(true), error);
          assert.equal(requests, requestsBeforeRevoked, "revoked planners must not submit or retry a request");
          assert.equal(saves, savesBeforeRevoked, "revoked planners must not write");

          dirtyApp.preview = { discard: true, closeAfterDiscard: true };
          const dirtyContext = await dirtyApp._prepareContext({});
          assert.equal(dirtyContext.hasHolding, !hideHolding);
          assert.equal(dirtyContext.outcomeWarning, "");
          if (hideHolding) {
            assert.equal(dirtyApp._model, null);
            await dirtyApp._action({ preventDefault() {} }, { dataset: { action: "workforce-close-inaccessible" } });
          } else {
            assert.equal(dirtyContext.canEdit, false);
            assert.equal(dirtyContext.preview, null, "readonly planner must clear a stale discard dialog");
            await dirtyApp.close({});
          }
          assert.equal(dirtyApp.rendered, false, "a revoked dirty planner must remain closeable");
          assert.equal(dirtyApp.draft, null);

          const pendingContext = await pendingApp._prepareContext({});
          assert.equal(pendingContext.hasHolding, !hideHolding);
          assert.match(pendingContext.outcomeWarning, /Статус предыдущего сохранения неизвестен/);
          const warningsBeforeClose = warnings.length;
          await pendingApp.close({});
          assert.equal(pendingApp.rendered, false, "a revoked pending planner must remain closeable");
          assert.equal(pendingApp.pending, null);
          assert.equal(warnings.length, warningsBeforeClose + 1);
          assert.equal(warnings.at(-1), pendingContext.outcomeWarning);
        }

        const cleanApp = await openPlanner();
        const readsBeforeCleanClose = viewReads;
        await cleanApp.close({});
        assert.equal(cleanApp.rendered, false);
        assert.equal(viewReads, readsBeforeCleanClose, "closing a clean planner must not read world data");

        // UX-04: lock-only draft shows lock summary instead of "(0 жителей)" and respects live GM visibility
        holding.visibility = "public";
        holding.gm.playersCanEditBuildings = true;
        const lockApp = await openPlanner();
        lockApp.draft.plan.locks.push({ personId: "worker-0", sourceId: "wood", functionId: "craft:logs" });
        const lockContext = await lockApp._prepareContext({});
        assert.equal(lockContext.dirty, true);
        assert.equal(lockContext.changes.length, 0);
        assert.equal(lockContext.lockChanges.length, 1);
        assert.equal(lockContext.changesSummary, "закрепления: 1");
        holding.workforcePlan = { version: 2, locks: [{ personId: "worker-0", sourceId: "wood", functionId: "craft:logs", visibility: "gm" }], productionGoals: [] };
        const hiddenLockContext = await lockApp._prepareContext({});
        assert.equal(hiddenLockContext.lockChanges.length, 0, "live GM-hidden lock must not remain in player draft summary");
        holding.workforcePlan = { version: 2, locks: [], productionGoals: [] };
        await lockApp.close({});

        // PR #39 audit regression: reopening planner without returnTo clears any stale returnTo callback
        let staleReturnCalls = 0;
        const withReturn = SkyholdWorkforcePlanner.open({ holdingId: holding.id, returnTo: () => { staleReturnCalls += 1; } });
        assert.equal(typeof withReturn.returnTo, "function");
        const reopened = SkyholdWorkforcePlanner.open({ holdingId: holding.id });
        assert.equal(reopened, withReturn);
        assert.equal(reopened.returnTo, null, "reopening planner without returnTo must clear stale returnTo");
        await reopened.close({});
        assert.equal(staleReturnCalls, 0);

        // PR #68: baseTendayCostText excludes mothballed buildings and includes occupied Laputa crypt upkeep.
        const upkeepHolding = structuredClone(holding);
        upkeepHolding.buildings.list = [
          { ...structuredClone(holding.buildings.list[0]), id: "mothballed-mill", name: "Законсервированная", baseUpkeepMonthlyCopper: 30 },
          { id: "laputa-excavated-crypt", templateId: "laputa-excavated-crypt", name: "Расчищенный склеп", visibility: "public",
            constructionStatus: "built", lifecycle: "active", condition: "intact", baseUpkeepMonthlyCopper: 0,
            functions: { storage: true }, storage: { capacity: 120 }, labor: { version: 2, capacityQd: 0 }, production: { version: 2, operations: [] } }
        ];
        upkeepHolding.finance = { buildingStates: { "mothballed-mill": { mothballed: true } } };
        upkeepHolding.storage = { ...(upkeepHolding.storage ?? {}), resources: [{ id: "r-crypt", resourceId: "wood", roomId: "laputa-excavated-crypt", qty: 5 }] };
        activeHolding = upkeepHolding;
        const upkeepApp = new SkyholdWorkforcePlanner({ holdingId: upkeepHolding.id });
        upkeepApp.permissions = { isGM: true, canEditBuildings: true };
        upkeepApp.planningOptions = { isGM: true };
        upkeepApp._reset(upkeepHolding, 10);
        const upkeepCtx = await upkeepApp._prepareContext({});
        assert.equal(upkeepCtx.buildingUpkeep, 6, "mothballed building is excluded and occupied crypt (18 ММ/мес = 6 ММ/дес) is included");
        await upkeepApp.close({});
        activeHolding = holding;
      } finally {
        if (priorUi === undefined) delete globalThis.ui;
        else globalThis.ui = priorUi;
      }
    }
  } finally {
    SkyholdData.updateHolding = originalUpdateHolding;
    SkyholdData.view = originalView;
  }
  console.log("Workforce window: GM/player frame lifecycle and proposal acceptance before explicit save passed.");
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkWorkforcePlannerWindow();
}
