import { SaveStatus } from "../apps/common/save-status.js";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createGmWriteAuthority } from "../data/gm-write-authority.js";
import { createWriteQueue } from "../data/write-queue.js";
import { assertAvailableEntityId, assertNoNewEntityCollisions } from "../data/entity-identity.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { clone } from "../data/utils.js";
import { createSkyholdSplitStorage } from "../data/split-storage.js";
import { createSkyholdSocketApi } from "../data/socket.js";
import { SETTING_META, SETTING_HOLDINGS, SETTING_CATALOG, SETTING_DATA } from "../data/constants.js";
import { normalizeRandomEventTables } from "../data/random-events.js";
import { stableDataHash } from "../data/storage-commit.js";
import { RenderSchedulerMixin, isEditableFocusTarget, requestFocusAwareRender, rerenderOpenApplications } from "../apps/common/render-scheduler.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";

/** Verifies GM write authority, ownership, transport failures and render scheduling while restoring platform fixtures. */
export async function checkUiOwnership() {
  const saved = { game: globalThis.game, foundry: globalThis.foundry, ui: globalThis.ui,
    frame: globalThis.requestAnimationFrame, hooks: globalThis.Hooks };
  const gm = { id: "gm-a", isGM: true, active: true };
  const second = { id: "gm-b", isGM: true, active: true };
  const player = { id: "player", isGM: false, active: true };
  const users = new Map([gm, second, player].map((row) => [row.id, row]));
  let id = 0;
  try {
    globalThis.game = { user: gm, users: { contents: [...users.values()], get: (key) => users.get(key) } };
    globalThis.foundry = { applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: (Base) => Base } },
      utils: { randomID: () => `fixture-${++id}`, setProperty(object, dottedPath, value) {
        const keys = dottedPath.split("."); const last = keys.pop();
        keys.reduce((row, key) => row[key], object)[last] = value;
      } } };
    globalThis.ui = { notifications: { warn() {}, info() {} } };
    globalThis.Hooks = { callAll() {} };
    let data = normalizeSkyholdData(clone(DEFAULT_SKYHOLD_DATA));
    data.meta.revision = 7;
    let writes = 0;
    const responses = [];
    const writer = createGmWriteAuthority({ getData: () => data, enqueueWrite: createWriteQueue(),
      persistData: async (next) => { data = clone(next); writes++; return { data, changed: true }; },
      notifyChanged() {}, user: () => gm, authority: () => gm, sender: (key) => users.get(key),
      socket: () => ({ emit: (_channel, payload) => responses.push(payload) }) });
    const a = clone(data); a.meta.revision = 8; a.holdings[0].name = "A";
    const b = clone(data); b.meta.revision = 8; b.holdings[0].gm.notes = "B";
    const request = (operationId, draft, userId = second.id) => ({ type: "gmCommitRequest", operationId,
      requestId: operationId, userId, targetGmId: gm.id, expectedRevision: 7, scope: "holdings", data: draft });
    await Promise.all([writer.handle(request("a", a), second.id), writer.handle(request("b", b), second.id)]);
    assert.equal(writes, 1, "overlapping GM drafts must share one authority queue");
    assert.equal(data.holdings[0].name, "A");
    assert.equal(responses[1].command.code, "conflict", "stale draft must fail instead of overwriting A");
    await writer.handle(request("a", a), second.id);
    assert.equal(writes, 1, "transport retry must reuse its receipt");
    await writer.handle(request("a", b), second.id);
    assert.equal(responses.at(-1).command.code, "conflict", "retry with changed payload must fail");
    const responseCount = responses.length;
    await writer.handle(request("spoof", a), player.id);
    await writer.handle(request("player", a, player.id), player.id);
    assert.equal(responses.length, responseCount, "players cannot impersonate or submit full GM commits");
    await assert.rejects(writer.requestCommit(b, { baseRevision: 7, scope: "holdings" }), { code: "conflict" });
    let transported;
    const remote = createGmWriteAuthority({ user: () => second, authority: () => gm, sender: (key) => users.get(key),
      socket: () => ({ emit: (_channel, payload) => { transported = payload; } }), timeoutMs: 1000 });
    const draft = clone(data); draft.meta.revision = 9;
    await assert.rejects(remote.requestCommit(draft, { baseRevision: 8, scope: "holdings", localAuthority: true }),
      { code: "authority-offline" });
    assert.equal(transported, undefined, "an Actor transfer commit must stop rather than leave the executing authority");
    const wait = remote.requestCommit(draft, { baseRevision: 8, scope: "holdings" });
    await remote.handle({ type: "gmCommitResponse", requestId: transported.requestId,
      operationId: transported.operationId, userId: second.id, gmId: gm.id,
      command: { ok: true, operationId: transported.operationId, revision: 9 }, meta: draft.meta }, player.id);
    await writer.handle(transported, second.id);
    await remote.handle(responses.at(-1), gm.id);
    assert.equal((await wait).meta.revision, 9, "authenticated authority receipt must resolve the requesting GM");
    assert.equal(writes, 2);

    const notifyDraft = clone(data); notifyDraft.meta.revision = 10;
    const writerWithNotificationFailure = createGmWriteAuthority({
      getData: () => data, user: () => gm, authority: () => gm,
      persistData: async (saved) => ({ data: saved, changed: true }),
      notifyChanged() { throw new Error("notification transport unavailable"); }
    });
    const previousWarning = console.warn;
    const warnings = [];
    try {
      console.warn = (...args) => warnings.push(args);
      const saved = await writerWithNotificationFailure.requestCommit(notifyDraft, { baseRevision: 9, scope: "holdings" });
      assert.equal(saved.meta.revision, 10, "a notification error after the save must not become a failed commit");
      assert.equal(warnings.length, 1);
    } finally {
      console.warn = previousWarning;
    }

    for (const failAttempt of [1, 2]) {
      let attempts = 0;
      const disconnected = createGmWriteAuthority({ user: () => second, authority: () => gm,
        socket: () => ({ emit() { if (++attempts === failAttempt) throw new Error("GM transport disconnected"); } }), timeoutMs: 5 });
      await assert.rejects(disconnected.requestCommit(draft, { baseRevision: 8, scope: "holdings" }),
        (error) => failAttempt === 1
          ? error?.code === "socket-unavailable" && /disconnected/.test(error.message)
          : error?.code === "outcome-unknown" && error?.retryable === false,
        "GM commits report socket-unavailable before first emit and outcome-unknown if a timed retry loses transport");
      assert.equal(attempts, failAttempt);
    }

    const rows = [{ id: "a" }, { id: "b" }];
    assert.throws(() => assertAvailableEntityId(rows, "b", { current: rows[0] }), { code: "conflict" });
    assert.equal(assertAvailableEntityId(rows, " a ", { current: rows[0] }), "a");
    const existingDuplicates = { holdings: [{ id: "legacy" }, { id: "legacy" }] };
    assert.doesNotThrow(() => assertNoNewEntityCollisions(existingDuplicates, clone(existingDuplicates)), "unrelated saves preserve legacy duplicates");
    assert.throws(() => assertNoNewEntityCollisions({}, existingDuplicates), { code: "conflict" });
    const nestedLegacyDuplicates = { holdings: [{ id: "legacy" }, { id: "legacy", people: { list: [{ id: "p" }, { id: "p" }] } }] };
    assert.doesNotThrow(() => assertNoNewEntityCollisions(nestedLegacyDuplicates, clone(nestedLegacyDuplicates)),
      "legacy holdings with different nested duplicates retain their own comparison baseline");

    const settings = new Map([[SETTING_META, clone(data.meta)], [SETTING_HOLDINGS, clone(data.holdings)],
      [SETTING_CATALOG, clone(data.catalog)], [SETTING_DATA, clone(data)]]);
    const storage = createSkyholdSplitStorage({ settings: { get: (_module, key) => clone(settings.get(key)),
      set: async (_module, key, value) => {
        settings.set(key, clone(value));
        return clone(value);
      } } });
    const view = storage.getDataView();
    assert.throws(() => { view.holdings[0].name = "illegal"; }, TypeError);
    const mutable = storage.getData(); mutable.holdings[0].name = "draft";
    assert.notEqual(storage.getDataView().holdings[0].name, "draft", "get still returns an editable isolated draft");

    const { SkyholdRandomEventEditor } = await import("../apps/editors/random-event-editor.js");
    const { SkyholdData, handleSkyholdSocketPayload } = await import("../data/store.js");
    // Use the public store boundary as well as the isolated transport implementation.
    globalThis.game.settings = { get: (_module, key) => clone(settings.get(key)),
      set: async (_module, key, value) => { settings.set(key, clone(value)); return value; } };
    const storeResponses = [];
    globalThis.game.socket = { emit: (_channel, payload) => storeResponses.push(payload) };
    const staleRoot = SkyholdData.get();
    await SkyholdData.updateHolding(staleRoot.holdings[0].id, (row) => { row.gm.notes = "newer store edit"; });
    await assert.rejects(SkyholdData.set(staleRoot), { code: "conflict" }, "set must retain the revision of its input snapshot");
    const permitted = SkyholdData.get();
    permitted.holdings[0].visibility = "public";
    permitted.holdings[0].gm.playersCanEditOverview = true;
    permitted.holdings[0].gm.playersCanEditResidents = true;
    permitted.holdings[0].people.list = [{ id: "resident-a", name: "Same name" }, { id: "resident-b", name: "Same name" }];
    await SkyholdData.set(permitted);
    const beforePlayer = SkyholdData.get();
    const playerDraft = clone(beforePlayer); playerDraft.holdings[0].overview.publicNotes = "Authenticated player note";
    await handleSkyholdSocketPayload({ type: "playerDataPatchRequest", requestId: "player-patch", operationId: "player-patch",
      userId: player.id, targetGmId: gm.id, patch: buildPlayerPatch(beforePlayer, playerDraft) }, player.id);
    assert.equal(storeResponses.at(-1)?.command?.ok, true, "public socket wrapper must forward the trusted sender ID");
    assert.equal(SkyholdData.view().holdings[0].overview.publicNotes, "Authenticated player note");

    const base = SkyholdData.get();
    const authorityApi = createSkyholdSocketApi({ getData: storage.getData, enqueueWrite: createWriteQueue(),
      persistData: storage.persistData, notifyChanged() {} });
    const requestSent = new Promise((resolve) => {
      game.socket.emit = (_channel, payload) => {
        storeResponses.push(payload);
        if (payload.type === "playerDataPatchRequest") resolve(payload);
      };
    });
    game.user = player;
    const pendingPlayerSave = SkyholdData.transaction(async (playerRoot) => {
      playerRoot.holdings[0].overview.description = "Player changed the description";
      const gmRoot = storage.getData();
      gmRoot.holdings[0].overview.publicNotes = "GM changed the note during the transaction";
      gmRoot.meta.revision++;
      await storage.persistData(gmRoot, { normalized: true, scope: "holdings" });
    });
    const playerRequest = await Promise.race([requestSent, pendingPlayerSave.then(() => {
      throw new Error("Player transaction finished without requesting the authority GM");
    })]);
    game.user = gm;
    await authorityApi.handleSkyholdSocketPayload(playerRequest, player.id);
    game.user = player;
    await handleSkyholdSocketPayload(storeResponses.at(-1), gm.id);
    await pendingPlayerSave;
    game.user = gm;
    assert.equal(playerRequest.patch.baseRevision, base.meta.revision, "the patch must retain its draft revision");
    assert.deepEqual(playerRequest.patch.changes.map((change) => change.path), ["holdings.0.overview.description"]);
    const afterRace = SkyholdData.get();
    assert.equal(afterRace.holdings[0].overview.description, "Player changed the description");
    assert.equal(afterRace.holdings[0].overview.publicNotes, "GM changed the note during the transaction");

    const renamedResident = clone(afterRace);
    renamedResident.holdings[0].people.list[0].name = "First resident";
    const renamePatch = buildPlayerPatch(afterRace, renamedResident);
    const reorderedResidents = clone(afterRace);
    reorderedResidents.meta.revision++;
    reorderedResidents.holdings[0].people.list.reverse();
    assert.equal(validatePlayerPatch(reorderedResidents, renamePatch, player.id).ok, false,
      "equal old names must not allow a stale patch to edit a different resident at the same index");

    const { HoldingDomain } = await import("../apps/domains/holding-domain.js");
    const scopedData = { holdings: [{ id: "first", name: "First" }, { id: "second", name: "Second" }] };
    const originalTransaction = SkyholdData.transaction;
    const originalView = SkyholdData.view;
    let queuedUpdate;
    const manager = { ...HoldingDomain, activeHoldingId: "second", requestRender() {} };
    try {
      SkyholdData.view = () => scopedData;
      SkyholdData.transaction = async (update) => { queuedUpdate = update; return true; };
      await manager._updateActiveHoldingPath("holdings.1.name", "captured");
      manager.activeHoldingId = "first";
      queuedUpdate(scopedData);
      assert.equal(scopedData.holdings[1].name, "captured", "queued changes retain the original holding ID");
      assert.equal(scopedData.holdings[0].name, "First");
      scopedData.holdings.splice(1, 1);
      assert.notEqual(queuedUpdate(scopedData), true, "a deleted target must skip instead of using the first holding");
      assert.equal(scopedData.holdings[0].name, "First");
    } finally { SkyholdData.transaction = originalTransaction; SkyholdData.view = originalView; }

    let authorityChecks = 0;
    const interruptedWrites = [];
    const interrupted = createSkyholdSplitStorage({ settings: { get: (_module, key) => clone(settings.get(key)),
      set: async (_module, key, value) => { interruptedWrites.push(key); return clone(value); } }, assertWriteAuthority() {
      if (++authorityChecks > 1) throw Object.assign(new Error("authority changed"), { code: "authority-offline" });
    } });
    const interruptedDraft = interrupted.getData(); interruptedDraft.holdings[0].name = "interrupted";
    interruptedDraft.meta.revision++;
    await assert.rejects(interrupted.persistData(interruptedDraft, { normalized: true, scope: "holdings" }), { code: "authority-offline" });
    assert.deepEqual(interruptedWrites, [SETTING_META], "handoff stops further setting writes after the pending marker");
    const updateHolding = SkyholdData.updateHolding;
    const holding = clone(data.holdings[0]);
    const tables = normalizeRandomEventTables(holding.gm.eventTables);
    holding.gm.eventTables = clone(tables);
    const editor = Object.create(SkyholdRandomEventEditor.prototype);
    Object.assign(editor, { holdingId: holding.id, _draftSourceHash: stableDataHash(tables),
      _saveStatus: new SaveStatus({ mode: "manual" }), _dirty: true, _commitOpenEditors() {}, _ensureDraftTables: () => clone(tables) });
    let eventWrites = 0;
    try {
      SkyholdData.updateHolding = async (_key, update) => { const result = update(holding);
        if (result === true) eventWrites++; return result === true; };
      holding.gm.eventTables.general.title = "New external title";
      await editor._saveDraftTables({ render: false });
      assert.equal(holding.gm.eventTables.general.title, "New external title");
      assert.equal(editor._dirty, true, "conflict must preserve the draft");
      assert.equal(eventWrites, 0);
      holding.gm.eventTables = clone(tables);
      holding.gm.notes = "unrelated";
      await editor._saveDraftTables({ render: false });
      assert.equal(eventWrites, 1, "an unrelated holding change must not invalidate event tables");
    } finally { SkyholdData.updateHolding = updateHolding; }

    let frame;
    let renders = 0;
    globalThis.requestAnimationFrame = (callback) => { frame = callback; return 1; };
    const App = RenderSchedulerMixin(class { render() { renders++; } async _onClose() {} });
    const app = new App();
    const scheduled = app.requestRender();
    await app._onClose({}); await frame(); await scheduled;
    assert.equal(renders, 0, "a closed generation must cancel a queued render");
    assert.equal(app.requestRender(), null, "late async completion must not reopen a closed window");
    app.render();
    const reopened = app.requestRender(); await frame(); await reopened;
    assert.equal(renders, 2, "explicit reopening restores render scheduling");
    const ClosingApp = RenderSchedulerMixin(class {
      render() { this.count = (this.count ?? 0) + 1; }
      async _onClose() {}
      async _preClose({ cancel }) {
        if (cancel === "throw") throw new Error("resident-draft-unsaved");
        return !cancel;
      }
      async close(options) { if (await this._preClose(options)) await this._onClose(options); }
    });
    for (const cancel of [false, true, "throw"]) {
      const window = new ClosingApp();
      const pending = window.requestRender();
      const staleFrame = frame;
      const closing = window.close({ cancel });
      assert.equal(window.requestRender(), null);
      assert.equal(requestFocusAwareRender(window), null);
      await staleFrame();
      await pending;
      assert.equal(window.count, undefined, "cancelled frame must not render during _preClose");
      if (cancel === "throw") await assert.rejects(closing, /resident-draft-unsaved/);
      else await closing;
      if (cancel) {
        await frame();
        assert.equal(window.count, 1, "aborted close replays renders queued before or during close");
        const resumed = window.requestRender(); await frame(); await resumed;
        assert.equal(window.count, 2);
      } else {
        assert.equal(window.count, undefined, "completed close discards queued renders");
      }
    }
    {
      const window = new ClosingApp();
      const closing = window.close({ cancel: true });
      assert.equal(window.requestRender({ focus: false }), null);
      await closing;
      await frame();
      assert.equal(window.count, 1, "render requested solely while close was vetoed still runs after abort");
    }
    {
      let defer = true;
      const window = new ClosingApp();
      const closing = window.close({ cancel: true });
      assert.equal(requestFocusAwareRender(window, { shouldDefer: () => defer }), null);
      await closing;
      assert.equal(window.count, undefined, "focus-aware render replayed after aborted close still respects shouldDefer");
      defer = false;
      const next = requestFocusAwareRender(window, { shouldDefer: () => defer });
      await frame(); await next;
      assert.equal(window.count, 1);
    }
    const frames = [];
    globalThis.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
    const race = new App();
    const oldQueue = race.requestRender(); await race._onClose({});
    race.render(); const newQueue = race.requestRender();
    await frames[0](); await oldQueue;
    await frames[1](); await newQueue;
    assert.equal(renders, 4, "an old cancelled frame must not clear the reopened window's new queue");

    // Focus-aware remote rerender (T6 regression): tab/button focus must not block live updates,
    // while editable input/select/textarea focus defers and flushes cleanly on focusout or close.
    const previousDocument = globalThis.document;
    try {
      const tabButton = { tagName: "BUTTON", matches: () => false };
      const textInput = { tagName: "INPUT", type: "number", matches: (s) => s.includes("input") };
      const submitInput = { tagName: "INPUT", type: "submit", matches: () => false };
      const selectField = { tagName: "SELECT", matches: (s) => s.includes("select") };
      const textArea = { tagName: "TEXTAREA", matches: (s) => s.includes("textarea") };
      const contentEditable = { tagName: "DIV", isContentEditable: true, matches: () => false };
      assert.equal(isEditableFocusTarget(tabButton), false);
      assert.equal(isEditableFocusTarget(submitInput), false);
      assert.equal(isEditableFocusTarget(textInput), true);
      assert.equal(isEditableFocusTarget(selectField), true);
      assert.equal(isEditableFocusTarget(textArea), true);
      assert.equal(isEditableFocusTarget(contentEditable), true);

      const makeRoot = (nodes) => {
        const listeners = [];
        return {
          listeners,
          contains: (node) => nodes.includes(node),
          addEventListener: (type, fn, opts) => {
            const entry = { type, fn, aborted: false };
            opts?.signal?.addEventListener?.("abort", () => { entry.aborted = true; });
            listeners.push(entry);
          },
          fireFocusOut(relatedTarget) {
            for (const entry of [...listeners]) {
              if (entry.type === "focusout" && !entry.aborted) entry.fn({ relatedTarget });
            }
          }
        };
      };

      for (const moved of [false, true]) {
        const old = { tagName: "BUTTON", isConnected: true, getAttribute: name => name === "data-ship-window-tab" ? "finance" : null };
        const replacement = { focus(options) { assert.equal(options.preventScroll, true); document.activeElement = this; } };
        const other = { tagName: "INPUT" };
        globalThis.document = { activeElement: old, body: {} };
        const replacing = new App();
        replacing.element = { contains: node => node === old };
        replacing.render = async () => {
          old.isConnected = false;
          replacing.element = { querySelector: selector => selector === 'button[data-ship-window-tab="finance"]' ? replacement : null };
          await Promise.resolve();
          document.activeElement = moved ? other : document.body;
        };
        const pending = replacing.requestRender({ focus: false });
        await frames.pop()();
        await pending;
        assert.equal(document.activeElement, moved ? other : replacement);
      }

      for (const profile of [null, "cutter"]) {
        const attrs = { "data-action": "ship-create-profile", "data-ship-profile": profile, "data-ship-name": profile && "Новый каттер" };
        const original = { tagName: "BUTTON", getAttribute: name => attrs[name] ?? null, isConnected: true };
        const first = { focus() { document.activeElement = this; } };
        const cutter = { focus: first.focus };
        globalThis.document = { activeElement: original, body: {} };
        const profiles = new App();
        profiles.element = { contains: node => node === original };
        profiles.render = () => {
          original.isConnected = false;
          document.activeElement = document.body;
          profiles.element = {
            querySelector: () => first,
            querySelectorAll: selector => selector.includes('[data-ship-profile="cutter"]') && selector.includes('[data-ship-name="Новый каттер"]')
              ? [cutter] : [first, cutter]
          };
        };
        const pending = profiles.requestRender({ focus: false });
        await frames.pop()();
        await pending;
        assert.equal(document.activeElement, profile ? cutter : document.body);
      }

      const focusRoot = makeRoot([tabButton, textInput, selectField]);
      let focusRenders = 0;
      const focusApp = new App();
      focusApp.element = focusRoot;
      focusApp.requestRender = () => { focusRenders += 1; };

      // 1. Focus on a tab button inside the window must rerender immediately.
      globalThis.document = { activeElement: tabButton };
      rerenderOpenApplications([focusApp], { skipFocused: true });
      assert.equal(focusRenders, 1, "button/tab focus inside window must not skip remote rerenders");

      // 2. Focus on an editable input defers without duplicating focusout listeners across rapid updates.
      globalThis.document = { activeElement: textInput };
      rerenderOpenApplications([focusApp], { skipFocused: true });
      rerenderOpenApplications([focusApp], { skipFocused: true });
      assert.equal(focusRenders, 1, "editable input focus defers remote rerenders");
      assert.equal(focusRoot.listeners.filter((l) => !l.aborted).length, 1, "rapid updates attach a single focusout listener");

      // 3. Moving focus to another editable field inside the window keeps it deferred.
      focusRoot.fireFocusOut(selectField);
      assert.equal(focusRenders, 1, "moving focus between editable fields stays deferred");

      // 4. Leaving editable fields (e.g. clicking tab button or outside) flushes exactly once.
      focusRoot.fireFocusOut(tabButton);
      assert.equal(focusRenders, 2, "leaving editable fields flushes the deferred rerender");
      focusRoot.fireFocusOut(null);
      assert.equal(focusRenders, 2, "aborted/cleared listener does not trigger redundant renders");

      // 5. Closing while deferred aborts listener and prevents zombie render.
      const closingRoot = makeRoot([textInput]);
      let closingRenders = 0;
      const closingApp = new App();
      closingApp.element = closingRoot;
      closingApp.requestRender = () => { closingRenders += 1; };
      globalThis.document = { activeElement: textInput };
      requestFocusAwareRender(closingApp, { skipFocused: true });
      await closingApp._onClose({});
      closingRoot.fireFocusOut(null);
      assert.equal(closingRenders, 0, "closing window aborts deferred focusout render");

      // 6. shouldDefer guard holds render while busy/dirty even after leaving editable fields.
      const guardedRoot = makeRoot([textInput, tabButton]);
      let guardedRenders = 0;
      let busy = true;
      const guardedApp = new App();
      guardedApp.element = guardedRoot;
      guardedApp.requestRender = () => { guardedRenders += 1; };
      globalThis.document = { activeElement: textInput };
      requestFocusAwareRender(guardedApp, { skipFocused: true, shouldDefer: () => busy });
      guardedRoot.fireFocusOut(tabButton);
      assert.equal(guardedRenders, 0, "shouldDefer keeps render deferred while busy/unsaved");
      busy = false;
      guardedRoot.fireFocusOut(null);
      assert.equal(guardedRenders, 1, "once guard clears, focusout flushes deferred render");

      // 7. Resident editor must preserve _renderAfterDraftSave when a dirty edit preempts the queued RAF render.
      const { SkyholdResidentEditor } = await import("../apps/editors/resident-editor.js");
      const resFrames = [];
      globalThis.requestAnimationFrame = (callback) => { resFrames.push(callback); return resFrames.length; };
      const resEditor = new SkyholdResidentEditor({ holdingId: holding.id, personId: "p-race" });
      let superRenderCalls = 0;
      const superProto = Object.getPrototypeOf(SkyholdResidentEditor.prototype);
      const hadOwnRender = Object.hasOwn(superProto, "render");
      const origSuperRender = superProto.render;
      resEditor.element = { querySelector: () => null, contains: () => false };
      resEditor._manager = () => ({ _savePersonEditorDraft: async () => true });
      superProto.render = function () {
        this._renderSchedulerClosed = false;
        superRenderCalls += 1;
        return this;
      };
      try {
        await resEditor._queueDraftSave(async () => true, { render: true });
        assert.equal(resEditor._renderAfterDraftSave, true, "render flag stays armed until the actual render runs");
        resEditor._saveStatus.markDirty();
        while (resFrames.length) await resFrames.shift()();
        assert.equal(superRenderCalls, 0, "dirty draft preempts background render without clobbering DOM");
        assert.equal(resEditor._renderAfterDraftSave, true, "preempted render keeps _renderAfterDraftSave armed");
        await resEditor._queueDraftSave(async () => true, { render: false });
        while (resFrames.length) await resFrames.shift()();
        assert.equal(superRenderCalls, 1, "subsequent ordinary save flushes the deferred resident editor render");
        assert.equal(resEditor._renderAfterDraftSave, false, "actual render clears _renderAfterDraftSave");
      } finally {
        if (hadOwnRender) superProto.render = origSuperRender;
        else delete superProto.render;
        SkyholdResidentEditor.instances.delete(resEditor);
      }
    } finally {
      globalThis.document = previousDocument;
    }
  } finally {
    globalThis.game = saved.game; globalThis.foundry = saved.foundry; globalThis.ui = saved.ui;
    globalThis.requestAnimationFrame = saved.frame;
    globalThis.Hooks = saved.hooks;
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkUiOwnership();
  console.log("UI ownership: GM queue/auth/replay/conflict, identity, frozen view, event drafts and close generation passed.");
}
