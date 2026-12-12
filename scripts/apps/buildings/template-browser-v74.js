import { describeBlueprintPassportV74, describeTemplateBrowserV74, describeTemplateEditorV74 } from "../domains/building/template-model-v74.js";
import { BuildingWindowBaseV74, buildingTemplate, readBuildingForm } from "./window-v74.js";

export class TemplateBrowserV74 extends BuildingWindowBaseV74 {
  static DEFAULT_OPTIONS = { ...BuildingWindowBaseV74.DEFAULT_OPTIONS, window: { resizable: true, title: "Чертежи зданий", icon: "fa-solid fa-drafting-compass" } };
  static PARTS = { content: { template: buildingTemplate("template-browser") } };
  actions = { "v74-back": "onBack", "v74-passport": "onPassport", "v74-plan": "onPlan", "v74-template-unique": "onUnique",
    "v74-edit-template": "onEdit", "v74-create-template": "onCreate", "v74-unlock": "onUnlock", "v74-delete-template": "onDelete" };
  page = "catalog";
  filter = "all";
  query = "";

  get viewKey() { return this.page === "catalog" ? this.page : `${this.page}:${this.templateId ?? ""}`; }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    if (this.page === "catalog") return { ...context, catalogView: true,
      ...describeTemplateBrowserV74(this.snapshot, { filter: this.filter, query: this.query }) };
    if (this.page === "editor") return { ...context, editorView: true,
      editor: describeTemplateEditorV74(this.snapshot, this.templateId) };
    this.passport = describeBlueprintPassportV74(this.snapshot, this.templateId);
    return { ...context, passport: this.passport };
  }

  onPassport({ currentTarget }) {
    this.catalogFocus = this.focusDescriptor(currentTarget);
    this.templateId = currentTarget.dataset.id;
    this.page = "passport";
    return this.render();
  }

  onBack() {
    if (this.page === "editor" && this.templateId) {
      this.page = "passport";
      this.pendingFocus = this.editorFocus;
    } else {
      this.page = "catalog";
      this.pendingFocus = this.catalogFocus;
    }
    return this.render();
  }

  onPlan({ currentTarget }) {
    if (!this.passport?.canPlan) return;
    return this.runBuildingCommand({ type: "construction", action: "plan", args: { templateId: this.templateId } }, currentTarget);
  }

  onUnique({ currentTarget }) {
    const { uniqueBuildingId, uniqueKind } = this.passport;
    if (!uniqueBuildingId) return;
    const templateId = this.templateId;
    return this.ports.openUniqueBuilding?.({ holdingId: this.holdingId, buildingId: uniqueBuildingId, kind: uniqueKind,
      returnTo: this.returnAfter(currentTarget, () => { this.page = "passport"; this.templateId = templateId; }) });
  }

  onEdit({ currentTarget }) {
    if (!this.passport?.isGM) return;
    this.editorFocus = this.focusDescriptor(currentTarget);
    this.page = "editor";
    return this.render();
  }

  onCreate({ currentTarget }) {
    if (!this.snapshot.user?.isGM) return;
    this.catalogFocus = this.focusDescriptor(currentTarget);
    this.templateId = undefined;
    this.page = "editor";
    return this.render();
  }

  onUnlock({ currentTarget }) {
    if (!this.passport?.isGM) return;
    return this.catalogCommand("toggleUnlock", { templateId: this.templateId, unlocked: currentTarget.dataset.unlocked === "true" }, currentTarget);
  }

  onDelete({ currentTarget }) {
    if (!this.passport?.isGM) return;
    return this.catalogCommand("delete", { templateId: this.templateId }, currentTarget, { onCommitted: () => {
      this.page = "catalog";
      this.pendingFocus = this.catalogFocus;
    } });
  }

  catalogCommand(action, args, button, options) {
    return this.runBuildingCommand({ type: "gm-template-modify", action, args }, button, options);
  }

  async submitBuildingForm(form, button) {
    const formKey = form.dataset.v74Form;
    if (form.dataset.v74Submit === "search") {
      this.query = form.elements.namedItem("query").value;
      this.filter = form.elements.namedItem("filter").value;
      this.scroll.delete("catalog");
      this.renderedView = null;
      return this.render();
    }
    if (!this.snapshot.user?.isGM) return;
    if (form.dataset.v74Submit === "visibility") {
      const { visibility } = readBuildingForm(form);
      return this.catalogCommand("toggleUnlock", { templateId: this.templateId, visibility }, button, { formKey });
    }
    const templateId = this.templateId;
    const allowed = templateId ? new Set(this.drafts.get(formKey)?.keys()) : null;
    const { mechanics, ...fields } = readBuildingForm(form, allowed);
    if (mechanics !== undefined && (!mechanics || Array.isArray(mechanics) || typeof mechanics !== "object")) {
      throw new TypeError("Invalid blueprint parameters");
    }
    if (!mechanics && !Object.keys(fields).length) return;
    const template = { ...mechanics, ...fields };
    if (templateId && Object.hasOwn(template, "id")) throw new TypeError("Blueprint identity is fixed");
    return this.catalogCommand(templateId ? "patch" : "create", templateId ? { templateId, patch: template } : { template }, button,
      { formKey, onCommitted: (receipt) => { this.templateId = receipt.templateId; this.page = "passport"; this.pendingFocus = this.editorFocus; } });
  }
}
