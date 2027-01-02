// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { requestStorageOperation, SkyholdData } from "../../../data/store.js";
import { stableDataHash } from "../../../data/storage-commit.js";
import { canReadStorageRow, findReadableHoldingEntry, hiddenStorageRoomIds } from "../../../data/access-guard.js";
import { holdingPermissionContext } from "../../../data/holding-permissions.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { MAX_STORAGE_OPERATION_QUANTITY } from "../../../data/constants.js";
import { findHoldingOperation } from "../../../data/operations.js";
import { makeId } from "../../../data/utils.js";
import { addResourceBatches, reservedResourceBatchQuantities } from "../../../core/resource-batches.js";
import { reclassifyResourceRow } from "../../../core/resources.js";
import { availableStorageMoveDestinations } from "../../../engines/storage/batch-move.js";
import { storageExpiresInQd } from "../../../engines/economy/perishable-storage.js";
import { createSafeIcon, escapeHtml } from "../../../core/helpers.js";
import { DUPLICATE_STORAGE_ROW, indexStorageRows, MAX_STORAGE_BATCH_ROWS, resolveStorageRow,
  STORAGE_BATCH_TOO_LARGE, STORAGE_ROW_CHANGED } from "../../../engines/storage/row-identity.js";
import { foundryItemClass, renderFoundryDocumentSheet, resolveFoundryUuid } from "../../../integrations/foundry-runtime.js";
import { SkyholdResourceCatalogEditor } from "../../editors/resource-catalog-editor.js";
import { SkyholdStorageActionDialog } from "../../storage-action-dialog.js";
import { dispatchDelegatedAction } from "../../common/delegated-events.js";
import { editHoldingTreasury } from "../finance/treasury-edit.js";

export const StorageEventActions = {
  click: {
    "adjust-storage-money": "_onAdjustStorageMoney",
    "clear-storage-log": "_onClearStorageLog",
    "add-storage-resource": "_onAddStorageResource",
    "open-storage-item": "_onOpenStorageItem",
    "toggle-storage-batch-visible": "_onToggleStorageBatchVisible",
    "pick-storage-resource": "_onPickStorageResource",
    "toggle-storage-room-rail": "_onToggleStorageRoomRail",
    "storage-row-actions": "_onStorageRowActions",
    "storage-selection-move": "_onStorageSelectionMove",
    "check-storage-transfer": "_onCheckStorageTransfer"
  },
  publicClick: ["open-storage-item", "toggle-storage-room-rail"]
};

const STORAGE_CONTEXT_MENU_WIDTH = 248;
const STORAGE_CONTEXT_MENU_HEIGHT = 176;
const RESERVED_RESOURCE_MESSAGE = "В позиции есть груз по перевозке. Сначала завершите или отмените заказ.";
const pendingActorTransfers = new Map();

function storagePanel(element) {
  return element?.closest?.("[data-storage-drop-zone]");
}

function createStorageContextMenuButton({ action = "", icon = "fa-solid fa-right-left", label = "", danger = false } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  button.dataset.action = String(action);
  if (danger) button.classList.add("danger");
  const text = document.createElement("span");
  text.textContent = String(label);
  button.append(createSafeIcon(icon), text);
  return button;
}

