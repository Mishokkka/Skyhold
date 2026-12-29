import { FloatingTooltipsMixin } from "../common/floating-tooltip.js";
import { PendingFieldSavesMixin } from "../common/pending-field-saves.js";
import { dispatchDelegatedAction } from "../common/delegated-events.js";
import { MODULE_ID } from "../../data/constants.js";
import { SkyholdData } from "../../data/store.js";
import { assertResourceCatalogUnused } from "../../data/catalog-dependencies.js";
import { assertAvailableEntityId } from "../../data/entity-identity.js";
import { makeId } from "../../data/utils.js";
import { BUILTIN_RESOURCE_DEFS } from "../../data/resources/builtin-resources.js";
import { prepareResourceCatalogEditor } from "../../data/resources/resource-editor.js";
import { HEAT_TIER_GROUP_IDS, materialGroup } from "../../core/material-groups.js";
import { normalizeResourceCatalogRow } from "../../core/resources.js";
import { fieldValue } from "../../core/helpers.js";
import { requestSkyholdAppRender } from "../registry.js";
import { RenderSchedulerMixin } from "../common/render-scheduler.js";
import { bindImageFallbacks } from "../common/image-fallback.js";
import { bindGlobalInputGuard, bindInputGuards, sanitizeTextBlock, unbindGlobalInputGuard } from "../../utils/input-guards.js";
import { renderFoundryFilePicker } from "../../integrations/foundry-runtime.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

export class SkyholdResourceCatalogEditor extends FloatingTooltipsMixin(PendingFieldSavesMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2)))) {
  constructor({ picker = null, ...options } = {}) {
    super(options);
    this.search = "";
    this.picker = picker && typeof picker === "object" ? picker : null;
  }

  static open(options = {}) {
    const app = new this(options);
    app.render({ force: true, focus: true });
    return app;
  }

