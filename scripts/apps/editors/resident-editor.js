import { COMMAND_ERROR } from "../../data/command-result.js";
import { MODULE_ID } from "../../data/constants.js";
import { DisclosureState } from "../common/disclosure-state.js";
import { SkyholdData } from "../../data/store.js";
import { SaveStatus, syncSaveStatus } from "../common/save-status.js";
import { bindGlobalInputGuard, bindInputGuards, unbindGlobalInputGuard } from "../../utils/input-guards.js";
import { getSkyholdManager, requestSkyholdAppRender } from "../registry.js";
import { bindFloatingTooltips, hideFloatingTooltip } from "../common/floating-tooltip.js";
import { WindowFrameMixin } from "../common/window-frame.js";
import { focusApplicationContent, restoreApplicationFocus } from "../common/window-focus-keeper.js";
import { RenderSchedulerMixin, requestFocusAwareRender } from "../common/render-scheduler.js";
import { delegatedEvent } from "../common/delegated-events.js";
import { canWriteResidentEditorField, captureResidentEditorDraft, residentEditorAccess, RESIDENT_EDIT_DENIED } from "../domains/events/resident-events.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

export class SkyholdResidentEditor extends WindowFrameMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))) {
  static instances = new Set();

  static open({ holdingId = "", personId = "" } = {}) {
    const existing = [...this.instances].find((app) => app.holdingId === holdingId && app.personId === personId);
    if (existing) {
      const state = existing._saveStatus.context.state;
      if (existing._pendingDraftSave || state !== "saved") {
        focusApplicationContent(existing, { options: { focus: true }, preferredSelector: ".person-name input" });
      } else {
        existing.render({ force: true, focus: true });
      }
      return existing;
    }
    const app = new this({ holdingId, personId }, {
      position: {
        width: 1260,
        height: "auto"
      }
    });
    app.render({ force: true, focus: true }).then(() => {
      const root = app.element;
      if (!root) return;
      app.setPosition({ width: 1260, height: "auto" });
      app._bindWindowFrameSync(root);
    });
    return app;
  }

  static rerenderOpen({ skipFocused = true } = {}) {
    for (const app of this.instances) {
      requestFocusAwareRender(app, {
        skipFocused: !app._discardDeniedDraft() && skipFocused,
        shouldDefer: () => Boolean(app._pendingDraftSave || app._saveStatus.context.state !== "saved")
      });
    }
  }

  constructor({ holdingId = "", personId = "" } = {}, options = {}) {
    super(options);
    this.holdingId = String(holdingId ?? "");
    this.personId = String(personId ?? "");
    this._saveStatus = new SaveStatus({ onChange: () => syncSaveStatus(this.element, this._saveStatus) });
    SkyholdResidentEditor.instances.add(this);
  }

  _discardDeniedDraft({ preserveActiveSave = true, preserveError = false } = {}) {
    if (game.user?.isGM || !this.holdingId || !this.personId) return false;
    try {
      if (!residentEditorAccess(this).denied) return false;
    } catch (error) {
      console.error("FBL Skyhold | Cannot verify resident permissions", error);
      return false;
    }
    this._residentEditorAbortController?.abort();
    this._renderAfterDraftSave = false;
    this._fieldFocusSelector = "";
    if ((!preserveActiveSave || !this._activeDraftSave) && (!preserveError || !this._lastDraftSaveError)) {
      this._pendingDraftSave = null;
      this._saveStatus = new SaveStatus({ onChange: () => syncSaveStatus(this.element, this._saveStatus) });
    }
    return true;
  }

  async render(...args) {
    if (this.element && this._saveStatus.context.state !== "saved" && !this._discardDeniedDraft() && args[0]?.focus === false) {
      this._renderAfterDraftSave = true;
      return this;
    }
    this._renderAfterDraftSave = false;
    return super.render(...args);
  }

