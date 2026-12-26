import { COMMAND_ERROR } from "../../data/command-result.js";
import { SkyholdData, requestBuildingOperation, requestWorkforceOperation } from "../../data/store.js";
import { makeId } from "../../data/utils.js";
import { canReadResident, canReadWorkTarget, findReadableHoldingEntry, readableWorkBuilding } from "../../data/access-guard.js";
import { holdingPermissionContext } from "../../data/holding-permissions.js";
import { droppedLocksForAllocationChange } from "../../data/labor-mutations.js";
import { normalLaborQdPerTenday, residentLaborCapacity } from "../../data/labor-budget.js";
import { buildingLaborCapacityQd, buildingReservedQd } from "../../data/labor-model.js";
import { workforceKey } from "../../data/workforce-plan.js";
import { buildResidentAllocationAddCommand, buildResidentAllocationRemovalCommand } from "../../data/workforce-socket.js";
import { buildingAppearance } from "../../core/building-appearance.js";
import { isMedicalBuilding } from "../../core/building-specials.js";
import { fieldValue } from "../../core/helpers.js";
import { bindGlobalInputGuard, bindInputGuards, replaceTabs, unbindGlobalInputGuard } from "../../utils/input-guards.js";
import { getSkyholdDomainOwner, getSkyholdManager, requestSkyholdAppRender } from "../registry.js";
import { confirmBuildingWorkerAdmission } from "../common/building-worker-admission.js";
import { bindDelegatedActions, unbindDelegatedActions } from "../common/delegated-events.js";
import { bindFloatingTooltips, hideFloatingTooltip } from "../common/floating-tooltip.js";
import { WindowFrameMixin } from "../common/window-frame.js";
import { RenderSchedulerMixin } from "../common/render-scheduler.js";
import { ensureSkyholdTemplateGroup } from "../template-preload.js";
import {
  clearBuildingAudioTrack,
  pickBuildingAudioTrack,
  removeBuildingAudioTrackHeader,
  stopBuildingAudioTrack,
  syncBuildingAudioTrackHeader,
  syncBuildingAudioTrackPlayback
} from "../common/building-audio-track.js";
import { renderFoundryFilePicker } from "../../integrations/foundry-runtime.js";
import { buildingWorkAllocationsForBuilding, buildWorkAllocationTargets, workAllocationTargetKey, workAllocationTotals, workFunctionMatches } from "../../data/work-allocations.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const BASE_ACTIONS = {
  "unique-remove-worker": "_onRemoveUniqueBuildingWorker",
  "unique-retry-worker": "_onRetryPendingUniqueWorker",
  "unique-clear-pending-worker": "_onClearPendingUniqueWorker",
  "open-unique-workforce-planner": "_onOpenWorkforcePlanner",
  "pick-unique-building-image": "_onPickBuildingImage",
  "clear-unique-building-image": "_onClearBuildingImage",
  "unique-open-settings": "_onOpenSettings"
};

function uniqueBuildingView(holding, building, basePath, templates, manager, { isGM, canEditBuildings }) {
  const key = value => String(value ?? "").trim().toLowerCase();
  const template = (key(building.templateId) && templates.find(row => key(row.id) === key(building.templateId)))
    || (key(building.name) && templates.find(row => key(row.name) === key(building.name)));
  const { img } = buildingAppearance(building, template);
  const view = { ...readableWorkBuilding(holding, building, { isGM }), basePath, img, hasImage: Boolean(img) };
  if (!isMedicalBuilding(building)) return view;

  const canRead = person => canReadResident(person, { isGM });
  const medicalFunctions = new Set(["medical", ...buildWorkAllocationTargets(holding)
    .filter((row) => row.sourceId === building.id && row.fulfillsFunctions?.includes("medical") && canReadWorkTarget(holding, row, { isGM }))
    .map((row) => row.functionId)]);
  view.plannedWorkerRows = (holding.people?.list ?? []).filter(canRead).flatMap(person => {
    const allocations = buildingWorkAllocationsForBuilding(person, building.id)
      .filter(row => medicalFunctions.has(row.functionId) && canReadWorkTarget(holding, row, { isGM }));
    if (!allocations.length || !person.id) return [];
    const { normalQd, overtimeQd } = workAllocationTotals(allocations);
    if (normalQd + overtimeQd <= 0) return [];
    return [{ id: person.id, name: person.name ?? "Житель", normalQd, overtimeQd,
      qdLine: `${normalQd} QD${overtimeQd ? ` + ${overtimeQd} OT` : ""}` }];
  });
  view.laborCapacityValue = buildingLaborCapacityQd(building) ?? "";
  view.laborPlannedQd = view.plannedWorkerRows.reduce((sum, row) => sum + row.normalQd + row.overtimeQd, 0);
  view.medicalSummary = manager._medicalBuildingSummary(holding, view, null, null, { isGM, plannedDoctors: view.plannedWorkerRows.length });
  view.medicalDoctorOptions = canEditBuildings ? manager._medicalDoctorOptions(holding, building, { isGM }) : [];
  return view;
}

