import { WindowFrameMixin } from "../common/window-frame.js";
import { buildingProductionOperations, canReadWorkTarget, productionOperationFunctionId } from "../../data/access-guard.js";
import { MODULE_ID } from "../../data/constants.js";
import { foundryDialogV2 } from "../../integrations/foundry-runtime.js";
import { bindDelegatedActions, unbindDelegatedActions } from "../common/delegated-events.js";
import { bindTabNavigation } from "../common/tab-navigation.js";
import { rememberApplicationFocusReturn, restoreApplicationFocus } from "../common/window-focus-keeper.js";
import { ensureSkyholdStylesheet } from "../lazy-styles.js";
import { ensureSkyholdTemplateGroup } from "../template-preload.js";
import { parseBuildingFields } from "../domains/building/edit-fields-v74.js";
import { clearNativeEditedRoot, hasNativeCollection, nativeInput, updateNativeDraft } from "../domains/building/native-draft.js";
import { describeBuildingPreview } from "../domains/building/preview-model-v74.js";
import { createBuildingCommandClient } from "./command-client.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
export const buildingTemplate = (name) => `modules/${MODULE_ID}/templates/buildings/${name}.hbs`;

export async function prepareBuildingAssets() {
  await Promise.all([ensureSkyholdTemplateGroup("buildingsV74"), ensureSkyholdStylesheet("buildingsV74")]);
}

export async function confirmBuildingCommand(preview, command) {
  const context = describeBuildingPreview(preview, command);
  const content = globalThis.Handlebars.partials[buildingTemplate("confirmation")](context);
  const Dialog = foundryDialogV2();
  const config = { window: { title: context.title }, classes: ["fbl-skyhold"], modal: true, rejectClose: false, content };
  if (context.blocked) {
    await Dialog.prompt({ ...config, ok: { label: "Закрыть" } });
    return false;
  }
  return Dialog.confirm({ ...config, yes: { label: "Подтвердить" }, no: { label: "Вернуться" } });
}

