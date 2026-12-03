// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { MODULE_ID } from "../../../data/constants.js";
import { buildWorkAllocationTargets } from "../../../data/work-allocations.js";
import { applyBuildingDemolition, buildingLaborWithdrawalLines, canReadBuildingLaborWithdrawal, planBuildingDemolition } from "../../../data/building-demolition.js";
import { applyBuildingLaborWithdrawal, hasBuildingLaborWithdrawal, LABOR_WITHDRAWAL_UNAVAILABLE, planBuildingLaborWithdrawal } from "../../../data/labor-mutations.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { requestConstructionOperation, requestWorkforceOperation, SkyholdData } from "../../../data/store.js";
import { buildBuildingLaborWithdrawalCommand } from "../../../data/workforce-socket.js";
import { makeId } from "../../../data/utils.js";
import { traitBadges } from "../../../generators/trait-definitions.js";
import { loadBuildingEditorClass } from "../../lazy-apps.js";
import { openUniqueBuilding } from "../../unique-buildings/registry.js";
import { createSafeIcon, escapeHtml, rollD6Pool } from "../../../core/helpers.js";
import { buildingOperationalState } from "../../../core/building-state.js";
import { planConstructionCancellation } from "../../../engines/economy/construction-stages.js";
import {
  applyConstructionProjectCancellation,
  isCancellableConstructionProject
} from "../../../workflows/economy/construction-cancellation.js";
import { assignResidentsToFreeHousing } from "../../../engines/housing/assignment.js";
import { rememberApplicationFocusReturn } from "../../common/window-focus-keeper.js";
import { createHoldingChatMessage, foundryChatSpeaker } from "../../../integrations/foundry-runtime.js";

const BUILDING_CONTEXT_MENU_WIDTH = 280;
const BUILDING_CONTEXT_MENU_HEIGHT = 260;
const BUILDING_ORDER_DRAG_TYPE = `application/x-${MODULE_ID}-building-order`;
const BUILDING_DRAG_CLICK_SUPPRESS_MS = 40;

function clampAudioVolume(value, fallback = 0.45) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

function audioConfigFromTemplate(templateCopy = {}) {
  const source = templateCopy?.audio && typeof templateCopy.audio === "object" ? templateCopy.audio : {};
  const legacyTrack = String(source.track ?? source.src ?? templateCopy.soundTrack ?? templateCopy.audioTrack ?? "").trim();
  let mode = String(source.mode ?? source.type ?? "").trim();
  if (!["file", "playlist-sound", "playlist"].includes(mode)) {
    if (source.playlistId && source.soundId) mode = "playlist-sound";
    else if (source.playlistId) mode = "playlist";
    else mode = "file";
  }
  const src = String(source.src ?? (mode === "file" ? legacyTrack : "")).trim();
  return {
    mode,
    track: String(source.track ?? src),
    src,
    playlistId: mode === "file" ? "" : String(source.playlistId ?? "").trim(),
    soundId: mode === "playlist-sound" ? String(source.soundId ?? "").trim() : "",
    volume: clampAudioVolume(source.volume, 0.45),
    loop: source.loop !== false
  };
}

function createBuildingContextMenuButton(item = {}) {
  const button = document.createElement("button");
  button.type = "button";
  if (item.danger) button.classList.add("danger");
  button.dataset.action = String(item.action ?? "");
  const text = document.createElement("span");
  text.textContent = String(item.label ?? "");
  button.append(createSafeIcon(item.icon), text);
  return button;
}


function hasTraitValue(person = {}, name = "") {
  const target = String(name ?? "").trim().toLowerCase();
  if (!target) return false;
  return traitBadges(person?.traitsText ?? person?.traits).some((trait) => String(trait.name ?? "").trim().toLowerCase() === target);
}

