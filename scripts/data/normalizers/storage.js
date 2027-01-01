import { clone, isPlainObject, makeId, toBoolean, toNumber } from "../utils.js";
import { normalizeWorldResourceImage, STANDARD_ITEM_ICON } from "../resources/world-resource-bindings.js";

export function normalizeStorageItemRow(row) {
  if (!row || typeof row !== "object") return null;
  const itemData = isPlainObject(row.itemData) ? clone(row.itemData) : {};
  const system = isPlainObject(itemData.system) ? itemData.system : (isPlainObject(row.system) ? clone(row.system) : {});
  const qty = Math.max(0, Math.floor(toNumber(row.qty ?? row.quantity ?? system.quantity ?? 1, 1)));
  const internalDemandAvailableFromQd = Math.max(0, Math.floor(toNumber(row.internalDemandAvailableFromQd, 0)));
  return {
    id: String(row.id || makeId("sitem")),
    name: String(row.name ?? itemData.name ?? "Предмет"),
    type: String(row.type ?? itemData.type ?? "gear"),
    img: normalizeWorldResourceImage(row.img ?? itemData.img ?? STANDARD_ITEM_ICON, { fallback: STANDARD_ITEM_ICON }),
    qty,
    weight: String(row.weight ?? system.weight ?? ""),
    roomId: String(row.roomId ?? row.storageRoomId ?? "outdoors") || "outdoors",
    sourceActorId: String(row.sourceActorId ?? ""),
    sourceActorName: String(row.sourceActorName ?? ""),
    itemUuid: String(row.itemUuid ?? ""),
    itemData: {
      ...itemData,
      name: String(itemData.name ?? row.name ?? "Предмет"),
      type: String(itemData.type ?? row.type ?? "gear"),
      img: normalizeWorldResourceImage(itemData.img ?? row.img ?? STANDARD_ITEM_ICON, { fallback: STANDARD_ITEM_ICON }),
      system
    },
    notes: String(row.notes ?? ""),
    ...(row.visibility === "gm" || row.gmOnly === true ? { visibility: "gm" } : {}),
    forSale: toBoolean(row.forSale ?? row.sale ?? row.markedForSale, false),
    ...(internalDemandAvailableFromQd > 0 ? { internalDemandAvailableFromQd } : {})
  };
}

export function normalizeStorageLogRow(row) {
  if (!row || typeof row !== "object") return null;
  return {
    id: String(row.id || makeId("slog")),
    ts: String(row.ts ?? row.createdAt ?? row.date ?? row.at ?? new Date().toISOString()),
    laputaDateText: String(row.laputaDateText || row.holdingDateText || ""),
    kind: String(row.kind ?? row.type ?? "manual"),
    resourceId: String(row.resourceId ?? row.resource ?? "custom"),
    name: String(row.name ?? row.resourceName ?? row.label ?? ""),
    qty: Math.trunc(toNumber(row.qty ?? row.amount ?? 0, 0)),
    roomId: String(row.roomId ?? row.storageRoomId ?? ""),
    source: String(row.source ?? ""),
    note: String(row.note ?? row.reason ?? ""),
    period: String(row.period ?? ""),
    operationId: String(row.operationId ?? ""),
    ...(Object.hasOwn(row, "sourceId") ? { sourceId: String(row.sourceId ?? "") } : {}),
    ...(Object.hasOwn(row, "functionId") ? { functionId: String(row.functionId ?? "") } : {}),
    ...(Object.hasOwn(row, "visibility") ? { visibility: row.visibility === "gm" ? "gm" : "public" } : {})
  };
}