export const StorageEventDomain = {
_pendingStorageTransfer(holdingId) {
  if (!game.user?.isGM) return "";
  const pending = pendingActorTransfers.get(holdingId);
  return pending && !pending.inFlight ? pending.operationId : "";
},

async _requestStorageActorTransfer(request) {
  const { holdingId } = request;
  const existing = pendingActorTransfers.get(holdingId);
  if (existing) {
    const message = existing.inFlight ? "Дождитесь окончания текущего обмена."
      : `Сначала проверьте исход обмена ${existing.operationId}.`;
    return { ok: false, message };
  }
  const operationId = makeId("storage-op", 20);
  const pending = { operationId, userId: String(game.user.id), inFlight: true };
  pendingActorTransfers.set(holdingId, pending);
  try {
    const result = await requestStorageOperation({ ...request, operationId });
    pendingActorTransfers.delete(holdingId);
    return result;
  } catch (error) {
    if ([COMMAND_ERROR.TIMEOUT, COMMAND_ERROR.OUTCOME_UNKNOWN].includes(error?.code)) {
      pending.inFlight = false;
      this._activeTabContextCache?.clear?.();
      this.requestRender({ focus: false, skipLoadingOverlay: true });
    } else pendingActorTransfers.delete(holdingId);
    throw error;
  }
},

async _onCheckStorageTransfer(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const holdingId = String(event.currentTarget?.dataset?.storageHoldingId ?? "");
  const pending = pendingActorTransfers.get(holdingId);
  if (!pending || pending.inFlight) return;
  const { holding } = findReadableHoldingEntry(SkyholdData.view(), holdingId);
  const receipt = findHoldingOperation(holding, pending.operationId);
  if (receipt?.type === "system" && receipt.payload?.userId === pending.userId && receipt.payload.result?.ok) {
    ui.notifications.info(receipt.payload.result.message || "Обмен подтверждён.");
  } else {
    const message = `Квитанция обмена ${escapeHtml(pending.operationId)} пока недоступна. Завершить ожидание после ручной сверки склада и инвентаря?`;
    const acknowledged = await this._confirmAction("Завершить сверку обмена", message);
    if (!acknowledged) return;
  }
  if (pendingActorTransfers.get(holdingId) !== pending) return;
  pendingActorTransfers.delete(holdingId);
  this._activeTabContextCache?.clear?.();
  this.requestRender({ focus: false, skipLoadingOverlay: true });
},

_onAddStorageResource(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const panel = storagePanel(event.currentTarget);
  const holdingId = String(panel?.dataset?.storageHoldingId ?? "");
  if (!holdingId) return this._warnNoActiveHolding();
  const roomId = this._normalizeStorageRoomId(panel?.dataset?.roomId);
  const { holding } = findReadableHoldingEntry(SkyholdData.view(), holdingId, { fallback: false });
  if (!holding) return this._warnNoActiveHolding();
  const roomLabel = this._storageRoomLabel(holding, roomId);
  SkyholdResourceCatalogEditor.pick({
    onSelect: async (resource) => {
      const resourceId = String(resource?.id ?? "custom") || "custom";
      const name = resourceId === "custom"
        ? "Новый материал"
        : String(resource?.label ?? resourceId);
      try {
        if (!game.user?.isGM) return;
        const qty = await SkyholdStorageActionDialog.open({
          anchor: this,
          mode: "quantity",
          title: `Добавить: ${name}`,
          description: `Хранилище «${roomLabel}». Излишек будет размещён снаружи.`,
          icon: "fa-solid fa-cubes",
          confirmLabel: "Добавить ресурс",
          value: 1,
          max: MAX_STORAGE_OPERATION_QUANTITY
        });
        if (qty === null || !game.user?.isGM) return;
        const result = await requestStorageOperation({
          type: "addResourceRow",
          holdingId,
          resourceId,
          name,
          roomId,
          qty
        });
        if (!result?.ok) {
          ui.notifications.warn(result?.message || "Не удалось добавить материал.");
          return;
        }
        if (this.activeHoldingId === holdingId) {
          this.activeTab = "storage";
          this.activeStorageTab = "resources";
          this.activeStorageRoomId = this._normalizeStorageRoomId(result.roomId ?? roomId);
        }
        this._activeTabContextCache?.clear?.();
        this.requestRender({ focus: false, skipLoadingOverlay: true });
        ui.notifications.info(result.message || `${name}: добавлено ${qty} ед.`);
      } catch (error) {
        console.error("FBL Skyhold | Failed to add a selected storage resource", error);
        ui.notifications.error("Не удалось добавить материал. Подробности в консоли.");
      }
    }
  });
},

_onToggleStorageRoomRail(event) {
  event.preventDefault();
  event.stopPropagation();
  this.storageRoomRailCollapsed = !this.storageRoomRailCollapsed;
  const root = event.currentTarget?.closest?.(".fbls-storage-workspace");
  const rail = root?.querySelector?.(".fbls-storage-room-rail");
  rail?.classList?.toggle?.("is-collapsed", this.storageRoomRailCollapsed);
  root?.classList?.toggle?.("room-rail-collapsed", this.storageRoomRailCollapsed);
  const button = rail?.querySelector?.("[data-action='toggle-storage-room-rail']");
  if (button) {
    const collapsed = Boolean(this.storageRoomRailCollapsed);
    button.setAttribute("aria-pressed", collapsed ? "true" : "false");
    button.setAttribute("aria-label", collapsed ? "Развернуть список хранилищ" : "Свернуть список хранилищ");
    button.dataset.fblsTooltip = collapsed ? "Развернуть список хранилищ" : "Свернуть до иконок";
    const icon = button.querySelector("i");
    icon?.classList?.toggle?.("fa-angles-right", collapsed);
    icon?.classList?.toggle?.("fa-angles-left", !collapsed);
  }
},

_onPickStorageResource(event) {
  event.preventDefault();
  if (!game.user?.isGM || !this._canUseStorage()) return;
  const button = event.currentTarget;
  const scope = String(button?.dataset?.storagePickerScope ?? "");
  const data = scope === "row" ? SkyholdData.get() : null;
  const card = button?.closest?.("[data-storage-row-id]");
  const holdingId = String(card?.dataset?.storageHoldingId ?? "");
  const holding = data?.holdings?.find((entry) => String(entry.id) === holdingId);
  const rowId = card?.dataset?.storageRowId;
  const roomId = this._normalizeStorageRoomId(card?.dataset?.storageRowRoomId);
  let source;
  if (scope === "row") {
    const { row, message } = resolveStorageRow(holding?.storage?.resources, rowId);
    if (!row) return ui.notifications.warn(message);
    if (button.dataset.resourceId && row.resourceId !== button.dataset.resourceId) return ui.notifications.warn(STORAGE_ROW_CHANGED);
    if (this._normalizeStorageRoomId(row.roomId ?? row.storageRoomId) !== roomId) {
      return ui.notifications.warn(STORAGE_ROW_CHANGED);
    }
    if (reservedResourceBatchQuantities(holding, row).size) return ui.notifications.warn(RESERVED_RESOURCE_MESSAGE);
    source = row;
  }
  SkyholdResourceCatalogEditor.pick({
    selectedId: String(button?.dataset?.resourceId ?? ""),
    onSelect: async (resource) => {
      if (scope === "row") {
        const result = await SkyholdData.updateHolding(holdingId, (draft) => {
          const { row, message } = resolveStorageRow(draft?.storage?.resources, rowId);
          if (!row) return SkyholdData.skipTransaction({ ok: false, message });
          if (row.resourceId !== source.resourceId || row.name !== source.name
            || this._normalizeStorageRoomId(row.roomId ?? row.storageRoomId) !== roomId
            || stableDataHash(row.batches) !== stableDataHash(source.batches)) {
            return SkyholdData.skipTransaction({ ok: false, message: STORAGE_ROW_CHANGED });
          }
          if (reservedResourceBatchQuantities(draft, row).size) {
            return SkyholdData.skipTransaction({ ok: false, message: RESERVED_RESOURCE_MESSAGE });
          }
          const replacement = reclassifyResourceRow(row, String(resource.id ?? "custom"));
          if (replacement === row) return SkyholdData.skipTransaction({ ok: true });
          if (!this._storageRowFitsAfterEdit(draft, row, replacement)) {
            return SkyholdData.skipTransaction({ ok: false, message: "Для нового материала в этом помещении недостаточно места. Сначала переместите часть запаса." });
          }
          if (replacement.batches.some(batch => storageExpiresInQd(draft, replacement, batch.ageQd) <= 0)) {
            return SkyholdData.skipTransaction({ ok: false, message: "Для нового материала срок хранения одной из партий уже истёк. Сначала сверьте состав и возраст запасов." });
          }
          const index = draft.storage.resources.indexOf(row);
          const stack = replacement.roomId !== roomId ? this._findCompatibleStorageStack(draft, replacement, replacement.roomId) : null;
          if (stack) {
            addResourceBatches(stack, replacement, { holding: draft, makeId });
            draft.storage.resources.splice(index, 1);
          } else draft.storage.resources[index] = replacement;
          return { ok: true, roomId: replacement.roomId };
        }, { fallback: false, reason: "storage:pick-row-resource" });
        if (result?.ok) {
          if (this.activeHoldingId === holdingId) this.activeStorageRoomId = result.roomId ?? roomId;
          this.requestRender({ focus: false });
        }
        else ui.notifications.warn(result?.message ?? STORAGE_ROW_CHANGED);
        return;
      }
      const root = button.closest(scope === "move" ? ".fbls-storage-move" : ".fbls-storage-adjust");
      const hidden = root?.querySelector?.(scope === "move" ? "[data-storage-move-resource]" : "[data-storage-adjust-resource]");
      if (hidden) hidden.value = String(resource.id ?? "custom");
      button.dataset.resourceId = String(resource.id ?? "custom");
      const label = button.querySelector("strong");
      if (label) label.textContent = String(resource.label ?? resource.id ?? "Ресурс");
    }
  });
},
_storageBatchSet(holdingId, rowType, create = false) {
  if (!holdingId) return null;
  let selection = this.storageBatchSelection?.get(holdingId);
  if (!selection && create) {
    this.storageBatchSelection ??= new Map();
    selection = { resources: new Set(), items: new Set() };
    this.storageBatchSelection.set(holdingId, selection);
  }
  return selection?.[rowType] ?? null;
},

_onStorageBatchSelectionChange(event) {
  if (!this._canUseStorage()) return;
  const field = event.currentTarget;
  const rowType = String(field?.dataset?.storageBatchKind ?? "") === "items" ? "items" : "resources";
  const rowId = String(field?.dataset?.storageBatchSelect ?? "");
  if (!rowId) return;
  const holdingId = storagePanel(field)?.dataset?.storageHoldingId;
  const selection = this._storageBatchSet(holdingId, rowType, true);
  if (!selection) return;
  if (field.checked) selection.add(rowId);
  else selection.delete(rowId);
  this._activeTabContextCache?.clear?.();
  this.requestRender({ focus: false, skipLoadingOverlay: true });
},

_onToggleStorageBatchVisible(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canUseStorage()) return;
  const rowType = String(event.currentTarget?.dataset?.storageBatchKind ?? "") === "items" ? "items" : "resources";
  const root = event.currentTarget?.closest?.(".fbls-storage-resources-layout");
  const fields = Array.from(root?.querySelectorAll?.(`[data-storage-batch-select][data-storage-batch-kind="${rowType}"]`) ?? []);
  const holdingId = storagePanel(event.currentTarget)?.dataset?.storageHoldingId;
  const selection = this._storageBatchSet(holdingId, rowType, true);
  if (!selection || !fields.length) return;
  const allSelected = fields.every((field) => selection.has(String(field.dataset.storageBatchSelect ?? "")));
  for (const field of fields) {
    const rowId = String(field.dataset.storageBatchSelect ?? "");
    if (!rowId) continue;
    if (allSelected) selection.delete(rowId);
    else selection.add(rowId);
  }
  this._activeTabContextCache?.clear?.();
  this.requestRender({ focus: false, skipLoadingOverlay: true });
},