  static pick({ selectedId = "", onSelect = null, onClose = null } = {}) {
    return this.open({ picker: { selectedId: String(selectedId ?? ""), onSelect, onClose } });
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const data = SkyholdData.view();
    const catalog = prepareResourceCatalogEditor(data?.catalog?.resources, { canEdit: Boolean(game.user?.isGM) });
    if (this.picker && !catalog.rows.some((row) => String(row.id) === "custom")) {
      catalog.rows.push({ id: "custom", label: "Другой материал…", category: "Особое", unit: "ед.", icon: "fa-solid fa-pen", img: "", searchText: "custom другой материал особое", isBuiltin: true, isOverride: false });
    }
    catalog.rows = catalog.rows.map((row) => ({
      ...row,
      selected: Boolean(this.picker) && String(row.id) === String(this.picker?.selectedId ?? "")
    }));
    return {
      ...context,
      canEdit: Boolean(game.user?.isGM),
      pickerMode: Boolean(this.picker),
      search: this.search,
      catalog
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    this._bindEvents(root);
    bindInputGuards(root, { textareaSanitizer: sanitizeTextBlock });
    bindGlobalInputGuard(this, root);
    this._applySearch(root, this.search);
    bindImageFallbacks(root);
  }

  /**
   * Replace catalog listeners for this render and delegate async actions through
   * the shared error handler. Search updates local view state; handlers own edits.
   * @param {HTMLElement} root Rendered catalog root that owns these listeners.
   */
  _bindEvents(root) {
    this._resourceAbortController?.abort?.();
    const controller = new AbortController();
    this._resourceAbortController = controller;
    const options = { signal: controller.signal };
    root.addEventListener("click", (event) => {
      const element = event.target?.closest?.("[data-action]");
      if (!element || !root.contains(element)) return;
      const action = String(element.dataset.action ?? "");
      if (action === "resource-edit") return dispatchDelegatedAction(this, event, element, (e) => this._onEdit(e, element));
      if (action === "resource-add") return dispatchDelegatedAction(this, event, element, "_onAdd");
      if (action === "resource-select") return dispatchDelegatedAction(this, event, element, (e) => this._onSelect(e, element));
    }, options);
    root.addEventListener("input", (event) => {
      const field = event.target?.closest?.("[data-resource-search]");
      if (!field || !root.contains(field)) return;
      this.search = String(field.value ?? "");
      this._applySearch(root, this.search);
    }, options);
    const onEscape = (event) => {
      if (!this.picker || event.key !== "Escape") return;
      const active = globalThis.document?.activeElement;
      const inside = (event.target && root.contains?.(event.target)) || (active && root.contains?.(active));
      if (!inside) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      this.close();
    };
    globalThis.window?.addEventListener?.("keydown", onEscape, { capture: true, signal: controller.signal });
    root.addEventListener("keydown", (event) => {
      if (!this.picker || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
    }, options);
  }

  async _onSelect(event, element) {
    event.preventDefault();
    if (!this.picker || this._selectingResource) return;
    const id = String(element.dataset.resourceId ?? "");
    const resource = id === "custom"
      ? { id: "custom", label: "Другой материал…", category: "Особое", unit: "ед.", icon: "fa-solid fa-pen", img: "" }
      : prepareResourceCatalogEditor(SkyholdData.view()?.catalog?.resources, { canEdit: false }).rows
        .find((row) => String(row.id) === id);
    if (!resource) return;
    this._selectingResource = true;
    const buttons = [...(this.element?.querySelectorAll?.("[data-action='resource-select']") ?? [])];
    for (const button of buttons) button.disabled = true;
    try {
      const callback = this.picker.onSelect;
      if (typeof callback === "function") await callback(resource);
      this._pickerSelected = true;
      await this.close();
    } finally {
      this._selectingResource = false;
      for (const button of buttons) button.disabled = false;
    }
  }

  _applySearch(root, value = "") {
    const search = String(value ?? "").trim().toLocaleLowerCase("ru");
    const rows = Array.from(root?.querySelectorAll?.("[data-resource-search-text]") ?? []);
    let visible = 0;
    for (const row of rows) {
      const show = !search || String(row.dataset.resourceSearchText ?? "").includes(search);
      row.hidden = !show;
      if (show) visible += 1;
    }
    const count = root?.querySelector?.("[data-resource-visible-count]");
    if (count) count.textContent = String(visible);
  }

  async _ensureEditableResource(id) {
    if (!game.user?.isGM) return;
    const builtin = BUILTIN_RESOURCE_DEFS.find((row) => row.id === id);
    if (!builtin) return true;
    return SkyholdData.transaction((data) => {
      if (!data.catalog || typeof data.catalog !== "object") data.catalog = {};
      if (!Array.isArray(data.catalog.resources)) data.catalog.resources = [];
      if (data.catalog.resources.some((row) => String(row?.id ?? "") === id)) return SkyholdData.skipTransaction(true);
      data.catalog.resources.push(normalizeResourceCatalogRow({ ...builtin, aliases: [...(builtin.aliases ?? [])] }));
      return true;
    }, { reason: "resource-editor:customize", scope: "catalog" });
  }

  async _onEdit(event, element) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const id = String(element.dataset.resourceId ?? "");
    if (!id || !await this._ensureEditableResource(id)) return;
    await new SkyholdResourceRowEditor({ resourceId: id, owner: this }).render({ force: true, focus: true });
  }

  async _onAdd(event) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const id = makeId("resource", 12);
    const added = await SkyholdData.transaction((data) => {
      if (!data.catalog || typeof data.catalog !== "object") data.catalog = {};
      if (!Array.isArray(data.catalog.resources)) data.catalog.resources = [];
      data.catalog.resources.push(normalizeResourceCatalogRow({ id, label: "Новый ресурс", img: "" }));
      return true;
    }, { reason: "resource-editor:add", scope: "catalog" });
    if (!added) return;
    await new SkyholdResourceRowEditor({ resourceId: id, owner: this }).render({ force: true, focus: true });
  }

  async _onClose(options) {
    const cancelled = Boolean(this.picker && !this._pickerSelected);
    const onClose = this.picker?.onClose;
    this._pickerSelected = false;
    await super._onClose(options);
    this._resourceAbortController?.abort?.();
    unbindGlobalInputGuard(this);
    if (cancelled && typeof onClose === "function") onClose();
  }
}