function builderRerollMonthKey(holding = {}) {
  const key = String(holding?.gm?.calendaria?.lastDateKey ?? "").trim();
  const match = key.match(/^(-?\d+)\D+(\d+)/);
  if (match) return `${match[1]}-${match[2]}`;
  const date = new Date();
  return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}`;
}

function rawCrewForPrepared(holding = {}, crew = {}) {
  const id = String(crew?.id ?? "");
  if (!Array.isArray(holding.constructionCrews)) holding.constructionCrews = [];
  return holding.constructionCrews.find((item) => String(item.id ?? "") === id) ?? null;
}

function applyBuilderRerollIfAvailable(holding = {}, crew = {}, dicePool = 1, firstRolls = []) {
  const leader = crew?.leader ?? null;
  if (!leader || !hasTraitValue(leader, "Builder")) return { rolls: firstRolls, used: false, note: "" };
  const rawCrew = rawCrewForPrepared(holding, crew);
  if (!rawCrew) return { rolls: firstRolls, used: false, note: "" };
  const monthKey = builderRerollMonthKey(holding);
  if (String(rawCrew.builderRerollMonth ?? "") === monthKey) return { rolls: firstRolls, used: false, note: `Builder уже использован в этом месяце (${monthKey}).` };
  const secondRolls = rollD6Pool(Math.max(1, dicePool));
  const firstSuccesses = firstRolls.filter((value) => value >= 6).length;
  const secondSuccesses = secondRolls.filter((value) => value >= 6).length;
  rawCrew.builderRerollMonth = monthKey;
  rawCrew.builderRerollLastLeaderId = String(leader.id ?? "");
  rawCrew.builderRerollLastAt = new Date().toISOString();
  if (secondSuccesses > firstSuccesses) return { rolls: secondRolls, used: true, note: `Builder: ${leader.name || "лидер"} перебросил кубы строительства за ${monthKey}. Было ${firstSuccesses}, стало ${secondSuccesses}.` };
  return { rolls: firstRolls, used: true, note: `Builder: ${leader.name || "лидер"} перебросил кубы строительства за ${monthKey}, но оставлен первый результат (${firstSuccesses} против ${secondSuccesses}).` };
}

function diceTextHtml(rolls = []) {
  return rolls.map((roll) => roll === 6 ? `<strong>${roll}</strong>` : String(roll)).join(", ");
}

export const BuildingEventActions = {
  click: {
    "open-building-editor": "_onOpenBuildingEditor",
    "auto-assign-housing": "_onAutoAssignHousing",
    "roll-construction": "_onRollConstruction",
    "roll-construction-crew": "_onRollConstructionCrew",
    "collect-building-production": "_onCollectBuildingProduction"
  },
  publicClick: [
    "open-building-editor",
    "auto-assign-housing"
  ]
};

export const BuildingEventDomain = {

_workerPlannerDependencies() {
  return {
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    buildingOperationalState,
    workerEfficiencyForPerson: (holding, building, person) => this._workerEfficiencyForPerson?.(holding, building, person) ?? { value: 1 },
    isSoldierResident: (person) => Boolean(this._isSoldierResident?.(person)),
    isMilitaryResidentLike: (person) => Boolean(this._isMilitaryResidentLike?.(person))
  };
},

_autoAssignResidentsToHousing(holding) {
  return assignResidentsToFreeHousing(holding, {
    isResidentialBuilding: (building) => this._isResidentialBuilding(building)
  });
},

async _onAutoAssignHousing(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;
  try {
    const result = await this._updateActiveHolding((holding) => {
      return this._autoAssignResidentsToHousing(holding);
    }, { reason: "building:auto-assign-housing" });
    if (!result) return;
    this.activeTab = "buildings";
    this.requestRender();
    ui.notifications.info(result.message);
  } catch (error) {
    console.error("FBL Skyhold | Failed to auto-assign housing", error);
    ui.notifications.error("Не удалось автораспределить жителей по домам. Подробности в консоли.");
  }
},

async _onCollectBuildingProduction(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;
  const buildingId = String(event.currentTarget?.dataset?.buildingId ?? "");
  const lineIndex = Number(event.currentTarget?.dataset?.lineIndex);
  if (!buildingId || !Number.isFinite(lineIndex)) return;
  const result = await this._updateActiveHolding((holding) => {
    const building = (holding?.buildings?.list ?? []).find((item) => String(item.id ?? "") === buildingId);
    const line = building?.productionLines?.[lineIndex];
    if (!holding || !building || !line) return SkyholdData.skipTransaction(null);
    const collected = this._collectProductionLine(holding, building, line);
    if (!collected?.ok) return SkyholdData.skipTransaction(collected);
    const entries = Array.isArray(collected.placements) && collected.placements.length
      ? collected.placements.map((item) => ({ kind: "collect", resourceId: collected.resourceId, name: collected.resourceName, qty: item.qty, roomId: item.roomId, source: collected.source, note: item.overflowFrom ? `Ручной сбор, переполнение: ${this._storageRoomLabel(holding, item.overflowFrom)}` : "Ручной сбор" }))
      : [{ kind: "collect", resourceId: collected.resourceId, name: collected.resourceName, qty: collected.qty, roomId: collected.roomId, source: collected.source, note: "Ручной сбор" }];
    this._appendStorageLog(holding, entries);
    return collected;
  }, { reason: "building:collect-production" });
  if (!result) return;
  this.requestRender();
  if (result?.ok) ui.notifications.info(result.message || "Ресурс собран.");
  else ui.notifications.warn(result?.message || "Нечего собирать.");
},


_buildingProtectedAssignmentIds(holding) {
  const ids = new Set();
  const defense = holding?.gm?.defense ?? {};
  if (defense.commanderId) ids.add(String(defense.commanderId));
  for (const squad of defense.squads ?? []) {
    if (squad?.sergeantId) ids.add(String(squad.sergeantId));
    for (const id of (squad?.memberIds ?? []).slice(0, 4)) if (id) ids.add(String(id));
  }
  return ids;
},

_closeBuildingContextMenu() {
  try { this._buildingContextCleanup?.(); } catch (_error) {}
  this._buildingContextCleanup = null;
  const menu = document.querySelector(".fbls-building-context-menu");
  if (menu) menu.remove();
},

async _executeBuildingContextAction(buildingId = "", action = "", holdingId = this.activeHoldingId) {
  const data = SkyholdData.get();
  const holding = data.holdings.find((item) => item.id === holdingId);
  const building = (holding?.buildings?.list ?? []).find((item) => String(item.id ?? "") === String(buildingId));
  if (!holding || !building) return;
  const name = String(building?.name ?? "Здание");
  if (action === "plan-work") {
    const { openWorkforcePlanner } = await import("../../lazy-apps.js");
    const targetKey = buildWorkAllocationTargets(holding).find((row) => row.buildingId === building.id)?.key;
    return openWorkforcePlanner({ holdingId: holding.id, targetKey });
  }
  if (action === "mothball" || action === "unmothball") {
    return this._onSetFinanceBuildingMothball?.({
      holdingId: String(holding.id ?? ""),
      buildingId: String(building.id ?? ""),
      mothballed: action === "mothball"
    });
  }
  if (action === "cancel-project") {
    if (!game.user?.isGM) {
      ui.notifications.warn("Отменять незавершённый строительный проект может только ГМ.");
      return;
    }
    const requestedOperationId = makeId("construction-cancel", 20);
    const preview = planConstructionCancellation({ holding, building, operationId: requestedOperationId });
    if (!preview.ok) {
      ui.notifications.warn(preview.message || "Этот проект нельзя отменить.");
      return;
    }
    const operationId = preview.replay ? String(preview.operationId ?? requestedOperationId) : requestedOperationId;
    const refundText = preview.refund.length
      ? preview.refund.map((row) => `${row.name}: ${row.qty}`).join("; ")
      : "без возврата материалов";
    const confirmed = await this._confirmAction?.(
      "Отменить проект",
      `Отменить незавершённый проект «${name}»? Проект будет удалён, бригада освобождена. Возврат: ${refundText}.`
    );
    if (!confirmed) return;
    const cancelled = await SkyholdData.updateHolding(holding.id, (freshHolding) => {
      const result = applyConstructionProjectCancellation({
        holding: freshHolding,
        buildingId,
        operationId,
        createdAt: new Date().toISOString(),
        plan: preview,
        dependencies: {
          addStorageWithOverflow: (draft, row, qty) => this._storageAddWithOverflow(draft, row, qty),
          appendStorageLog: (draft, entries) => this._appendStorageLog(draft, entries),
          setPersonFree: (draft, personId) => this._setPersonFree(draft, personId)
        }
      });
      return result.ok && !result.replay ? result : SkyholdData.skipTransaction(result);
    }, { reason: `building:cancel-construction:${operationId}` });
    if (!cancelled?.ok) {
      ui.notifications.warn(cancelled?.message || "Не удалось отменить проект.");
      return;
    }
    this.requestRender();
    const returned = cancelled.refund?.length
      ? cancelled.refund.map((row) => `${row.name}: ${row.qty}`).join("; ")
      : "материалы не возвращались";
    ui.notifications.info(`Проект «${name}» отменён; ${returned}.`);
    return;
  }
  if (action === "delete") {
    if (!game.user?.isGM) return ui.notifications.warn("Удалять построенные здания может только ГМ.");
    if (isCancellableConstructionProject(building)) {
      ui.notifications.warn("Незавершённый проект нужно отменять через действие «Отменить проект».");
      return;
    }
    const plan = planBuildingDemolition(holding, buildingId, data.meta?.transportV2);
    if (!plan) return ui.notifications.warn("Здание недоступно или его ID неоднозначен.");
    const hasStock = [...plan.resources, ...plan.items].some(row => row.qty > 0);
    const relocation = hasStock ? " Пригодные запасы и предметы переместятся под открытое небо." : "";
    const spoilage = plan.spoiledQty ? ` Из запаса будет списано ${plan.spoiledQty} ед. порчи по уличному сроку годности.` : "";
    const labor = buildingLaborWithdrawalLines(holding, plan.labor).map(escapeHtml).join("<br>");
    const confirmed = await this._confirmAction?.("Удалить здание",
      `Удалить построенное здание «${escapeHtml(name)}»? Строительные материалы не возвращаются.${relocation}${spoilage}${labor ? `<br><br>${labor}` : ""}`);
    if (!confirmed) return;
    const deleted = await SkyholdData.updateHolding(holding.id, (freshHolding, freshData) => {
      const current = planBuildingDemolition(freshHolding, buildingId, freshData?.meta?.transportV2);
      if (current?.token !== plan.token) return SkyholdData.skipTransaction(false);
      const result = applyBuildingDemolition(freshHolding, current, { confirmed: true });
      return result.ok ? result : SkyholdData.skipTransaction(result);
    }, { reason: "building:context-delete" });
    if (!deleted?.ok) return ui.notifications.warn(deleted?.message || "Здание, запасы или труд изменились. Заново откройте подтверждение.");
    this.requestRender();
    ui.notifications.info(`Здание «${name}» удалено.`);
    return;
  }
  if (action !== "clear") return;
  const preview = planBuildingLaborWithdrawal(holding, buildingId);
  if (!canReadBuildingLaborWithdrawal(holding, preview)) return ui.notifications.warn(LABOR_WITHDRAWAL_UNAVAILABLE);
  if (!hasBuildingLaborWithdrawal(preview)) return ui.notifications.info("У здания нет назначений.");
  const lines = buildingLaborWithdrawalLines(holding, preview).map(escapeHtml).join("<br>");
  if (!await this._confirmAction("Освободить работников", `Снять назначения в здании «${escapeHtml(name)}»?${lines ? `<br><br>${lines}` : ""}`)) return;
  if (!game.user?.isGM) {
    this._pendingBuildingClearCommands ??= new Map();
    const key = `${holding.id}::${buildingId}`;
    const existing = this._pendingBuildingClearCommands.get(key);
    const command = existing?.token === preview.token
      ? existing.command
      : buildBuildingLaborWithdrawalCommand({
        operationId: makeId("workforce-clear", 20),
        holdingId: holding.id,
        expectedRevision: data.meta.revision,
        buildingId,
        token: preview.token
      });
    this._pendingBuildingClearCommands.set(key, { token: preview.token, command });
    let result;
    try {
      result = await requestWorkforceOperation(command);
      this._pendingBuildingClearCommands.delete(key);
    } catch (error) {
      const keepPending = [COMMAND_ERROR.OUTCOME_UNKNOWN, COMMAND_ERROR.TIMEOUT].includes(error?.code);
      if (!keepPending) this._pendingBuildingClearCommands.delete(key);
      return ui.notifications.warn(error.message);
    }
    this.requestRender();
    return ui.notifications.info(`Освобождено жителей: ${result?.personIds?.length ?? preview.personIds.length}.`);
  }
  const result = await SkyholdData.updateHolding(holding.id, (freshHolding) => {
    const current = planBuildingLaborWithdrawal(freshHolding, buildingId);
    if (!canReadBuildingLaborWithdrawal(freshHolding, current)) return SkyholdData.skipTransaction(null);
    const applied = applyBuildingLaborWithdrawal(freshHolding, preview, { confirmed: true });
    return applied.ok ? applied : SkyholdData.skipTransaction(applied);
  }, { reason: "building:context-workers" });
  if (!result?.ok) return ui.notifications.warn(result?.message || "Распределение труда изменилось.");
  this.requestRender();
  ui.notifications.info(`Освобождено жителей: ${result.personIds.length}.`);
},

async _showBuildingActionMenu(buildingId = "", position = null) {
  this._closeBuildingContextMenu();
  const data = SkyholdData.get();
  const holding = data.holdings.find((item) => item.id === this.activeHoldingId);
  const building = (holding?.buildings?.list ?? []).find((item) => String(item.id ?? "") === String(buildingId));
  if (!holding || !building) return;
  const cancellableProject = isCancellableConstructionProject(building);
  const mothballed = this._financeBuildingMothballed?.(holding, buildingId) === true;
  const items = [
    { action: "clear", icon: "fa-solid fa-user-minus", label: "Освободить работников" },
    { action: "plan-work", icon: "fa-solid fa-list-check", label: "Открыть план работ" },
    game.user?.isGM && !cancellableProject
      ? mothballed
        ? { action: "unmothball", icon: "fa-solid fa-power-off", label: "Снять консервацию" }
        : { action: "mothball", icon: "fa-solid fa-box-archive", label: "Законсервировать" }
      : null,
    game.user?.isGM ? cancellableProject
      ? { action: "cancel-project", icon: "fa-solid fa-hammer-circle-xmark", label: "Отменить проект", danger: true }
      : { action: "delete", icon: "fa-solid fa-trash", label: "Удалить здание", danger: true } : null
  ].filter(Boolean);
  const menu = document.createElement("div");
  menu.className = "fbl-skyhold fbls-building-context-menu";
  menu.append(...items.map(createBuildingContextMenuButton));
  const left = Math.max(8, Math.min(window.innerWidth - BUILDING_CONTEXT_MENU_WIDTH, Number(position?.x ?? 0)));
  const top = Math.max(8, Math.min(window.innerHeight - BUILDING_CONTEXT_MENU_HEIGHT, Number(position?.y ?? 0)));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  document.body.appendChild(menu);
  const onDocPointer = (event) => {
    if (event.target?.closest?.('.fbls-building-context-menu')) return;
    this._closeBuildingContextMenu();
  };
  const onEsc = (event) => {
    if (event.key === "Escape") this._closeBuildingContextMenu();
  };
  document.addEventListener("pointerdown", onDocPointer, true);
  document.addEventListener("keydown", onEsc, true);
  this._buildingContextCleanup = () => {
    document.removeEventListener("pointerdown", onDocPointer, true);
    document.removeEventListener("keydown", onEsc, true);
  };
  menu.querySelectorAll("button[data-action]").forEach((button) => button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const action = String(button.dataset.action ?? "");
    this._closeBuildingContextMenu();
    await this._executeBuildingContextAction(buildingId, action, holding.id);
  }));
},

async _onBuildingContextMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;
  const target = event.target;
  if (target?.closest?.("button, input, textarea, select, a")) return;
  const buildingId = String(event.currentTarget?.dataset?.id ?? event.currentTarget?.dataset?.buildingId ?? "");
  if (!buildingId) return;
  await this._showBuildingActionMenu(buildingId, { x: event.clientX, y: event.clientY });
},

async _onOpenBuildingEditor(event) {
  const target = event.target;
  if (this._buildingDragActive) return;
  if (target?.closest?.("button, input, textarea, select, a")) return;

  const buildingId = event.currentTarget?.dataset?.id;
  if (!buildingId) return;

  const uniqueApp = openUniqueBuilding({ holdingId: this.activeHoldingId, buildingId });
  if (uniqueApp) return;
  const SkyholdBuildingEditor = await loadBuildingEditorClass();
  const editor = new SkyholdBuildingEditor({ holdingId: this.activeHoldingId, buildingId });
  rememberApplicationFocusReturn(editor, event.currentTarget);
  editor.render({ force: true, focus: true });
},

_canReorderBuildings() {
  return Boolean(globalThis.game?.user?.isGM) && this._canEditBuildings();
},

_onBuildingDragStart(event) {
  if (!this._canReorderBuildings() || !event.dataTransfer) return;
  const card = event.currentTarget;
  const buildingId = String(card?.dataset?.buildingId || card?.dataset?.id || "");
  if (!buildingId) return;
  this._buildingDragActive = true;
  card.classList?.add?.("dragging");
  event.dataTransfer.clearData();
  event.dataTransfer.setData(BUILDING_ORDER_DRAG_TYPE, buildingId);
  event.dataTransfer.effectAllowed = "move";
},

_onBuildingDragEnd(event) {
  event.currentTarget?.classList?.remove?.("dragging");
  window.setTimeout(() => { this._buildingDragActive = false; }, BUILDING_DRAG_CLICK_SUPPRESS_MS);
},

_onBuildingDragOver(event) {
  if (!this._canReorderBuildings() || !event.dataTransfer?.types.includes(BUILDING_ORDER_DRAG_TYPE)) return;
  const target = event.currentTarget;
  const targetId = String(target?.dataset?.buildingId || target?.dataset?.id || "");
  if (!targetId || target.classList.contains("dragging")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  target.classList.add("drag-over");
},

_onBuildingDragLeave(event) {
  const target = event.currentTarget;
  if (!target.contains(event.relatedTarget)) target.classList.remove("drag-over");
},

async _onBuildingDrop(event) {
  const targetCard = event.currentTarget;
  targetCard?.classList?.remove?.("drag-over");
  if (!this._canReorderBuildings()) return;
  const draggedId = event.dataTransfer?.getData(BUILDING_ORDER_DRAG_TYPE);
  const targetId = String(targetCard?.dataset?.buildingId || targetCard?.dataset?.id || "");
  if (!draggedId || !targetId || draggedId === targetId) return;
  event.preventDefault();
  event.stopPropagation();
  const moved = await this._updateActiveHolding((holding) => {
    const list = holding?.buildings?.list;
    if (!Array.isArray(list)) return SkyholdData.skipTransaction(false);
    const from = list.findIndex((item) => String(item.id) === draggedId);
    const to = list.findIndex((item) => String(item.id) === targetId);
    if (from < 0 || to < 0 || from === to) return SkyholdData.skipTransaction(false);
    const [row] = list.splice(from, 1);
    list.splice(to, 0, row);
    return true;
  }, { reason: "building:reorder" });
  if (!moved) return;
  this.requestRender();
},

async _onBuildingWorkerChange(event) {
  event.preventDefault();
  if (!this._canEditBuildings()) return;
  const field = event.currentTarget;
  const path = field.dataset.buildingWorkerField;
  if (!path) return;
  try {
    const updated = await this._updateActiveHoldingPath(path, field.value || "", { reason: "building:worker-change" });
    if (!updated) return;
    this.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Failed to assign building worker", error);
    ui.notifications.error("Не удалось назначить работника. Подробности в консоли.");
  }
},

async _onCreateBuildingFromTemplate(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;
  const templateId = String(event.currentTarget?.dataset?.templateId ?? "");
  if (!templateId) return;
  const result = await this._updateActiveHolding((holding, data) => {
    const template = (data.catalog?.buildings ?? []).find((item) => String(item.id) === templateId);
    if (!template) return SkyholdData.skipTransaction({ ok: false, message: "Шаблон здания не найден." });
    const templateState = this._buildingTemplateContext?.(holding, data)?.rows?.find((row) => String(row.id) === templateId);
    if (templateState && templateState.playerVisible === false && !game.user?.isGM) {
      return SkyholdData.skipTransaction({ ok: false, message: "Шаблон скрыт ГМом." });
    }
    if (templateState && !templateState.unlocked) {
      return SkyholdData.skipTransaction({ ok: false, message: `Шаблон закрыт: ${templateState.reasonText || "требования не выполнены"}.` });
    }
    // Материалы больше не списываются при создании blueprint-проекта.
    // Проект можно поставить в очередь и дофармить недостающие ресурсы позже.
    if (!holding.buildings) holding.buildings = { list: [] };
    if (!Array.isArray(holding.buildings.list)) holding.buildings.list = [];
    const id = makeId("b", 12);
    const building = this._buildingFromTemplate(template, id);
    holding.buildings.list.push(building);
    return { ok: true, id, name: building.name };
  }, { reason: "building:create-from-template" });
  if (!result) return;
  if (!result.ok) { ui.notifications.warn(result.message); return; }
  this.activeTab = "buildings";
  this.expandedBuildingId = result.id;
  this.requestRender();
  ui.notifications.info(`${result.name} добавлено в проекты строительства.`);
},

_buildingFromTemplate(template = {}, id = "") {
  const templateCopy = foundry?.utils?.deepClone?.(template) ?? JSON.parse(JSON.stringify(template ?? {}));
  delete templateCopy.unlocked;
  delete templateCopy.locked;
  delete templateCopy.css;
  delete templateCopy.reasonText;
  return {
    ...templateCopy,
    id: id || makeId("b", 12),
    templateId: String(template.id ?? ""),
    visibility: "public",
    status: "Проект",
    constructionStatus: "planned",
    constructionCrewId: "",
    buildProgress: 0,
    workerAdmissionOverrideIds: [],
    audio: audioConfigFromTemplate(templateCopy),
    serviceProjects: Array.isArray(templateCopy.serviceProjects) ? templateCopy.serviceProjects : []
  };
},

async _onBuildingConstructionCrewChange(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;
  const buildingId = String(event.currentTarget?.dataset?.buildingId ?? "");
  const crewId = String(event.currentTarget?.value ?? "");
  const updated = await this._updateActiveHolding((holding) => {
    const building = holding?.buildings?.list?.find((item) => String(item.id) === buildingId);
    if (!building) return SkyholdData.skipTransaction(false);
    building.constructionCrewId = crewId;
    return true;
  }, { reason: "building:set-construction-crew" });
  if (!updated) return;
  this.requestRender();
},


async _onRollConstructionCrew(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;

  const crewId = event.currentTarget?.dataset?.crewId || null;
  const result = await this._updateActiveHolding((holding) => {
    const crew = this._constructionCrew(holding, crewId);
    if (!crew.count || !crew.dice) return SkyholdData.skipTransaction({ ok: false, message: "Стройбригада пуста." });

    const dicePool = Math.max(1, crew.dice);
    const firstRolls = rollD6Pool(dicePool);
    const reroll = applyBuilderRerollIfAvailable(holding, crew, dicePool, firstRolls);
    const rolls = reroll.rolls;
    const successes = rolls.filter((value) => value >= 6).length;
    const details = crew.members.map((person) => `<li>${escapeHtml(person.name)}: ${person.contribution}к6${person.contributionReasons ? ` — ${escapeHtml(person.contributionReasons)}` : ""}</li>`).join("");
    const chat = {
      ok: true,
      holdingName: holding.name || "Владение",
      holdingVisibility: holding.visibility,
      crewName: crew.name || "Стройбригада",
      rawDice: crew.rawDice,
      moraleMod: crew.moraleMod,
      moraleReason: crew.moraleReason,
      dice: crew.dice,
      diceText: diceTextHtml(rolls),
      successes,
      rerollNote: reroll.note,
      details
    };
    return reroll.used ? chat : SkyholdData.skipTransaction(chat);
  }, { reason: "building:roll-construction-crew" });

  if (!result?.ok) {
    if (result?.message) ui.notifications.warn(result.message);
    return;
  }

  await createHoldingChatMessage({ visibility: result.holdingVisibility }, {
    speaker: foundryChatSpeaker({ alias: result.holdingName }),
    content: `
      <div class="fbls-chat-card">
        <h3>${escapeHtml(result.crewName)}</h3>
        <p><strong>Пул:</strong> ${result.rawDice}к6, довольство ${result.moraleMod > 0 ? "+" : ""}${result.moraleMod} (${escapeHtml(result.moraleReason)}) = ${result.dice}к6</p>
        <p><strong>Кости:</strong> ${result.diceText}</p>
        <p><strong>Успехи:</strong> ${result.successes}</p>
        ${result.rerollNote ? `<p><strong>Builder:</strong> ${escapeHtml(result.rerollNote)}</p>` : ""}
        ${result.details ? `<ul>${result.details}</ul>` : ""}
      </div>
    `
  });
},

async _onRollConstruction(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;

  const buildingId = String(event.currentTarget?.dataset?.id ?? "");
  if (!buildingId) return;
  const data = SkyholdData.get();
  const holdingId = this._activeWritableHoldingId(data);
  const holding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === String(holdingId));
  const building = (holding?.buildings?.list ?? []).find((row) => String(row?.id ?? "") === buildingId);
  const crewId = String(event.currentTarget?.dataset?.crewId ?? building?.constructionCrewId ?? "");
  if (!holding || !building || !crewId) {
    ui.notifications.warn("Не удалось определить проект или назначенную стройбригаду.");
    return;
  }

  let result;
  try {
    result = await requestConstructionOperation({
      type: "rollConstruction",
      operationId: makeId("construction", 20),
      expectedRevision: Math.max(0, Number(data?.meta?.revision) || 0),
      holdingId: String(holding.id ?? ""),
      buildingId,
      crewId
    });
  } catch (error) {
    console.error("FBL Skyhold | Failed to execute construction operation", error);
    ui.notifications.warn(error?.message || "Строительный бросок не выполнен.");
    return;
  }

  if (!result?.ok) {
    if (result?.message) ui.notifications.warn(result.message);
    return;
  }

  await createHoldingChatMessage(holding, {
    speaker: foundryChatSpeaker({ alias: result.holdingName }),
    content: `
      <div class="fbls-chat-card">
        <h3>Строительство: ${escapeHtml(result.buildingName)}</h3>
        <p><strong>Стройбригада:</strong> ${escapeHtml(result.crewNames)}</p>
        <p><strong>Пул:</strong> ${result.rawDice}к6, довольство ${result.moraleMod > 0 ? "+" : ""}${result.moraleMod} (${escapeHtml(result.moraleReason)})${result.difficulty ? `, сложность ${result.difficulty > 0 ? "+" : ""}${result.difficulty}` : ""} = ${result.dicePool}к6</p>
        <p><strong>Кости:</strong> ${diceTextHtml(result.rolls)}</p>
        <p><strong>Успехи:</strong> ${result.successes}${result.successBonus ? ` (${result.rolledSuccesses} на костях +${result.successBonus} Центр Строительства)` : ""}; принято стадий: ${result.appliedStages}. Прогресс: ${result.oldProgress} → ${result.nextProgress} / ${result.target}</p>
        ${result.appliedStages < result.requestedStages ? `<p><strong>Материалы ограничили прогресс:</strong> ${escapeHtml(result.missingText || "не хватает материалов следующей стадии")}</p>` : ""}
        ${result.rerollNote ? `<p><strong>Builder:</strong> ${escapeHtml(result.rerollNote)}</p>` : ""}
        ${result.nextProgress >= result.target ? "<p><strong>Постройка завершена.</strong></p>" : ""}
      </div>
    `
  });

  this.activeTab = "buildings";
  this.expandedBuildingId = null;
  this.requestRender();
}
};