_closeStorageContextMenu({ restoreFocus = false } = {}) {
  try { this._storageContextCleanup?.(); } catch (_error) {}
  this._storageContextCleanup = null;
  document.querySelector(".fbls-storage-context-menu")?.remove?.();
  if (restoreFocus) this._storageContextAnchor?.focus?.({ preventScroll: true });
  this._storageContextAnchor = null;
},

async _showStorageContextMenu({ rowType = "resources", rowId = "", roomId = "outdoors", holdingId, position = null, anchor = null } = {}) {
  this._closeStorageContextMenu();
  this._storageContextAnchor = anchor;
  const menu = document.createElement("div");
  menu.className = "fbl-skyhold fbls-storage-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Действия с позицией склада");
  menu.append(
    createStorageContextMenuButton({ action: "move", icon: "fa-solid fa-right-left", label: "Переместить" }),
    ...(game.user?.isGM ? [
      createStorageContextMenuButton({ action: "give", icon: "fa-solid fa-hand-holding", label: "Выдать" }),
      createStorageContextMenuButton({ action: "note", icon: "fa-solid fa-note-sticky", label: "Заметка" }),
      createStorageContextMenuButton({ action: "delete", icon: "fa-solid fa-trash", label: "Удалить", danger: true })
    ] : [])
  );
  const left = Math.max(8, Math.min(window.innerWidth - STORAGE_CONTEXT_MENU_WIDTH, Number(position?.x ?? 0)));
  const top = Math.max(8, Math.min(window.innerHeight - STORAGE_CONTEXT_MENU_HEIGHT, Number(position?.y ?? 0)));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  document.body.appendChild(menu);
  const buttons = Array.from(menu.querySelectorAll("button"));
  buttons[0]?.focus();

  const onOutsidePointer = (event) => {
    if (event.target?.closest?.(".fbls-storage-context-menu")) return;
    this._closeStorageContextMenu();
  };
  const onEscape = (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      this._closeStorageContextMenu({ restoreFocus: true });
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && menu.contains(document.activeElement)) {
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  };
  document.addEventListener("pointerdown", onOutsidePointer, true);
  document.addEventListener("keydown", onEscape, true);
  this._storageContextCleanup = () => {
    document.removeEventListener("pointerdown", onOutsidePointer, true);
    document.removeEventListener("keydown", onEscape, true);
  };
  menu.addEventListener("click", (event) => {
    const button = event.target?.closest?.("button[data-action]");
    if (!button || !menu.contains(button)) return;
    event.preventDefault();
    event.stopPropagation();
    const action = String(button.dataset.action ?? "");
    this._closeStorageContextMenu({ restoreFocus: true });
    dispatchDelegatedAction(this, event, button, () => this._executeStorageContextAction({ action, rowType, rowId, roomId, holdingId }));
  });
},