export class SkyholdUniqueBuildingApp extends WindowFrameMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))) {
  static instances = new Set();

  static rerenderOpen({ skipFocused = true } = {}) {
    for (const app of SkyholdUniqueBuildingApp.instances) {
      const root = app.element;
      if (skipFocused && root && document.activeElement instanceof Element && root.contains(document.activeElement)) continue;
      app.requestRender?.();
    }
  }

  constructor({ holdingId, buildingId, returnTo } = {}, options = {}) {
    super(options);
    this.holdingId = String(holdingId ?? "");
    this.buildingId = String(buildingId ?? "");
    this.returnTo = returnTo;
    this._pendingWorkforceCommand = null;
    this._pendingWorkforceBusy = false;
    SkyholdUniqueBuildingApp.instances.add(this);
  }

  async _prepareContext(options) {
    await ensureSkyholdTemplateGroup("uniqueBuilding");
    const context = await super._prepareContext(options);
    const data = SkyholdData.get();
    const { holding, index: holdingIndex } = findReadableHoldingEntry(data, this.holdingId, { fallback: false });
    const { buildingIndex, building } = this._readableBuilding(holding);
    this.revision = data.meta.revision;
    const manager = getSkyholdDomainOwner();
    const permissions = holdingPermissionContext(holding);
    const canEdit = permissions.canEditBuildings;
    const projectedBuilding = building && manager
      ? uniqueBuildingView(holding, building, `holdings.${holdingIndex}.buildings.list.${buildingIndex}`,
        data.catalog?.buildings ?? [], manager, permissions)
      : null;
    return {
      ...context,
      holding,
      holdingIndex,
      building: projectedBuilding,
      buildingIndex,
      hasBuilding: Boolean(projectedBuilding),
      canEdit,
      canOpenWorkforcePlanner: permissions.canEditBuildings,
      isGM: permissions.isGM,
      pendingWorkforceCommand: this._matchingPendingWorkforceCommand(holding, building),
      pendingWorkforceBusy: Boolean(this._pendingWorkforceBusy)
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    this._bindWindowFrameSync(root);
    syncBuildingAudioTrackPlayback(this, context?.building);
    syncBuildingAudioTrackHeader(this, root, {
      building: context?.building,
      canManage: Boolean(game.user?.isGM),
      onPick: () => this._onPickBuildingAudioTrack(),
      onClear: () => this._onClearBuildingAudioTrack()
    });
    bindInputGuards(root, { textareaSanitizer: (value) => replaceTabs(value, "  ") });
    bindGlobalInputGuard(this, root);
    bindFloatingTooltips(this, root);
    bindDelegatedActions(this, root, { ...BASE_ACTIONS, ...this.uniqueBuildingActions });
    root.querySelectorAll("[data-field]").forEach((field) => {
      field.addEventListener("change", (event) => this._onFieldChange(event));
    });
    root.querySelectorAll("[data-building-worker-field]").forEach((field) => {
      field.addEventListener("change", (event) => this._onBuildingWorkerChange(event));
    });
    root.querySelectorAll("[data-building-labor-field]").forEach((field) => {
      field.addEventListener("change", (event) => this._onLaborFieldChange(event));
    });
  }

  get uniqueBuildingActions() {
    return {};
  }

  _canEditBuilding() {
    const data = SkyholdData.get();
    const { holding } = findReadableHoldingEntry(data, this.holdingId, { fallback: false });
    return holdingPermissionContext(holding).canEditBuildings;
  }

  _readableBuilding(holding) {
    const buildingIndex = (holding?.buildings?.list ?? []).findIndex((item) => String(item?.id ?? "") === this.buildingId
      && canReadWorkTarget(holding, { sourceId: item.id, visibility: item.visibility }, game.user));
    return { buildingIndex, building: buildingIndex >= 0 ? holding.buildings.list[buildingIndex] : null };
  }

  _getMutableBuilding(data = SkyholdData.get()) {
    const { holding, index: holdingIndex } = findReadableHoldingEntry(data, this.holdingId, { fallback: false });
    return { data, holding, holdingIndex, ...this._readableBuilding(holding) };
  }

  async _sendBuildingPatch(args) {
    if (!this._canEditBuilding()) return false;
    const { data, building } = this._getMutableBuilding();
    if (!building) return false;
    const { createBuildingCommandClient } = await import("../buildings/command-client.js");
    const { confirmBuildingCommand, prepareBuildingAssets } = await import("../buildings/window-v74.js");
    await prepareBuildingAssets();
    this.buildingClient ??= createBuildingCommandClient({ dispatch: requestBuildingOperation, confirm: confirmBuildingCommand,
      user: () => game.user, refresh: async () => { await this.requestRender(); return SkyholdData.get().meta.revision; },
      notify: ({ tone, message }) => {
        if (tone !== "info") ui.notifications?.[tone === "warning" ? "warn" : "error"]?.(message);
      } });
    const result = await this.buildingClient.run({ type: game.user.isGM ? "gm-building-modify" : "instance-edit",
      action: "patch", holdingId: this.holdingId, buildingId: this.buildingId,
      expectedRevision: this.revision ?? data.meta.revision, args });
    if (result) {
      this.revision = SkyholdData.get().meta.revision;
      this.requestRender();
      requestSkyholdAppRender();
    } else this.requestRender();
    return Boolean(result);
  }

  async _updateMutableBuilding(updater) {
    const { building } = this._getMutableBuilding();
    if (!building || !game.user?.isGM) return false;
    const draft = structuredClone(building);
    if (await updater({ building: draft }) === false) return false;
    return this._sendBuildingPatch({ audio: draft.audio });
  }

  async _onFieldChange(event) {
    event.preventDefault();
    const field = event.currentTarget;
    const path = field?.dataset?.field?.match(/^holdings\.\d+\.buildings\.list\.\d+\.(.+)$/)?.[1];
    if (path === "name") return this._sendBuildingPatch({ name: fieldValue(field) });
    if (game.user?.isGM && path === "medical.maxPatients") {
      return this._sendBuildingPatch({ medical: { maxPatients: fieldValue(field) } });
    }
  }

  async _onLaborFieldChange(event) {
    event.preventDefault();
    if (!game.user?.isGM || event.currentTarget.dataset.buildingLaborField !== "capacityQd") return;
    const raw = event.currentTarget.value.trim();
    return this._sendBuildingPatch({ labor: { capacityQd: raw === "" ? null : Number(raw) } });
  }

  async _onOpenSettings(event) {
    event.preventDefault();
    const { openBuildingWindow } = await import("../lazy-apps.js");
    return openBuildingWindow({ holdingId: this.holdingId, buildingId: this.buildingId, standard: true,
      returnTo: () => this.requestRender() });
  }

  async _onRemoveUniqueBuildingWorker(event) {
    event.preventDefault();
    if (!this._canEditBuilding()) return;
    const personId = String(event.currentTarget?.dataset?.personId ?? "").trim();
    const manager = getSkyholdDomainOwner();
    if (!manager || !personId) return;
    const isGM = game.user?.isGM === true;
    const data = SkyholdData.get();
    const current = this._getMutableBuilding(data);
    const currentPerson = (current.holding?.people?.list ?? []).find((row) => String(row?.id ?? "") === personId);
    if (!current.holding || !current.building || !canReadResident(currentPerson)) return;
    const removedRows = (currentPerson.workAllocations ?? [])
      .filter((row) => String(row?.sourceId ?? "") === String(current.building.id)
        && canReadWorkTarget(current.holding, row, game.user));
    if (!removedRows.length) return;
    const removedSet = new Set(removedRows);
    const nextAllocations = (currentPerson.workAllocations ?? [])
      .filter((row) => !removedSet.has(row));
    const dropped = droppedLocksForAllocationChange(current.holding, personId, nextAllocations, removedRows);
    if (dropped.length) {
      if (!isGM && dropped.some((row) => !canReadWorkTarget(current.holding, row, game.user))) {
        ui.notifications?.warn?.("Назначение недоступно. Обновите окно или обратитесь к ГМу.");
        return;
      }
      if (!await manager._confirmAction?.("Снять закреплённое назначение",
        "Назначение закреплено в общем плане работ. Удалить его и снять закрепление?")) return;
    }
    {
      if (this._pendingWorkforceBusy || this._matchingPendingWorkforceCommand(current.holding, current.building)) {
        ui.notifications?.warn?.("Есть неподтверждённое назначение. Сначала повторите тот же запрос или сбросьте ожидание после сверки.");
        this.requestRender();
        return;
      }
      const command = buildResidentAllocationRemovalCommand({
        operationId: makeId("workforce-remove", 20),
        holdingId: current.holding.id,
        expectedRevision: data.meta.revision,
        personId,
        buildingId: current.building.id,
        functionId: ""
      });
      const ok = await this._executePlayerWorkforceCommand(command, {
        key: `remove::${current.holding.id}::${current.building.id}::${personId}`,
        summary: `Снятие назначения: ${currentPerson.name || "Житель"}`,
        fallbackError: "Не удалось снять назначение."
      });
      this.requestRender();
      if (ok) requestSkyholdAppRender();
      return;
    }
  }

  async _onOpenWorkforcePlanner(event) {
    event.preventDefault();
    const { openWorkforcePlanner } = await import("../lazy-apps.js");
    const { holding, building } = this._getMutableBuilding();
    const target = holding && building && buildWorkAllocationTargets(holding)
      .find((row) => row.sourceId === building.id && canReadWorkTarget(holding, row, game.user)
        && (!isMedicalBuilding(building) || workFunctionMatches(row.functionId, "medical") || row.fulfillsFunctions?.includes("medical")));
    return openWorkforcePlanner({ holdingId: this.holdingId, sourceId: this.buildingId, functionId: target?.functionId,
      returnTo: () => this.requestRender() });
  }

  _matchingPendingWorkforceCommand(holding, building) {
    const pending = this._pendingWorkforceCommand;
    if (!pending) return null;
    if (pending.holdingId !== String(holding?.id ?? "") || pending.buildingId !== String(building?.id ?? "")) return null;
    return pending;
  }

  async _executePlayerWorkforceCommand(command, { key, summary, fallbackError = "Не удалось назначить жителя на работу." } = {}) {
    if (this._pendingWorkforceBusy) return false;
    this._pendingWorkforceCommand = {
      key: String(key ?? ""),
      holdingId: String(command?.holdingId ?? ""),
      buildingId: String(command?.buildingId ?? ""),
      summary: String(summary ?? ""),
      command
    };
    this._pendingWorkforceBusy = true;
    try {
      const result = await requestWorkforceOperation(command);
      if (result && result.ok === false) {
        this._pendingWorkforceCommand = null;
        ui.notifications?.warn?.(result.reason || fallbackError);
        return false;
      }
      this._pendingWorkforceCommand = null;
      return true;
    } catch (error) {
      const keepPending = [COMMAND_ERROR.OUTCOME_UNKNOWN, COMMAND_ERROR.TIMEOUT].includes(error?.code);
      if (!keepPending) this._pendingWorkforceCommand = null;
      ui.notifications?.warn?.(keepPending
        ? (error?.message || "Статус назначения не подтверждён. Повторите тот же запрос после проверки.")
        : (error?.message || fallbackError));
      return false;
    } finally {
      this._pendingWorkforceBusy = false;
    }
  }

  async _onRetryPendingUniqueWorker(event) {
    event.preventDefault();
    if (!this._canEditBuilding()) return;
    const data = SkyholdData.get();
    const current = this._getMutableBuilding(data);
    const pending = this._matchingPendingWorkforceCommand(current.holding, current.building);
    if (!pending) return;
    const ok = await this._executePlayerWorkforceCommand(pending.command, pending);
    this.requestRender();
    if (ok) requestSkyholdAppRender();
  }

  _onClearPendingUniqueWorker(event) {
    event.preventDefault();
    if (this._pendingWorkforceBusy) return;
    this._pendingWorkforceCommand = null;
    this.requestRender();
  }

  async _onBuildingWorkerChange(event) {
    event.preventDefault();
    if (!this._canEditBuilding()) return;
    const field = event.currentTarget;
    const personId = String(field?.value ?? "").trim();
    if (!personId) return;
    const functionId = field.dataset.buildingWorkerField === "medical" ? "medical" : undefined;
    const manager = getSkyholdDomainOwner();
    if (!manager) return;
    const isGM = game.user?.isGM === true;
    const data = SkyholdData.get();
    const current = this._getMutableBuilding(data);
    const person = (current.holding?.people?.list ?? []).find((row) => String(row?.id ?? "") === personId);
    if (!current.holding || !current.building || !canReadResident(person)) return;
    const allTargets = buildWorkAllocationTargets(current.holding)
      .filter((row) => row.sourceId === String(current.building.id) && row.available
        && canReadWorkTarget(current.holding, row, game.user));
    const target = functionId
      ? allTargets.find((row) => row.functionId === functionId
        || workFunctionMatches(row.functionId, functionId)
        || (Array.isArray(row.fulfillsFunctions) && row.fulfillsFunctions.includes(functionId)))
      : allTargets[0];
    if (!target) {
      ui.notifications?.warn?.("В здании нет доступной рабочей функции.");
      this.requestRender();
      return;
    }
    {
      if (this._pendingWorkforceBusy) return;
      const pending = this._matchingPendingWorkforceCommand(current.holding, current.building);
      const key = `${current.holding.id}::${current.building.id}::${personId}::${target.functionId}`;
      if (pending) {
        if (pending.key !== key) {
          ui.notifications?.warn?.("Есть неподтверждённое назначение. Повторите тот же запрос или сбросьте ожидание после сверки.");
          this.requestRender();
          return;
        }
        const ok = await this._executePlayerWorkforceCommand(pending.command, pending);
        this.requestRender();
        if (ok) requestSkyholdAppRender();
        return;
      }
    }
    const targetKey = workAllocationTargetKey(current.building.id, target.functionId);
    const existingLock = (current.holding.workforcePlan?.locks ?? []).find((row) =>
      String(row?.personId ?? "") === personId && workforceKey(row) === targetKey);
    if (existingLock) {
      ui.notifications?.warn?.(!isGM && existingLock.visibility === "gm"
        ? "Назначение недоступно. Обновите окно или обратитесь к ГМу."
        : "Сначала снимите закрепление назначения.");
      this.requestRender();
      return;
    }
    const decision = await confirmBuildingWorkerAdmission({ manager, building: current.building, person });
    if (!decision.allowed) { this.requestRender(); return; }
    {
      const visibleAllocations = (person.workAllocations ?? []).filter((row) => canReadWorkTarget(current.holding, row, game.user));
      const freeNormal = Math.max(0, residentLaborCapacity(person, normalLaborQdPerTenday(current.holding)).normalQd
        - workAllocationTotals(visibleAllocations).normalQd);
      const cap = buildingLaborCapacityQd(current.building);
      const remaining = cap === null
        ? freeNormal
        : Math.max(0, cap - buildingReservedQd(current.holding, current.building.id, { canRead: canReadResident }));
      const normalQd = Math.min(freeNormal, remaining);
      if (normalQd <= 0) {
        ui.notifications?.warn?.("Нет свободных QD или вместимости здания.");
        this.requestRender();
        return;
      }
      const command = buildResidentAllocationAddCommand({
        operationId: makeId("workforce-assign", 20),
        holdingId: current.holding.id,
        expectedRevision: data.meta.revision,
        personId,
        buildingId: current.building.id,
        functionId: target.functionId,
        normalQd,
        overtimeQd: 0
      });
      if (decision.allowAdmissionOverride) return this._onOpenWorkforcePlanner(event);
      const key = `${current.holding.id}::${current.building.id}::${personId}::${target.functionId}`;
      const ok = await this._executePlayerWorkforceCommand(command, {
        key,
        summary: `${person.name || "Житель"} · ${normalQd} QD`
      });
      this.requestRender();
      if (ok) requestSkyholdAppRender();
      return;
    }
  }

  async _onPickBuildingImage(event) {
    event.preventDefault();
    if (!this._canEditBuilding()) return;
    const { building } = this._getMutableBuilding();
    if (!building) return;
    renderFoundryFilePicker({
      type: "image",
      current: String(building.img ?? building.image ?? ""),
      callback: async (picked) => {
        await this._sendBuildingPatch({ img: String(picked ?? "") });
      }
    });
  }

  async _onClearBuildingImage(event) {
    event.preventDefault();
    return this._sendBuildingPatch({ img: "" });
  }

  async _onPickBuildingAudioTrack() {
    return pickBuildingAudioTrack(this, { reason: "unique-building:set-audio-track" });
  }

  async _onClearBuildingAudioTrack() {
    return clearBuildingAudioTrack(this, { reason: "unique-building:clear-audio-track" });
  }

  async _onClose(options) {
    stopBuildingAudioTrack(this);
    removeBuildingAudioTrackHeader(this);
    await super._onClose(options);
    unbindDelegatedActions(this);
    hideFloatingTooltip(this);
    unbindGlobalInputGuard(this);
    this._unbindWindowFrameSync();
    SkyholdUniqueBuildingApp.instances.delete(this);
    await this.returnTo?.();
    const manager = getSkyholdManager();
    if (manager?._pendingExternalRerender) requestSkyholdAppRender({ deferForActiveWindow: false });
  }
}