const readControl = (control) => control.type === "checkbox" ? control.checked : control.value;
const escape = (value) => String(value).replace(/["\\]/g, "\\$&");

export function rememberBuildingFocus(app, target) {
  const focus = rememberApplicationFocusReturn(app, target);
  if (focus && target.dataset?.functionId) {
    const { buildingId, functionId } = target.dataset;
    const building = buildingId ? `[data-building-id="${escape(buildingId)}"]` : "";
    focus.selector = buildingId ? `[data-action="v74-workforce"]${building}`
      : `[data-action="v74-workforce"][data-function-id="${escape(functionId)}"]`;
  }
  return focus;
}

export function restoreBuildingFocus(app, root, explicitReturn) {
  const planner = app._applicationFocusReturn?.element?.dataset?.functionId;
  if (!restoreApplicationFocus(app, { root }) || !explicitReturn || !planner) return;
  const target = root.ownerDocument?.activeElement;
  if (!target || !root.contains?.(target)) return;
  const container = target.closest?.("[data-v74-scroll], [data-render-scroll-key='manager-content']") ?? root;
  const bounds = container.getBoundingClientRect?.();
  const rootBounds = container === root ? null : root.getBoundingClientRect?.();
  const rect = target.getBoundingClientRect?.();
  if (!bounds || !rect) return;
  const top = rootBounds && Number.isFinite(rootBounds.top) ? Math.max(bounds.top, rootBounds.top) : bounds.top;
  const bottom = rootBounds && Number.isFinite(rootBounds.bottom) ? Math.min(bounds.bottom, rootBounds.bottom) : bounds.bottom;
  const left = rootBounds && Number.isFinite(rootBounds.left) ? Math.max(bounds.left, rootBounds.left) : bounds.left;
  const right = rootBounds && Number.isFinite(rootBounds.right) ? Math.min(bounds.right, rootBounds.right) : bounds.right;
  if (rect.top < top || rect.bottom > bottom || rect.left < left || rect.right > right) {
    target.scrollIntoView?.({ block: "nearest" });
  }
}

export function readBuildingForm(form, paths) {
  const controls = Array.from(form.elements).filter((control) =>
    control.dataset.v74Type && !control.disabled && (!paths || paths.has(control.name)));
  return parseBuildingFields(controls.map((control) =>
    ({ path: control.name, type: control.dataset.v74Type, value: readControl(control) })));
}

export function buildingControlCommand({ commandType: type, commandAction: action, operationId, batchId, mode, buildingId }, { crewId, herdDiscard, herdRelease } = {}) {
  const args = { ...(operationId ? { operationId } : {}), ...(batchId ? { batchId } : {}), ...(mode ? { mode } : {}) };
  if (type === "construction" && action === "roll") args.crewId = crewId;
  if (type === "demolition" && herdDiscard) args.herdDisposition = "discard";
  else if (type === "demolition" && herdRelease) args.herdDisposition = "release";
  return { type, action, buildingId, args };
}

export class BuildingWindowBaseV74 extends WindowFrameMixin(HandlebarsApplicationMixin(ApplicationV2)) {
  static DEFAULT_OPTIONS = {
    classes: ["fbl-skyhold", "fbls-buildings-v74"],
    position: { width: 720, height: 680 },
    window: { resizable: true }
  };

  static instances = new Set();

  static rerenderOpen({ skipFocused = false } = {}) {
    for (const app of this.instances) {
      if (app.constructor !== this || !app.rendered || app.client.busy) continue;
      const active = globalThis.document?.activeElement;
      const focusedInside = Boolean(active && app.element?.contains(active));
      const editingControl = focusedInside && /^(INPUT|TEXTAREA|SELECT)$/.test(String(active?.tagName ?? ""));
      const hasDrafts = Boolean(app.drafts?.size);
      if (!skipFocused || (!hasDrafts && !editingControl)) {
        app.render({ focus: false });
        continue;
      }
      const handleDeferred = (live) => {
        if (!app.rendered || app.client.busy) return;
        if (!app._hasReadableSubject(live)) {
          app.drafts?.clear?.();
          app.draftRevisions?.clear();
          app.render({ focus: false });
          return;
        }
        if (app._visibilitySignature(live) !== app._visibilitySignature(app.snapshot)) {
          app.render({ focus: false });
          return;
        }
        if (live?.revision !== undefined && app.snapshot?.revision !== undefined && live.revision === app.snapshot.revision) return;
        if (!app.notice?.canRetry) {
          app.notice = { tone: "warning", message: "Данные поселения обновились. Проверьте введённые поля перед сохранением." };
          app._renderNoticeElement();
        }
      };
      const state = app.ports?.readState?.({ holdingId: app.holdingId });
      if (state && typeof state.then === "function") state.then(handleDeferred).catch(() => {});
      else handleDeferred(state);
    }
  }

  _hasReadableSubject(snapshot) {
    if (!snapshot?.holding) return false;
    if (this.buildingId === undefined) return true;
    const exists = (snapshot.holding.buildings?.list ?? []).some((row) => String(row.id) === String(this.buildingId));
    return exists && canReadWorkTarget(snapshot.holding, { sourceId: this.buildingId }, snapshot.user);
  }

  _visibilitySignature(snapshot) {
    if (!this._hasReadableSubject(snapshot)) return "";
    const role = snapshot?.user?.isGM ? "gm" : "player";
    if (this.buildingId === undefined) return role;
    const building = (snapshot.holding.buildings?.list ?? []).find((row) => String(row.id) === String(this.buildingId));
    const ops = buildingProductionOperations(building)
      .filter((op) => canReadWorkTarget(snapshot.holding, { sourceId: this.buildingId, functionId: productionOperationFunctionId(op) }, snapshot.user))
      .map((op) => String(op.id ?? ""))
      .join(",");
    return `${role}|${ops}`;
  }

  _renderNoticeElement() {
    const noticeNode = this.element?.querySelector?.(".fbls-v74-notice");
    if (!noticeNode || !this.notice?.message) return;
    noticeNode.className = `fbls-v74-notice fbls-callout is-${this.notice.tone || "warning"}`;
    let paragraph = noticeNode.querySelector?.("p");
    if (!paragraph && noticeNode.ownerDocument?.createElement) {
      paragraph = noticeNode.ownerDocument.createElement("p");
      noticeNode.prepend?.(paragraph);
    }
    if (paragraph) paragraph.textContent = this.notice.message;
  }

  constructor({ holdingId, ports, returnTo }, options) {
    super(options);
    this.holdingId = holdingId;
    this.ports = ports;
    this.returnToParent = returnTo;
    this.drafts = new Map();
    this.draftRevisions = new Map();
    this.scroll = new Map();
    this.client = createBuildingCommandClient({
      dispatch: ports.dispatch, confirm: ports.confirm ?? confirmBuildingCommand, user: () => this.snapshot?.user,
      refresh: async () => { await this.render(); return this.snapshot?.revision; },
      notify: (notice) => { this.notice = notice; }
    });
  }

  async render(...args) {
    const firstRender = !this.rendered;
    const result = await super.render(...args);
    if (firstRender && this.element) this._bindWindowFrameSync(this.element);
    return result;
  }

  async _preRender(context, options) {
    await prepareBuildingAssets();
    await super._preRender(context, options);
  }

  async _prepareContext(options) {
    const root = this.element;
    const scroll = root?.querySelector?.("[data-v74-scroll]");
    if (scroll && this.renderedView) this.scroll.set(this.renderedView, scroll.scrollTop);
    const active = root?.ownerDocument?.activeElement;
    if (!this.pendingFocus && active && root.contains?.(active)) this.pendingFocus = this.focusDescriptor(active);
    const context = await super._prepareContext(options);
    this.snapshot = await this.ports.readState({ holdingId: this.holdingId });
    return { ...context, notice: this.notice };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.constructor.instances.add(this);
    const root = this.element;
    if (options?.isFirstRender) {
      const { width, height } = options.position ?? this.position;
      this.setPosition({ width, height });
    } else this._bindWindowFrameSync(root);
    const controller = bindDelegatedActions(this, root, {
      "v74-retry": "onRetry", "v74-submit": "onSubmitButton", "v74-row": "onNativeRow", "v74-resource": "onNativeResource", ...this.actions
    });
    if (!controller) return;
    bindTabNavigation(this, root, { signal: controller.signal });
    root.addEventListener("input", (event) => this.onFieldInput(event), { signal: controller.signal });
    root.addEventListener("change", (event) => this.onFieldInput(event), { signal: controller.signal });
    root.addEventListener("submit", (event) => this.onFormSubmit(event), { signal: controller.signal });
    root.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target.matches?.("[data-v74-search]") && !event.isComposing) {
        event.preventDefault();
        event.target.form.querySelector('[data-action="v74-submit"]')?.click();
      }
    }, { signal: controller.signal });
    this.renderedView = this.viewKey;
    const scroll = root.querySelector("[data-v74-scroll]");
    if (scroll) scroll.scrollTop = this.scroll.get(this.viewKey) ?? 0;
    this.restoreDrafts(root);
    this._applicationFocusReturn = this.pendingFocus;
    this.pendingFocus = null;
    const descriptor = this._applicationFocusReturn;
    const explicitReturn = Boolean(options?.focus === true || descriptor?.explicitReturn);
    const active = root.ownerDocument?.activeElement;
    const focusedElsewhere = Boolean(active && active !== root.ownerDocument.body
      && active !== root.ownerDocument.documentElement && active.isConnected !== false && !root.contains?.(active));
    if (descriptor && (!focusedElsewhere || explicitReturn)
      && (root.contains?.(descriptor.element) || (descriptor.selector && root.querySelector(descriptor.selector)))) {
      restoreBuildingFocus(this, root, explicitReturn);
    } else this._applicationFocusReturn = null;
  }

  changeNative(form, path, change) {
    if (!change || !this.snapshot.user?.isGM) return;
    const key = form.dataset.v74Form;
    const source = this.buildingId ? this.snapshot.holding.buildings.list.find((row) => row.id === this.buildingId)
      : this.snapshot.catalog.buildings.find((row) => row.id === this.templateId) ?? {};
    if (!this.drafts.has(key)) this.drafts.set(key, new Map());
    updateNativeDraft(source, this.drafts.get(key), path, change);
    if (!this.draftRevisions.has(key)) this.draftRevisions.set(key, this.snapshot.revision);
  }

  onNativeRow({ currentTarget }) {
    const { path, add } = currentTarget.dataset;
    const form = currentTarget.form ?? currentTarget.closest?.("[data-v74-form]");
    this.changeNative(form, path, { add, remove: !add });
    if (add) {
      this.pendingFocus = this.focusDescriptor(currentTarget);
    } else {
      const parts = String(path ?? "").split(".");
      const removedIndex = Number(parts.pop());
      const listPath = parts.join(".");
      const draft = this.drafts.get(form?.dataset?.v74Form);
      let list = draft?.get(parts[0]);
      for (const part of parts.slice(1)) list = list?.[part];
      const len = Array.isArray(list) ? list.length : 0;
      const fallbackPath = !Array.isArray(list) && listPath.startsWith("workerProfile.admission.clauses.")
        ? "workerProfile.admission.clauses" : listPath;
      const selector = len > 0
        ? `[data-action="v74-row"][data-path="${escape(`${listPath}.${Math.min(removedIndex, len - 1)}`)}"]`
        : `[data-action="v74-row"][data-path="${escape(fallbackPath)}"][data-add]`;
      this.pendingFocus = { selector, explicitReturn: true };
    }
    return this.render();
  }

  async onNativeResource({ currentTarget }) {
    if (!this.snapshot.user?.isGM) return;
    const { path, selectedId } = currentTarget.dataset;
    const form = currentTarget.form ?? currentTarget.closest?.("[data-v74-form]");
    const { SkyholdResourceCatalogEditor } = await import("../editors/resource-catalog-editor.js");
    return SkyholdResourceCatalogEditor.pick({
      selectedId,
      onSelect: (resource) => {
        if (!currentTarget.isConnected) throw new TypeError("Откройте выбор ресурса ещё раз.");
        this.changeNative(form, path, { resource });
        const focus = this.focusDescriptor(currentTarget);
        this.pendingFocus = focus ? { ...focus, explicitReturn: true } : null;
        return this.render();
      },
      onClose: () => {
        const selector = `[data-action="v74-resource"][data-path="${escape(path)}"]`;
        const target = currentTarget.isConnected ? currentTarget : this.element?.querySelector?.(selector);
        target?.focus?.();
      }
    });
  }

  onFieldInput(event) {
    const control = event.target;
    const form = control.closest?.("[data-v74-form]");
    if (!form || !control.dataset.v74Type) return;
    if (form.dataset.v74Native) {
      if (event.type === "input" && control.tagName === "SELECT") return;
      this.changeNative(form, control.name, nativeInput(control));
      if (event.type === "change" && (control.dataset.v74Group || /^(requiredBuildingIds|requiredAnyBuildingIds|operations\.\d+\.(kind|revenueMode))$/.test(control.name))) {
        this.pendingFocus = this.focusDescriptor(control);
        return this.render();
      }
      return;
    }
    const key = form.dataset.v74Form;
    if (!this.drafts.has(key)) this.drafts.set(key, new Map());
    this.drafts.get(key).set(control.name, readControl(control));
    if (form.dataset.v74Submit === "mode") this.syncModeLimit(form);
  }

  restoreDrafts(root) {
    for (const form of root.querySelectorAll("[data-v74-form]")) {
      if (form.dataset.v74Native) continue;
      const draft = this.drafts.get(form.dataset.v74Form);
      for (const control of form.elements) {
        if (!control.dataset.v74Type || !draft?.has(control.name)) continue;
        if (control.type === "checkbox") control.checked = draft.get(control.name);
        else control.value = draft.get(control.name);
      }
      if (form.dataset.v74Submit === "mode") this.syncModeLimit(form);
    }
  }

  syncModeLimit(form) {
    const limit = form.elements.namedItem("runLimit");
    const mode = form.elements.namedItem("mode");
    if (!limit || !mode) return;
    const usesLimit = mode.value === "runLimit";
    limit.disabled = !usesLimit;
    const label = limit.closest?.("label");
    if (label) label.hidden = !usesLimit;
  }

  async onFormSubmit(event) {
    const form = event.target;
    if (!form.matches?.("[data-v74-submit]")) return;
    event.preventDefault();
    if (this.client.busy) return;
    try {
      await this.submitBuildingForm(form, event.submitter ?? form.querySelector('[data-action="v74-submit"]'));
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error;
      this.notice = { tone: "error", message: "Проверьте формат введённых данных.", canRetry: this.client.canRetry };
      await this.render();
    }
  }

  onSubmitButton(event) {
    const button = event.currentTarget;
    if (button.form?.reportValidity() === false) return;
    return this.onFormSubmit({ target: button.form, submitter: button, preventDefault: () => event.preventDefault() });
  }

  async runBuildingCommand(intent, button, { formKey, onCommitted } = {}) {
    if (this.client.busy || this.client.canRetry) return null;
    const { buildingId, ...command } = intent;
    const submitted = formKey ? new Map(this.drafts.get(formKey)) : null;
    const expectedRevision = hasNativeCollection(submitted)
      ? this.draftRevisions.get(formKey) ?? this.snapshot.revision : this.snapshot.revision;
    const result = await this.client.run({
      ...command, expectedRevision,
      ...(command.type === "gm-template-modify" ? {} : { holdingId: this.holdingId }),
      ...(buildingId ? { buildingId } : {})
    }, { button, onConflict: () => {
      if (formKey && this.drafts.has(formKey)) this.draftRevisions.set(formKey, this.snapshot.revision);
      else this.draftRevisions.delete(formKey);
    }, onCommitted: (receipt) => {
      if (submitted) {
        const draft = this.drafts.get(formKey);
        for (const [path, value] of submitted) if (draft?.get(path) === value) {
          draft.delete(path);
          clearNativeEditedRoot(draft, path);
        }
        if (!draft?.size) {
          this.drafts.delete(formKey);
          this.draftRevisions.delete(formKey);
        } else if (Number.isFinite(receipt?.revision)) {
          this.draftRevisions.set(formKey, receipt.revision);
        }
      }
      onCommitted?.(receipt);
    } });
    if (!result) await this.render();
    return result;
  }

  async onRetry(event) {
    if (this.client.busy || !this.client.canRetry) return;
    const result = await this.client.retry({ button: event.currentTarget });
    if (!result) await this.render();
  }

  focusDescriptor(target) {
    const focus = rememberBuildingFocus(this, target);
    if (!focus) return null;
    const form = target.closest?.("[data-v74-form]");
    if (form && target.name) focus.selector = `[data-v74-form="${escape(form.dataset.v74Form)}"] [name="${escape(target.name)}"]`;
    else if (target.dataset?.fblsTabValue) focus.selector = `[data-fbls-tab-value="${escape(target.dataset.fblsTabValue)}"]`;
    else if (target.dataset?.action === "v74-resource" && target.dataset?.path) {
      focus.selector = `[data-action="v74-resource"][data-path="${escape(target.dataset.path)}"]`;
    } else if (target.dataset?.action === "v74-row" && target.dataset?.path && target.dataset?.add) {
      focus.selector = `[data-action="v74-row"][data-path="${escape(target.dataset.path)}"][data-add="${escape(target.dataset.add)}"]`;
    }
    return focus;
  }

  returnAfter(target, restoreView = () => {}) {
    const focus = this.focusDescriptor(target);
    const view = this.viewKey;
    const scroll = this.element?.querySelector("[data-v74-scroll]")?.scrollTop ?? 0;
    return async () => {
      if (!this.rendered) return false;
      restoreView();
      this.scroll.set(view, scroll);
      this.renderedView = null;
      this.pendingFocus = focus ? { ...focus, explicitReturn: true } : null;
      await this.render({ force: true, focus: true });
      return true;
    };
  }

  async _onClose(options) {
    unbindDelegatedActions(this);
    this._unbindWindowFrameSync();
    this.constructor.instances.delete(this);
    await super._onClose(options);
    const caller = this.returnToCaller;
    this.returnToCaller = null;
    // Manager callbacks return void. A closed building window explicitly declines the return.
    if (!caller || await caller() === false) await this.returnToParent?.();
  }
}