  _manager({ warn = false } = {}) {
    const manager = getSkyholdManager();
    if (!manager && warn) ui.notifications?.warn?.("Открой менеджер поселения, чтобы редактировать жителя.");
    if (manager && String(manager.activeHoldingId ?? "") !== this.holdingId) {
      if (warn) ui.notifications?.warn?.("Редактор относится к другому владению. Вернись к нему в менеджере и открой жителя снова.");
      return null;
    }
    return manager;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const data = SkyholdData.view();
    const { holding, holdingIndex, person, permissions, denied } = residentEditorAccess(this, data);
    const manager = this._manager();
    const canEdit = Boolean(person && manager && permissions.canEditResidents);
    let prepared = null;
    if (canEdit) {
      const workOptionsContext = manager._residentWorkOptionsContext(holding);
      prepared = manager._preparePersonRows(holding, true, person.dead ? "cemetery" : "living", false, {
        workOptionsContext,
        editorPersonId: this.personId
      }).find((row) => String(row?.id ?? "") === this.personId) ?? null;
    }
    return {
      ...context,
      holdingId: this.holdingId,
      holdingIndex,
      holdingName: holding?.name || "Владение",
      person: prepared ? { ...prepared, beliefSuggestions: manager._beliefSuggestions(data, holding, Boolean(game.user?.isGM)) } : null,
      draftPerson: canEdit ? person : null,
      canWriteField: canEdit ? (path) => canWriteResidentEditorField(data, {
        holdingIndex, personIndex: holding.people.list.indexOf(person), person
      }, permissions, path) : () => false,
      hasPerson: Boolean(person),
      canEdit,
      canEditBuildings: permissions.canEditBuildings,
      isGM: Boolean(game.user?.isGM),
      saveStatus: this._saveStatus.context,
      error: !holding
        ? "Владение недоступно."
        : !person
          ? "Житель больше не найден."
          : denied
            ? RESIDENT_EDIT_DENIED
            : !manager
              ? "Открой менеджер поселения и выбери нужное владение."
              : !canEdit ? "Для записи нужен активный ГМ." : ""
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    // ApplicationV2 applies its initial position after _onRender. The first
    // frame is therefore bound by open() only after render() fully resolves;
    // otherwise an intrinsic narrow frame can overwrite the requested width.
    if (!options?.isFirstRender) this._bindWindowFrameSync(root);
    bindInputGuards(root);
    bindGlobalInputGuard(this, root);
    bindFloatingTooltips(this, root);
    syncSaveStatus(root, this._saveStatus);
    this._selectionDisclosures ??= new DisclosureState();
    this._selectionDisclosures.bind(root);
    const editor = root.querySelector(".fbls-person-editor.v2");
    if (editor && context.canWriteField) {
      const personPath = editor.querySelector("[data-field]")?.dataset?.field?.match(/^(holdings\.\d+\.people\.list\.\d+)\./)?.[1] ?? "";
      const workAllocationsPath = personPath ? `${personPath}.workAllocations` : "";
      for (const field of editor.querySelectorAll("[data-field], [data-work-assignment-field], [data-work-allocation-target], [data-trait-add-field], [data-traits-field]")) {
        const { field: path, workAssignmentField, workAllocationTarget, traitAddField, traitsField } = field.dataset;
        const allocationPath = workAllocationTarget === undefined ? "" : workAllocationsPath;
        if (!context.canWriteField(path || workAssignmentField || allocationPath || traitAddField || traitsField)) field.disabled = true;
      }
      captureResidentEditorDraft(editor, context.draftPerson, () => {
        if (this._discardDeniedDraft()) requestFocusAwareRender(this, { skipFocused: false });
      });
    }
    this._bindEditorEvents(root);
    const selector = this._fieldFocusSelector;
    this._fieldFocusSelector = "";
    if (selector && (!document.activeElement || document.activeElement === document.body)) {
      const field = root.querySelector(selector) ?? (selector.startsWith("[data-work-allocation-target]")
        ? root.querySelector('[data-action="add-work-allocation"]:not(:disabled), .person-name input:not(:disabled)') : null);
      field?.focus({ preventScroll: true });
    }
    focusApplicationContent(this, { root, options, preferredSelector: ".person-name input" });
  }

  _bindEditorEvents(root) {
    this._residentEditorAbortController?.abort?.();
    const controller = new AbortController();
    this._residentEditorAbortController = controller;
    const listener = { signal: controller.signal };
    root.addEventListener("input", (event) => {
      if (event.target?.matches?.("[data-field], [data-work-assignment-field], [data-work-allocation-target]")) this._saveStatus.markDirty();
    }, listener);

    root.querySelectorAll("[data-field]").forEach((field) => field.addEventListener("change", () => {
      return this._saveDraft(field, { render: String(field.dataset.field ?? "").includes(".workAllocations.") });
    }, listener));
    root.querySelectorAll("[data-work-allocation-target]").forEach((field) => field.addEventListener("change", () => {
      return this._saveDraft(field, { render: true });
    }, listener));

    root.querySelectorAll("[data-work-assignment-field]").forEach((field) => field.addEventListener("change", (event) => {
      event.preventDefault();
      return this._queueDraftSave((manager) => manager._onPersonEditorWorkAssignmentChange(delegatedEvent(event, field), { propagateUnknown: true }), { render: true });
    }, listener));

    root.querySelectorAll("[data-trait-add-field]").forEach((field) => field.addEventListener("change", async (event) => {
      const manager = this._manager({ warn: true });
      if (!manager) return;
      await manager._onTraitAddChange(event);
      bindFloatingTooltips(this, root);
      await this._saveDraft(field);
    }, listener));

    root.addEventListener("click", async (event) => {
      const button = event.target?.closest?.("[data-action='remove-trait']");
      const editor = button?.closest?.(".fbls-person-editor.v2");
      if (!editor || !root.contains(editor)) return;
      event.preventDefault();
      const manager = this._manager({ warn: true });
      if (!manager) return;
      await manager._onRemoveTrait(delegatedEvent(event, button));
      bindFloatingTooltips(this, root);
      await this._saveDraft(editor);
    }, listener);

    for (const [action, method] of [["add-work-allocation", "_onAddWorkAllocation"], ["remove-work-allocation", "_onRemoveWorkAllocation"]]) {
      root.querySelectorAll(`[data-action='${action}']`).forEach((button) => button.addEventListener("click", async (event) => {
        event.preventDefault();
        const editor = button.closest(".fbls-person-editor.v2");
        if (!editor || editor.inert) return;
        const restoreFocus = document.activeElement === button;
        // Allocation controls address the rendered indices until the form is refreshed.
        editor.inert = true;
        try {
          const saved = await this._queueDraftSave((manager) => manager[method](delegatedEvent(event, button), { propagateUnknown: true }));
          if (saved) await this.requestRender({ focus: false });
        } finally {
          editor.inert = false;
          if (restoreFocus && document.activeElement === document.body) {
            const target = button.isConnected ? button : this.element?.querySelector?.("[data-action='add-work-allocation']");
            target?.focus({ preventScroll: true });
          }
        }
      }, listener));
    }

    root.querySelectorAll("[data-action='close-person-editor']").forEach((button) => button.addEventListener("click", async (event) => {
      event.preventDefault();
      await this.close();
    }, listener));
    root.querySelector("[data-action='reload-resident-editor']")?.addEventListener("click", async (event) => {
      event.preventDefault();
      const manager = this._manager({ warn: true });
      if (!manager || this._pendingDraftSave) return;
      if (!await manager._confirmAction("Обновить карточку", "Загрузить сохранённые данные и сбросить несохранённые правки?")) return;
      if (this._pendingDraftSave) return;
      this._saveStatus = new SaveStatus({ onChange: () => syncSaveStatus(this.element, this._saveStatus) });
      await this.requestRender({ focus: false });
    }, listener);
  }

  _saveDraft(element = this.element, options = {}) {
    if (options.render && globalThis.document?.activeElement === element) {
      const field = element.getAttribute("data-field");
      if (field) this._fieldFocusSelector = `[data-field="${globalThis.CSS.escape(field)}"]`;
      else if (element.hasAttribute("data-work-allocation-target") && element.dataset.allocationId) {
        this._fieldFocusSelector = `[data-work-allocation-target][data-allocation-id="${globalThis.CSS.escape(element.dataset.allocationId)}"]`;
      }
    }
    const target = element?.querySelector?.(".fbls-person-editor.v2") ?? element;
    return this._queueDraftSave((manager) => manager._savePersonEditorDraft({ currentTarget: target }), options);
  }

  _queueDraftSave(save, { render = false } = {}) {
    const previous = this._pendingDraftSave;
    this._renderAfterDraftSave ||= render;
    const status = this._saveStatus;
    this._lastDraftSaveError = null;
    const pending = status.track(async () => {
      // Read the resident revision only after the previous edit has committed.
      if (previous && !await previous) return false;
      if (status !== this._saveStatus) return false;
      const manager = this._manager({ warn: true });
      return manager ? save(manager) : false;
    }).catch((error) => {
      this._lastDraftSaveError = error;
      console.error("FBL Skyhold | Failed to save resident editor", error);
      if (error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN) {
        ui.notifications?.warn?.(error.message || "Исход сохранения изменений неизвестен. Проверьте данные поселения перед повтором.");
      } else ui.notifications?.error?.("Не удалось сохранить жителя. Подробности в консоли.");
      return false;
    }).finally(() => {
      if (this._activeDraftSave === pending) this._activeDraftSave = null;
      if (this._pendingDraftSave !== pending) return;
      this._pendingDraftSave = null;
      if (this._discardDeniedDraft({ preserveActiveSave: false, preserveError: true })) return;
      if (this._saveStatus.context.state !== "saved") return;
      if (this._renderAfterDraftSave) this.requestRender({ focus: false });
      else if (this._deferredFocusRender) requestFocusAwareRender(this, { skipFocused: true });
    });
    if (status === this._saveStatus) {
      this._pendingDraftSave = pending;
      this._activeDraftSave = pending;
    }
    return pending;
  }

  async _preClose(options) {
    await super._preClose(options);
    const unsaved = () => Object.assign(new Error("Черновик жителя не сохранён. Редактор остаётся открытым."), { code: "resident-draft-unsaved" });
    const allowDeniedClose = () => {
      if (!this._discardDeniedDraft({ preserveActiveSave: false })) return false;
      if (this._lastDraftSaveError) {
        this._lastDraftSaveError = null;
        ui.notifications?.warn?.("Исход отправленного сохранения жителя не подтверждён; право редактирования уже отозвано. Проверьте карточку после обновления.");
      }
      return true;
    };
    while (this._pendingDraftSave || this._activeDraftSave) {
      const active = this._pendingDraftSave ?? this._activeDraftSave;
      if (!await active) {
        if (allowDeniedClose()) return;
        throw unsaved();
      }
    }
    if (allowDeniedClose()) return;
    if (this.element?.querySelector?.(".fbls-person-editor.v2") && this._saveStatus.context.state !== "saved") {
      if ((!await this._saveDraft() || this._saveStatus.context.state !== "saved") && !allowDeniedClose()) throw unsaved();
    }
  }

  async close(options = {}) {
    try { return await super.close(options); }
    catch (error) {
      if (error.code !== "resident-draft-unsaved") throw error;
      return this;
    }
  }

  async _onClose(options) {
    this._selectionDisclosures?.close();
    await super._onClose(options);
    SkyholdResidentEditor.instances.delete(this);
    this._residentEditorAbortController?.abort?.();
    hideFloatingTooltip(this);
    unbindGlobalInputGuard(this);
    this._unbindWindowFrameSync();
    const manager = getSkyholdManager();
    const render = requestSkyholdAppRender({ deferForActiveWindow: false });
    if (render?.then) await render;
    restoreApplicationFocus(this, { root: manager?.element });
  }
}

SkyholdResidentEditor.DEFAULT_OPTIONS = {
  classes: ["fbl-skyhold", "fbl-skyhold-resident-editor"],
  tag: "section",
  window: {
    title: "Житель",
    icon: "fa-solid fa-user-pen",
    resizable: true
  },
  position: {
    width: 1260,
    height: "auto"
  }
};

SkyholdResidentEditor.PARTS = {
  body: { template: `modules/${MODULE_ID}/templates/resident-editor.hbs` }
};