export class SkyholdResourceRowEditor extends FloatingTooltipsMixin(PendingFieldSavesMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2)))) {
  constructor({ resourceId = "", owner = null } = {}, options = {}) {
    super(options);
    this.resourceId = String(resourceId ?? "");
    this.owner = owner;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const catalog = prepareResourceCatalogEditor(SkyholdData.view()?.catalog?.resources, { canEdit: Boolean(game.user?.isGM) });
    return { ...context, canEdit: Boolean(game.user?.isGM), resource: catalog.rows.find((row) => String(row.id) === this.resourceId) ?? null };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    bindInputGuards(root, { textareaSanitizer: sanitizeTextBlock });
    bindGlobalInputGuard(this, root);
    bindImageFallbacks(root);
    this._bindEvents(root);
  }

  _bindEvents(root) {
    this._resourceRowAbortController?.abort?.();
    const controller = new AbortController();
    this._resourceRowAbortController = controller;
    const options = { signal: controller.signal };
    root.addEventListener("change", (event) => {
      const field = event.target?.closest?.("[data-resource-field]");
      if (field && root.contains(field)) dispatchDelegatedAction(this, event, field, (e) => this._onFieldChange(e, field));
    }, options);
    root.addEventListener("click", (event) => {
      const element = event.target?.closest?.("[data-action]");
      if (!element || !root.contains(element)) return;
      const action = String(element.dataset.action ?? "");
      if (action === "resource-pick-image") dispatchDelegatedAction(this, event, element, "_onPickImage");
      else if (action === "resource-restore") dispatchDelegatedAction(this, event, element, "_onRestore");
      else if (action === "resource-delete") dispatchDelegatedAction(this, event, element, "_onDelete");
    }, options);
  }