_onStorageRowActions(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canUseStorage()) return;
  const anchor = event.currentTarget;
  const row = anchor.closest("[data-storage-row-id]");
  if (!row) return;
  const bounds = anchor.getBoundingClientRect();
  return this._showStorageContextMenu({ rowType: row.dataset.storageRowType, rowId: row.dataset.storageRowId,
    holdingId: String(row.dataset.storageHoldingId ?? ""), roomId: row.dataset.storageRowRoomId,
    position: { x: bounds.left, y: bounds.bottom }, anchor });
},

_onStorageSelectionMove(event) {
  event.preventDefault();
  if (!this._canUseStorage()) return;
  const rowType = event.currentTarget.dataset.storageBatchKind === "items" ? "items" : "resources";
  const panel = storagePanel(event.currentTarget);
  return this._openStorageMoveDialog({ rowType, holdingId: String(panel?.dataset?.storageHoldingId ?? ""),
    fromRoomId: panel?.dataset?.roomId, useSelection: true });
},

_storageContextRow({ rowType = "resources", rowId = "", roomId = "outdoors", holdingId: renderedHoldingId } = {}) {
  const data = SkyholdData.get();
  const holdingId = renderedHoldingId ?? this._activeWritableHoldingId(data);
  const { holding, index: holdingIndex } = findReadableHoldingEntry(data, holdingId);
  const type = rowType === "items" ? "items" : "resources";
  const selection = resolveStorageRow(holding?.storage?.[type], rowId);
  return { data, holding, holdingIndex, holdingId, type, ...selection, roomId: this._normalizeStorageRoomId(roomId) };
},

async _onStorageRowFieldChange(field, rowType, property, value) {
  if (!game.user?.isGM) return;
  const card = field.closest?.("[data-storage-row-id]");
  const rowId = card?.dataset?.storageRowId;
  const holdingId = String(card?.dataset?.storageHoldingId ?? "");
  const context = this._storageContextRow({ rowType, rowId, holdingId, roomId: card?.dataset?.storageRowRoomId });
  if (!context.row) return ui.notifications.warn(context.message);
  const quantity = String(field.value ?? "").trim() ? value : NaN;
  const renderedMaterial = card?.dataset?.storageResourceId;
  const expected = property === "forSale" ? field.defaultChecked
    : property === "qty" && field.defaultValue !== undefined ? Number(field.defaultValue) : field.defaultValue;
  const result = await SkyholdData.updateHolding(context.holdingId, (holding) => {
    const { row, message } = resolveStorageRow(holding.storage?.[context.type], rowId);
    if (!row) return SkyholdData.skipTransaction({ ok: false, message });
    if (this._normalizeStorageRoomId(row.roomId ?? row.storageRoomId) !== context.roomId
      || row.resourceId !== (renderedMaterial ?? context.row.resourceId)
      || (row[property] !== (expected ?? context.row[property]) && row[property] !== value)) {
      return SkyholdData.skipTransaction({ ok: false, message: STORAGE_ROW_CHANGED });
    }
    if (row[property] === (property === "qty" ? quantity : value)) return SkyholdData.skipTransaction({ ok: true });
    if (property === "qty") {
      const resized = this._setStorageResourceQuantity(holding, row, quantity);
      return resized.ok ? resized : SkyholdData.skipTransaction(resized);
    }
    if (property === "name" && row.name !== value && reservedResourceBatchQuantities(holding, row).size) {
      return SkyholdData.skipTransaction({ ok: false, message: RESERVED_RESOURCE_MESSAGE });
    }
    row[property] = value;
    return { ok: true };
  }, { fallback: false, reason: `storage:${context.type}:${property}` });
  if (result?.ok) {
    if (property === "forSale") field.defaultChecked = Boolean(value);
    else if (property === "qty") field.defaultValue = String(quantity);
    else if (property === "name") field.defaultValue = String(value ?? "");
    return;
  }
  ui.notifications.warn(result?.message ?? STORAGE_ROW_CHANGED);
  this.requestRender({ focus: false, skipLoadingOverlay: true });
},

async _executeStorageContextAction({ action = "", rowType = "resources", rowId = "", roomId = "outdoors", holdingId } = {}) {
  const target = { rowType, rowId, roomId, holdingId };
  if (action === "move") return this._openStorageMoveDialog({ ...target, fromRoomId: roomId });
  if (action === "give") return this._openStorageGiveDialog(target);
  if (action === "note") return this._openStorageNoteDialog(target);
  if (action === "delete") return this._openStorageDeleteDialog(target);
},

async _onStorageRowContextMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canUseStorage()) return;
  const row = event.currentTarget;
  const rowType = String(row?.dataset?.storageRowType ?? "") === "items" ? "items" : "resources";
  const rowId = String(row?.dataset?.storageRowId ?? "");
  const roomId = this._normalizeStorageRoomId(row?.dataset?.storageRowRoomId || this.activeStorageRoomId || "outdoors");
  if (!rowId) return;
  await this._showStorageContextMenu({ rowType, rowId, roomId, holdingId: String(row?.dataset?.storageHoldingId ?? ""),
    position: { x: event.clientX, y: event.clientY } });
},

