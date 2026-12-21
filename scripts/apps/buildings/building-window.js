import { describeBuildingWindowV74 } from "../domains/building/building-window-model-v74.js";
import { nativePatch } from "../domains/building/native-draft.js";
import { BuildingWindowBaseV74, buildingControlCommand, buildingTemplate, readBuildingForm } from "./window-v74.js";

export class BuildingWindowV74 extends BuildingWindowBaseV74 {
  static DEFAULT_OPTIONS = { ...BuildingWindowBaseV74.DEFAULT_OPTIONS, window: { resizable: true, title: "Здание", icon: "fa-solid fa-house" } };
  static PARTS = { content: { template: buildingTemplate("building-window") } };
  actions = { "v74-passport": "onPassport", "v74-audio": "onAudio", "v74-command": "onControlCommand", "v74-tab": "onTab", "v74-workforce": "onWorkforce", "v74-unique": "onUnique" };

  constructor({ buildingId, ...context }, options) {
    super(context, options);
    this.buildingId = buildingId;
    this.tab = "overview";
  }

  get viewKey() { return this.tab; }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    this.model = describeBuildingWindowV74(this.snapshot, this.buildingId, this.tab, this.drafts.get("native-instance"));
    this.tab = this.model.tab ?? this.tab;
    return { ...context, ...this.model, herdDiscard: this.herdDiscard, herdRelease: this.herdRelease };
  }

  onTab({ currentTarget }) {
    const tab = currentTarget.dataset.fblsTabValue;
    if (!this.model.tabs?.some(({ id }) => id === tab) || tab === this.tab) return;
    this.pendingFocus = this.focusDescriptor(currentTarget);
    this.tab = tab;
    return this.render();
  }

  onFieldInput(event) {
    super.onFieldInput(event);
    if (event.target.matches?.("[data-v74-herd-disposition]")) {
      this.herdDiscard = event.target.value === "discard";
      this.herdRelease = event.target.value === "release";
    }
  }

  async submitBuildingForm(form, button) {
    const formKey = form.dataset.v74Form;
    const kind = form.dataset.v74Submit;
    const operationId = form.dataset.operationId;
    if (kind === "crew" || kind === "overtime") {
      const field = kind === "crew" ? "constructionCrewId" : "overtimeAllowed";
      const args = readBuildingForm(form, new Set([field]));
      if (!Object.hasOwn(args, field)) return;
      return this.runBuildingCommand({ type: "instance-edit", action: "patch", buildingId: this.buildingId, args }, button, { formKey });
    }
    if (["settleLivestock", "transferLivestock", "releaseLivestock"].includes(kind)) {
      const { destination, ...args } = readBuildingForm(form);
      if (kind === "transferLivestock") [args.targetBuildingId, args.targetOperationId] = JSON.parse(destination);
      return this.runBuildingCommand({ type: "production", action: kind, buildingId: this.buildingId,
        args: { operationId, ...args } }, button, { formKey });
    }
    if (kind === "mode") {
      const { mode, runLimit } = readBuildingForm(form);
      return this.runBuildingCommand({ type: "production", action: "setCraftMode", buildingId: this.buildingId,
        args: { operationId, mode, ...(mode === "runLimit" ? { runLimit } : {}) } }, button, { formKey });
    }
    if (form.dataset.v74Native && !this.snapshot.user?.isGM) return;
    const patch = form.dataset.v74Native ? nativePatch(this.drafts.get(formKey), false)
      : readBuildingForm(form, new Set(this.drafts.get(formKey)?.keys()));
    if (!Object.keys(patch).length) return;
    const command = kind === "configure" ? { type: "production", action: "configure", args: { operationId, patch } }
      : { type: this.model.editType, action: "patch", args: patch };
    return this.runBuildingCommand({ ...command, buildingId: this.buildingId }, button, { formKey });
  }

  onControlCommand({ currentTarget }) {
    const command = buildingControlCommand(currentTarget.dataset, { crewId: this.model.crewId, herdDiscard: this.herdDiscard, herdRelease: this.herdRelease });
    return this.runBuildingCommand({ ...command, buildingId: this.buildingId }, currentTarget);
  }

  onWorkforce({ currentTarget }) {
    const functionId = currentTarget.dataset.functionId;
    if (!this.model.card?.targets.some((row) => row.functionId === functionId)) return;
    const tab = this.tab;
    return this.ports.openWorkforcePlanner?.({ holdingId: this.holdingId, sourceId: this.buildingId, functionId,
      returnTo: this.returnAfter(currentTarget, () => { this.tab = tab; }) });
  }

  onPassport({ currentTarget }) {
    return this.ports.openTemplateBrowser?.({ holdingId: this.holdingId, templateId: currentTarget.dataset.id,
      returnTo: this.returnAfter(currentTarget, () => { this.tab = "construction"; }) });
  }

  async onAudio() {
    if (!this.model.canAudio) return;
    const { pickBuildingAudioTrack } = await import("../common/building-audio-track.js");
    const current = () => this.snapshot?.holding?.buildings?.list?.find((row) => row.id === this.buildingId);
    return pickBuildingAudioTrack({
      _getMutableBuilding: () => ({ building: current() }),
      _updateMutableBuilding: async (change) => {
        const instance = current();
        if (!instance || !this.model?.canAudio) throw new Error("Откройте редактор звука заново");
        const building = structuredClone(instance);
        if (!change({ building })) return false;
        const { mode, src, playlistId, soundId, volume, loop } = building.audio ?? {};
        const audio = { mode, src, playlistId, soundId, volume, loop };
        const result = await this.runBuildingCommand({ type: "gm-building-modify", action: "patch", buildingId: this.buildingId, args: { audio } });
        return Boolean(result?.ok);
      }
    });
  }

  onUnique({ currentTarget }) {
    if (!this.model.uniqueKind) return;
    const tab = this.tab;
    return this.ports.openUniqueBuilding?.({ holdingId: this.holdingId, buildingId: this.buildingId, kind: this.model.uniqueKind,
      returnTo: this.returnAfter(currentTarget, () => { this.tab = tab; }) });
  }
}