  async _onFieldChange(event, field) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const key = String(field.dataset.resourceField ?? "");
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || (key === "id" && BUILTIN_RESOURCE_DEFS.some((row) => row.id === this.resourceId))) return;
    let value = fieldValue(field);
    if (field instanceof HTMLTextAreaElement) value = sanitizeTextBlock(value);
    const oldId = this.resourceId;
    let heatTierConflict = false;
    let syncedMaterialGroups = null;
    const updated = await SkyholdData.transaction((data) => {
      const rows = Array.isArray(data?.catalog?.resources) ? data.catalog.resources : [];
      const index = rows.findIndex((row) => String(row?.id ?? "") === oldId);
      if (index < 0) return SkyholdData.skipTransaction(false);
      if (key === "id") {
        value = normalizeResourceCatalogRow({ ...rows[index], id: value }).id;
        value = assertAvailableEntityId([...rows, ...BUILTIN_RESOURCE_DEFS], value, { current: rows[index] });
        if (value !== oldId) assertResourceCatalogUnused(data, oldId);
      }
      if (key === "materialGroups") {
        const parsed = String(value ?? "").split(/[,;\n]/).map((item) => materialGroup(item.trim())?.id ?? item.trim()).filter(Boolean);
        const tiers = new Set(parsed.filter((item) => HEAT_TIER_GROUP_IDS.includes(item)));
        const currentTag = normalizeResourceCatalogRow(rows[index]).categoryTag;
        if (HEAT_TIER_GROUP_IDS.includes(currentTag)) tiers.add(currentTag);
        heatTierConflict = tiers.size > 1;
        syncedMaterialGroups = normalizeResourceCatalogRow({ ...rows[index], materialGroups: value }).materialGroups;
        rows[index].materialGroups = syncedMaterialGroups;
        return true;
      }
      if (key === "categoryTag") {
        const priorGroups = normalizeResourceCatalogRow(rows[index]).materialGroups;
        rows[index][key] = value;
        const normalizedRow = normalizeResourceCatalogRow(rows[index]);
        if (HEAT_TIER_GROUP_IDS.includes(normalizedRow.categoryTag)) {
          heatTierConflict = priorGroups.some((item) => HEAT_TIER_GROUP_IDS.includes(item) && item !== normalizedRow.categoryTag);
        }
        syncedMaterialGroups = normalizedRow.materialGroups;
        rows[index].materialGroups = syncedMaterialGroups;
        return true;
      }
      rows[index][key] = value;
      return true;
    }, { reason: `resource-row-editor:field:${key}`, scope: "catalog" }).catch((error) => {
      if (error.code !== "conflict") throw error;
      if (key === "id") field.value = oldId;
      ui.notifications?.warn?.(error.message);
      return false;
    });
    if (!updated) return;
    const groupsField = this.element?.querySelector?.("[data-resource-field='materialGroups']");
    if (groupsField && syncedMaterialGroups) groupsField.value = syncedMaterialGroups.join(", ");
    if (heatTierConflict) {
      ui.notifications?.warn?.("Ресурс может иметь только один уровень топлива (heat.wood, heat.coal или heat.liquid); лишние уровни пропущены.");
    }
    if (key === "id") this.resourceId = String(value ?? "");
    requestSkyholdAppRender();
  }

  _onPickImage(event) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const field = this.element?.querySelector?.("[data-resource-field='img']");
    if (!field) return;
    const resourceId = this.resourceId;
    renderFoundryFilePicker({
      type: "image",
      current: String(field.value ?? ""),
      callback: (picked) => {
        if (!this.rendered || !field.isConnected || this.resourceId !== resourceId || !this.element?.contains?.(field)) return;
        field.value = String(picked ?? "");
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
  }

  async _onRestore(event) {
    event.preventDefault();
    if (!game.user?.isGM || !BUILTIN_RESOURCE_DEFS.some((row) => row.id === this.resourceId)) return;
    if (!await this._confirm("Восстановить встроенные значения этого ресурса?")) return;
    await this._removeOverride("resource-row-editor:restore");
    await this.close();
  }

  async _onDelete(event) {
    event.preventDefault();
    if (!game.user?.isGM || BUILTIN_RESOURCE_DEFS.some((row) => row.id === this.resourceId)) return;
    if (!await this._confirm("Удалить пользовательский ресурс из каталога?")) return;
    try { await this._removeOverride("resource-row-editor:delete"); }
    catch (error) {
      if (error.code !== "conflict") throw error;
      ui.notifications.warn(error.message);
      return;
    }
    await this.close();
  }

  async _removeOverride(reason) {
    await SkyholdData.transaction((data) => {
      if (!BUILTIN_RESOURCE_DEFS.some((row) => row.id === this.resourceId)) assertResourceCatalogUnused(data, this.resourceId);
      const rows = Array.isArray(data?.catalog?.resources) ? data.catalog.resources : [];
      data.catalog.resources = rows.filter((row) => String(row?.id ?? "") !== this.resourceId);
      return true;
    }, { reason, scope: "catalog" });
    requestSkyholdAppRender();
  }

  async _confirm(content) {
    const DialogV2 = foundry?.applications?.api?.DialogV2;
    if (DialogV2?.confirm) return DialogV2.confirm({ classes: ["fbl-skyhold"], window: { title: "Ресурс" }, content: `<p>${content}</p>`, modal: true });
    return window.confirm(content);
  }

  async _onClose(options) {
    await super._onClose(options);
    this._resourceRowAbortController?.abort?.();
    unbindGlobalInputGuard(this);
    if (this.owner?.rendered) this.owner.requestRender?.({ focus: false });
  }
}

SkyholdResourceCatalogEditor.DEFAULT_OPTIONS = {
  id: "fbl-skyhold-resource-catalog-editor",
  classes: ["fbl-skyhold", "fbl-skyhold-resource-editor"],
  tag: "section",
  window: { title: "Каталог ресурсов", icon: "fa-solid fa-boxes-stacked", resizable: true },
  position: { width: 1180, height: 780 }
};

SkyholdResourceCatalogEditor.PARTS = {
  body: { template: `modules/${MODULE_ID}/templates/resource-catalog-editor.hbs` }
};

SkyholdResourceRowEditor.DEFAULT_OPTIONS = {
  classes: ["fbl-skyhold", "fbl-skyhold-resource-row-editor"],
  tag: "section",
  window: { title: "Редактор ресурса", icon: "fa-solid fa-box", resizable: true },
  position: { width: 660, height: 620 }
};

SkyholdResourceRowEditor.PARTS = {
  body: { template: `modules/${MODULE_ID}/templates/resource-row-editor.hbs` }
};