async _openStorageMoveDialog({ rowType = "resources", rowId = "", fromRoomId = "outdoors", holdingId: renderedHoldingId,
  useSelection = false } = {}) {
  const data = SkyholdData.get();
  const holdingId = renderedHoldingId ?? this._activeWritableHoldingId(data);
  const { holding: source } = findReadableHoldingEntry(data, holdingId);
  if (!source || !holdingPermissionContext(source).canUseStorage) return this._warnNoActiveHolding();

  const normalizedType = rowType === "items" ? "items" : "resources";
  const normalizedFromRoomId = this._normalizeStorageRoomId(fromRoomId);
  const hiddenRooms = hiddenStorageRoomIds(source);
  if (hiddenRooms.has(normalizedFromRoomId)) return ui.notifications.warn("Это помещение недоступно.");
  const sourceRows = Array.isArray(source?.storage?.[normalizedType]) ? source.storage[normalizedType] : [];
  const rowsInRoom = sourceRows.filter((row) => canReadStorageRow(source, row, game.user, hiddenRooms)
    && this._normalizeStorageRoomId(row?.roomId ?? row?.storageRoomId) === normalizedFromRoomId);
  const validIds = new Set(rowsInRoom.map((row) => String(row?.id ?? "")).filter(Boolean));
  const selection = this._storageBatchSet(holdingId, normalizedType);
  const selectedIds = Array.from(selection ?? []).filter((id) => validIds.has(id));
  const clickedId = String(rowId);
  const rowIds = useSelection || selectedIds.includes(clickedId) ? selectedIds : (validIds.has(clickedId) ? [clickedId] : []);
  if (!rowIds.length) {
    ui.notifications.warn("Позиция больше не находится в этом хранилище.");
    return;
  }
  if (rowIds.length > MAX_STORAGE_BATCH_ROWS) return ui.notifications.warn(STORAGE_BATCH_TOO_LARGE);

  const rowById = indexStorageRows(sourceRows);
  if (rowIds.some((id) => rowById.get(id) === null)) return ui.notifications.warn(DUPLICATE_STORAGE_ROW);

  const rooms = this._storageRooms(source, { includeUnavailable: true });
  const { targetRooms, emptyMessage } = availableStorageMoveDestinations({
    rooms,
    fromRoomId: normalizedFromRoomId,
    hiddenRooms,
    rows: rowIds.map((id) => rowById.get(id)),
    rowType: normalizedType
  });
  if (!targetRooms.length) {
    ui.notifications.warn(emptyMessage);
    return;
  }

  const labels = rowIds.map((id) => {
    const row = rowById.get(id) ?? {};
    if (normalizedType === "items") return String(row?.name ?? "Предмет");
    const resourceId = String(row?.resourceId ?? "custom");
    return resourceId === "custom" ? String(row?.name ?? "Ресурс") : String(row?.name ?? resourceId);
  });
  const sourceLabel = this._storageRoomLabel(source, normalizedFromRoomId);
  const selectionText = rowIds.length > 1
    ? `${rowIds.length} выбранных позиций`
    : `«${labels[0] || "Позиция"}»`;
  const singleRow = rowIds.length === 1 ? rowById.get(rowIds[0]) : null;
  const maxQuantity = singleRow
    ? Math.floor(normalizedType === "items"
      ? this._itemQuantity(singleRow)
      : this._storageAvailableRowQuantity(source, singleRow))
    : null;
  if (singleRow && maxQuantity < 1) return ui.notifications.warn("В этой позиции нет свободного количества для перемещения.");
  const dialogResult = await SkyholdStorageActionDialog.open({
    anchor: this,
    mode: "move",
    title: "Перемещение между хранилищами",
    icon: "fa-solid fa-right-left",
    description: `Переместить ${selectionText} из «${sourceLabel}».`,
    confirmLabel: "Переместить",
    allowQuantity: Boolean(singleRow),
    quantityHint: singleRow ? `Доступно от 1 до ${maxQuantity} ед.` : "",
    value: maxQuantity ?? 1,
    max: maxQuantity ?? 1,
    options: targetRooms.map((room, index) => ({ value: room.id, label: room.label, selected: index === 0 }))
  });
  const toRoomId = typeof dialogResult === "object" ? dialogResult?.destination : dialogResult;
  const moveQuantity = typeof dialogResult === "object" ? dialogResult?.quantity : null;
  const normalizedToRoomId = this._normalizeStorageRoomId(toRoomId);
  if (!toRoomId || normalizedToRoomId === normalizedFromRoomId) return;
  const rowQuantities = singleRow && moveQuantity
    ? { [rowIds[0]]: Math.max(1, Math.min(maxQuantity, Math.floor(Number(moveQuantity) || 1))) }
    : {};

  const preview = this._planStorageBatchMove(source, {
    rowType: normalizedType,
    rowIds,
    rowQuantities,
    fromRoomId: normalizedFromRoomId,
    toRoomId: normalizedToRoomId,
    hiddenRooms,
    operationId: "preview"
  });
  if (!preview.ok) {
    ui.notifications.warn(preview.message);
    return;
  }

  const applied = await requestStorageOperation({
    type: "batchMove",
    holdingId,
    expectedRevision: Math.max(0, Number(data?.meta?.revision) || 0),
    rowType: normalizedType,
    rowIds,
    rowQuantities,
    fromRoomId: normalizedFromRoomId,
    toRoomId: normalizedToRoomId
  });
  if (!applied) return;
  if (!applied.ok) {
    ui.notifications.warn(applied.message || "Не удалось переместить выбранные позиции.");
    return;
  }
  for (const id of rowIds) selection?.delete(id);
  if (this.activeHoldingId === holdingId) {
    const destinations = (applied.placements ?? []).map((placement) => placement.roomId);
    this.activeStorageRoomId = destinations.includes(normalizedToRoomId) ? normalizedToRoomId : (destinations[0] ?? normalizedToRoomId);
    this.activeStorageTab = normalizedType;
    this._activeTabContextCache?.clear?.();
    this.requestRender({ focus: false, skipLoadingOverlay: true });
  }
  ui.notifications.info(applied.message || `Перемещено позиций ${applied.moved}.`);
},

