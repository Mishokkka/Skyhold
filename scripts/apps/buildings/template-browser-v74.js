import { describeBlueprintPassportV74, describeTemplateBrowserV74, describeTemplateEditorV74 } from "../domains/building/template-model-v74.js";
import { BuildingWindowBaseV74, buildingTemplate, readBuildingForm } from "./window-v74.js";
import { nativePatch } from "../domains/building/native-draft.js";

export class TemplateBrowserV74 extends BuildingWindowBaseV74 {
  static DEFAULT_OPTIONS = { ...BuildingWindowBaseV74.DEFAULT_OPTIONS, window: { resizable: true, title: "Чертежи зданий", icon: "fa-solid fa-drafting-compass" } };
  static PARTS = { content: { template: buildingTemplate("template-browser") } };
  actions = { "v74-project": "onProject", "v74-back": "onBack", "v74-passport": "onPassport", "v74-plan": "onPlan", "v74-template-unique": "onUnique",
    "v74-tab": "onTab", "v74-edit-template": "onEdit", "v74-create-template": "onCreate", "v74-unlock": "onUnlock", "v74-delete-template": "onDelete" };
  page = "catalog";
  filter = "all";
  query = "";

  get viewKey() { return this.page === "catalog" ? this.page : `${this.page}:${this.templateId ?? ""}${this.page === "editor" ? `:${this.tab}` : ""}`; }

  onTab({ currentTarget }) {
    this.pendingFocus = this.focusDescriptor(currentTarget);
    this.tab = currentTarget.dataset.fblsTabValue;
    return this.render();
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    if (this.page === "catalog") return { ...context, catalogView: true,
      ...describeTemplateBrowserV74(this.snapshot, { filter: this.filter, query: this.query }) };
    if (this.page === "editor") return { ...context, editorView: true,
      editor: describeTemplateEditorV74(this.snapshot, this.templateId, this.tab, this.drafts.get(`template:${this.templateId ?? "new"}`)) };
    this.passport = describeBlueprintPassportV74(this.snapshot, this.templateId);
    if (!this.passport.unavailable && this.project?.templateId === this.templateId
      && this.snapshot.holding.buildings.list.some((row) => row.id === this.project.id && (this.snapshot.user.isGM || row.visibility !== "gm"))) {
      this.passport.projectId = this.project.id;
    }
    return { ...context, passport: this.passport };
  }

  showPassport(templateId) {
    this.templateId = templateId;
    this.page = "passport";
  }

  onPassport({ currentTarget }) {
    if (this.page === "catalog") this.catalogFocus = this.focusDescriptor(currentTarget);
    this.showPassport(currentTarget.dataset.id);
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

  async onPlan({ currentTarget }) {
    if (!this.passport?.canPlan) return;
    const templateId = this.templateId;
    let refreshPromise = null;
    const result = await this.runBuildingCommand({ type: "construction", action: "plan", args: { templateId } }, currentTarget, {
      onCommitted: ({ buildingId }) => {
        this.project = { id: buildingId, templateId };
        refreshPromise = Promise.resolve(this.ports.refreshBuildings?.()).catch(() => {});
      }
    });
    const buildingId = result?.buildingId ?? this.project?.id;
    if (result?.ok) {
      await refreshPromise;
      if (buildingId) {
        const returnTarget = this.element?.querySelector('[data-action="v74-plan"], [data-action="v74-back"]') ?? currentTarget;
        await this.ports.openBuilding?.({
          holdingId: this.holdingId,
          buildingId,
          standard: true,
          returnTo: this.returnAfter(returnTarget, () => { this.project = null; })
        });
      }
    }
    return result;
  }

  onProject({ currentTarget }) {
    if (!this.passport?.projectId) return;
    const returnTarget = this.element?.querySelector('[data-action="v74-plan"], [data-action="v74-back"]') ?? currentTarget;
    return this.ports.openBuilding?.({ holdingId: this.holdingId, buildingId: this.passport.projectId, standard: true,
      returnTo: this.returnAfter(returnTarget, () => { this.project = null; }) });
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
    this.tab = "overview";
    this.page = "editor";
    return this.render();
  }

  onCreate({ currentTarget }) {
    if (!this.snapshot.user?.isGM) return;
    this.catalogFocus = this.focusDescriptor(currentTarget);
    this.templateId = undefined;
    this.tab = "overview";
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
    const template = nativePatch(this.drafts.get(formKey), true, !templateId);
    if (!Object.keys(template).length) return;
    if (templateId && Object.hasOwn(template, "id")) throw new TypeError("Blueprint identity is fixed");
    return this.catalogCommand(templateId ? "patch" : "create", templateId ? { templateId, patch: template } : { template }, button,
      { formKey, onCommitted: (receipt) => { this.templateId = receipt.templateId; this.page = "passport"; this.pendingFocus = this.editorFocus; } });
  }
}