async _openStorageGiveDialog({ rowType = "resources", rowId = "", roomId = "outdoors", holdingId } = {}) {
  if (!game.user?.isGM) return ui.notifications.warn("Предметы и ресурсы персонажам выдаёт ГМ.");
  const context = this._storageContextRow({ rowType, rowId, roomId, holdingId });
  if (!context.row) return ui.notifications.warn(context.message);
  const isItem = context.type === "items";
  const label = isItem ? String(context.row.name ?? "Предмет") : String(context.row.name ?? context.row.resourceId ?? "Ресурс");
  const max = isItem ? this._itemQuantity(context.row) : this._storageAvailableRowQuantity(context.holding, context.row);
  if (max < 1) return ui.notifications.warn("В этой позиции нет свободного количества для выдачи.");
  const actor = this._storageDefaultActor();
  if (!actor?.id) return ui.notifications.warn("Не найден привязанный персонаж игрока.");
    const qty = await SkyholdStorageActionDialog.open({
      anchor: this,
      mode: "quantity",
    title: `Выдать: ${label}`,
    icon: "fa-solid fa-hand-holding",
    description: `Получатель: ${String(actor.name ?? "персонаж игрока")}. Доступно ${max} ед.`,
    quantityHint: `От 1 до ${max} ед.`,
    value: 1,
    max,
    confirmLabel: "Выдать"
  });
  if (!qty) return;
  const transfer = { holdingId: context.holdingId, expectedRevision: context.data.meta.revision, qty, actor, roomId: context.roomId };
  return isItem
    ? this._giveStoredItem({ ...transfer, itemId: rowId })
    : this._withdrawStoredResource({ ...transfer, row: context.row });
},

async _openStorageNoteDialog({ rowType = "resources", rowId = "", roomId = "outdoors", holdingId } = {}) {
  if (!game.user?.isGM) return ui.notifications.warn("Заметки отдельных позиций склада изменяет ГМ.");
  const context = this._storageContextRow({ rowType, rowId, roomId, holdingId });
  if (!context.row) return ui.notifications.warn(context.message);
  const label = context.type === "items" ? String(context.row.name ?? "Предмет") : String(context.row.name ?? context.row.resourceId ?? "Ресурс");
    const note = await SkyholdStorageActionDialog.open({
      anchor: this,
      mode: "note",
    title: `Заметка: ${label}`,
    icon: "fa-solid fa-note-sticky",
    description: "Заметка показывается через секунду после наведения на строку.",
    note: String(context.row.notes ?? ""),
    confirmLabel: "Сохранить"
  });
  if (note === null) return;
  const saved = await SkyholdData.updateHolding(context.holdingId, (holding) => {
    const { row, message } = resolveStorageRow(holding?.storage?.[context.type], rowId);
    if (!row || row.notes !== context.row.notes) {
      return SkyholdData.skipTransaction({ ok: false, message: message ?? STORAGE_ROW_CHANGED });
    }
    row.notes = this._sanitizeTextBlock(note).slice(0, 1000);
    return { ok: true };
  }, { reason: `storage:${context.type}:note` });
  if (saved?.ok) this.requestRender({ focus: false, skipLoadingOverlay: true });
  else ui.notifications.warn(saved?.message ?? STORAGE_ROW_CHANGED);
},

async _openStorageDeleteDialog({ rowType = "resources", rowId = "", roomId = "outdoors", holdingId } = {}) {
  if (!game.user?.isGM) return ui.notifications.warn("Позиции склада удаляет ГМ.");
  const context = this._storageContextRow({ rowType, rowId, roomId, holdingId });
  if (!context.row) return ui.notifications.warn(context.message);
  if (context.type === "resources" && reservedResourceBatchQuantities(context.holding, context.row).size) {
    return ui.notifications.warn(RESERVED_RESOURCE_MESSAGE);
  }
  const label = context.type === "items" ? String(context.row.name ?? "Предмет") : String(context.row.name ?? context.row.resourceId ?? "Ресурс");
    const confirmed = await SkyholdStorageActionDialog.open({
      anchor: this,
      mode: "confirm",
    title: `Удалить: ${label}`,
    icon: "fa-solid fa-trash",
    description: "Позиция будет безвозвратно удалена из хранилища.",
    confirmLabel: "Удалить",
    danger: true
  });
  if (!confirmed) return;
  const result = await SkyholdData.updateHolding(context.holdingId, (holding) => {
    const rows = holding?.storage?.[context.type];
    const { row, message } = resolveStorageRow(rows, rowId);
    if (!row || stableDataHash(row) !== stableDataHash(context.row)) {
      return SkyholdData.skipTransaction({ ok: false, message: message ?? STORAGE_ROW_CHANGED });
    }
    if (context.type === "resources" && reservedResourceBatchQuantities(holding, row).size) {
      return SkyholdData.skipTransaction({ ok: false, message: RESERVED_RESOURCE_MESSAGE });
    }
    rows.splice(rows.indexOf(row), 1);
    return { ok: true };
  }, { reason: `storage:${context.type}:delete` });
  if (!result?.ok) return ui.notifications.warn(result?.message ?? STORAGE_ROW_CHANGED);
  this._storageBatchSet(context.holdingId, context.type)?.delete(String(rowId));
  this.requestRender({ focus: false, skipLoadingOverlay: true });
},

_readMoneyInputValue(value = "") {
  const text = String(value ?? "").trim().replace(",", ".");
  const match = text.match(/^([+-]?)(\d+(?:\.\d+)?)$/);
  if (!match) return { ok: false, mode: "set", value: 0 };
  const amount = Math.floor(Number(match[2]));
  if (!Number.isSafeInteger(amount)) return { ok: false, mode: "set", value: 0 };
  return {
    ok: true,
    mode: match[1] === "+" || match[1] === "-" ? "delta" : "set",
    sign: match[1] === "-" ? -1 : 1,
    value: amount
  };
},

async _setStorageMoneyFromUi({ changedField = null, button = null, buttonDelta = 0, buttonDenom = "copper" } = {}) {
  if (!game.user?.isGM || !this._canUseStorage()) return;
  const control = changedField ?? button;
  const root = control?.closest?.(".fbls-storage-money-counter");
  const holdingId = String(storagePanel(control)?.dataset?.storageHoldingId ?? "");
  if (!root || !holdingId) return this._warnNoActiveHolding();
  let amount = buttonDelta;
  let denomination = buttonDenom;
  let relative = true;
  if (changedField) {
    denomination = String(changedField.dataset.storageMoneyField || "copper");
    const parsed = this._readMoneyInputValue(changedField.value);
    if (!parsed.ok) return ui.notifications.warn("Введи число или операцию вида +3 / -2.");
    relative = parsed.mode === "delta";
    amount = parsed.sign * parsed.value;
  }
  try {
    const result = await editHoldingTreasury(holdingId, { amount, denomination, relative,
      expectedCopper: Number(root.dataset.storageMoneyTotal) });
    if (!result?.ok) ui.notifications.warn(result?.message ?? "Владение недоступно.");
    else if (this.activeHoldingId === holdingId) this.activeTab = "storage";
    this.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Failed to update money counter", error);
    ui.notifications.error("Не удалось изменить счетчик денег. Подробности в консоли.");
  }
},

async _onStorageMoneyChange(event) {
  event.preventDefault();
  event.stopPropagation();
  return this._setStorageMoneyFromUi({ changedField: event.currentTarget });
},

async _onAdjustStorageMoney(event) {
  event.preventDefault();
  event.stopPropagation();
  const button = event.currentTarget;
  const denom = String(button?.dataset?.moneyDenom ?? "copper");
  const delta = button?.dataset?.moneyOp === "minus" ? -1 : 1;
  return this._setStorageMoneyFromUi({ button, buttonDelta: delta, buttonDenom: denom });
},


async _onStorageDrop(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canUseStorage()) return;
  event.currentTarget?.classList?.remove?.("dragover");
  if (!game.user?.isGM) return ui.notifications.warn("Предметы персонажей переносит на склад ГМ.");
  const { storageHoldingId: holdingId, roomId } = event.currentTarget?.dataset ?? {};
  if (!holdingId) return this._warnNoActiveHolding();

  let dropData = null;
  try {
    dropData = JSON.parse(event.dataTransfer?.getData("text/plain") || "{}");
  } catch (_error) {}
  const uuid = dropData?.uuid || dropData?.itemUuid || dropData?.documentUuid;
  let item = null;
  try {
    if (uuid) item = await resolveFoundryUuid(uuid);
    if (!item) item = await foundryItemClass().implementation.fromDropData(dropData);
  } catch (error) {
    console.warn("FBL Skyhold | Failed to resolve dropped item", dropData, error);
  }
  const itemDocumentName = item?.documentName ?? item?.constructor?.documentName;
  if (!item || itemDocumentName !== "Item") {
    ui.notifications.warn("Перетащи сюда предмет Foundry.");
    return;
  }

  try {
    const parent = item.parent;
    const parentDocumentName = parent?.documentName ?? parent?.constructor?.documentName;
    const result = await this._requestStorageActorTransfer({
      type: "depositItem",
      holdingId,
      actorId: parentDocumentName === "Actor" ? String(parent.id ?? "") : "",
      actorUuid: parentDocumentName === "Actor" ? String(parent.uuid ?? "") : "",
      itemId: String(item.id ?? ""),
      itemUuid: String(item.uuid ?? uuid ?? ""),
      roomId
    });
    if (!result) return;
    if (!result.ok) { ui.notifications.warn(result.message); return; }
    if (this.activeHoldingId === holdingId) {
      this.activeTab = "storage";
      this.activeStorageTab = this._resourceIdForFoundryItem(item) === null ? "items" : "resources";
      this.activeStorageRoomId = this._normalizeStorageRoomId(result.roomId ?? roomId);
    }
    this.requestRender();
    ui.notifications.info(result.message);
  } catch (error) {
    console.error("FBL Skyhold | Failed to store dropped item", error);
    if ([COMMAND_ERROR.TIMEOUT, COMMAND_ERROR.OUTCOME_UNKNOWN].includes(error?.code)) return ui.notifications.warn(error.message);
    ui.notifications.error("Не удалось принять предмет. Подробности в консоли.");
  }
},

async _withdrawStoredResource({ holdingId, expectedRevision, row = null, qty = 1, actor = null, roomId = "outdoors" } = {}) {
  const actorId = String(actor?.id ?? "");
  if (!actorId) return ui.notifications.warn("Не найден привязанный персонаж игрока.");
  try {
    const result = await this._requestStorageActorTransfer({
      type: "withdrawResource",
      holdingId,
      expectedRevision,
      rowIds: [row?.id],
      actorId,
      actorUuid: String(actor?.uuid ?? ""),
      resourceId: String(row?.resourceId ?? "custom"),
      name: String(row?.name ?? ""),
      qty,
      roomId
    });
    if (!result) return;
    if (!result.ok) { ui.notifications.warn(result.message); return; }
    if (this.activeHoldingId === holdingId) {
      this.activeTab = "storage";
      this.activeStorageTab = "resources";
      this.activeStorageRoomId = this._normalizeStorageRoomId(roomId);
    }
    this.requestRender();
    ui.notifications.info(result.message);
  } catch (error) {
    console.error("FBL Skyhold | Failed to withdraw resource", error);
    if ([COMMAND_ERROR.TIMEOUT, COMMAND_ERROR.OUTCOME_UNKNOWN].includes(error?.code)) return ui.notifications.warn(error.message);
    ui.notifications.error("Не удалось выдать ресурс. Подробности в консоли.");
  }
},


async _onOpenStorageItem(event) {
  event.preventDefault();
  event.stopPropagation();
  const card = event.currentTarget?.closest?.("[data-storage-row-id]");
  const holdingId = String(card?.dataset?.storageHoldingId ?? "");
  const rowId = String(card?.dataset?.storageRowId ?? "");
  try {
    const { holding, row } = this._storageContextRow({ rowType: "items", rowId, holdingId });
    if (!row || !canReadStorageRow(holding, row)) {
      ui.notifications.warn("Предмет склада не найден.");
      return;
    }

    let document = null;
    const itemData = foundry?.utils?.deepClone?.(row.itemData ?? row) ?? JSON.parse(JSON.stringify(row.itemData ?? row));
    itemData.name = itemData.name || row.name || "Предмет";
    itemData.type = itemData.type || row.type || "gear";
    itemData.img = itemData.img || row.img || "icons/svg/item-bag.svg";
    itemData.system = itemData.system && typeof itemData.system === "object" ? itemData.system : {};
    if (row.qty !== undefined || row.quantity !== undefined) itemData.system.quantity = this._itemQuantity(row);
    const ownerLevel = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.OWNER ?? 3;
    const userId = String(game.user?.id ?? "");
    itemData.ownership = { ...(itemData.ownership && typeof itemData.ownership === "object" ? itemData.ownership : {}), default: ownerLevel };
    if (userId) itemData.ownership[userId] = ownerLevel;
    delete itemData._id;
    delete itemData.id;
    delete itemData.pack;
    delete itemData.folder;
    delete itemData.sort;
    if (itemData.flags?.core?.sourceId) delete itemData.flags.core.sourceId;

    try {
      const cls = globalThis.CONFIG?.Item?.documentClass ?? foundryItemClass().implementation;
      if (cls) document = new cls(itemData, { temporary: true, parent: null });
    } catch (error) {
      console.warn("FBL Skyhold | Temporary Item creation failed", error);
    }

    if (!document?.sheet && row.itemUuid && game.user?.isGM) {
      try { document = await resolveFoundryUuid(row.itemUuid); } catch (_error) {}
    }
    if (!document?.sheet) { ui.notifications.warn("Не удалось открыть карточку предмета."); return; }
    renderFoundryDocumentSheet(document);
  } catch (error) {
    console.error("FBL Skyhold | Failed to open stored item", error);
    ui.notifications.error("Не удалось открыть предмет склада. Подробности в консоли.");
  }
},

async _giveStoredItem({ holdingId, expectedRevision, itemId = "", qty = 1, actor = null, roomId = "outdoors" } = {}) {
  const actorId = String(actor?.id ?? "");
  if (!actorId) return ui.notifications.warn("Не найден привязанный персонаж игрока.");
  try {
    const result = await this._requestStorageActorTransfer({
      type: "giveStoredItem",
      holdingId,
      expectedRevision,
      actorId,
      actorUuid: String(actor?.uuid ?? ""),
      itemId,
      qty
    });
    if (!result) return;
    if (!result.ok) { ui.notifications.warn(result.message); return; }
    if (this.activeHoldingId === holdingId) {
      this.activeTab = "storage";
      this.activeStorageTab = "items";
      this.activeStorageRoomId = this._normalizeStorageRoomId(roomId);
    }
    this.requestRender({ focus: false, skipLoadingOverlay: true });
    ui.notifications.info(result.message);
  } catch (error) {
    console.error("FBL Skyhold | Failed to give stored item", error);
    if ([COMMAND_ERROR.TIMEOUT, COMMAND_ERROR.OUTCOME_UNKNOWN].includes(error?.code)) return ui.notifications.warn(error.message);
    ui.notifications.error("Не удалось выдать предмет. Подробности в консоли.");
  }
},

async _onClearStorageLog(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const holdingId = String(storagePanel(event.currentTarget)?.dataset?.storageHoldingId ?? "");
  const { holding: source } = findReadableHoldingEntry(SkyholdData.get(), holdingId);
  if (!source) return this._warnNoActiveHolding();
  if (!source.storage?.log?.length) return;
  const expected = stableDataHash(source.storage.log);
  if (!await this._confirmAction("Очистить всю историю хранилища", `Удалить все записи хранилища «${escapeHtml(source.name || "Владение")}», включая более ранние записи вне списка? Восстановить историю нельзя.`)) return;
  const cleared = await SkyholdData.updateHolding(holdingId, (holding) => {
    if (stableDataHash(holding.storage?.log ?? []) !== expected) {
      return SkyholdData.skipTransaction({ ok: false, message: "Журнал изменился после открытия подтверждения. Повторите действие." });
    }
    if (!holding.storage) holding.storage = { notes: "", resources: [], log: [] };
    holding.storage.log = [];
    return { ok: true };
  }, { fallback: false, reason: "storage:clear-log" });
  if (!cleared?.ok) return ui.notifications.warn(cleared?.message ?? "Хранилище недоступно.");
  if (this.activeHoldingId === holdingId) {
    this.activeTab = "storage";
    this.activeStorageTab = "log";
  }
  this.requestRender();
  ui.notifications.info("История хранилища очищена.");
}
};
