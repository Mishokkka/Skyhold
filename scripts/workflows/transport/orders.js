import { advanceTransportOrders, cancelTransportOrder } from "../../engines/transport/runtime.js";
import { applyMarketOutboundDispatch } from "../../engines/market/outbound.js";
import { restoreMarketStockReservations } from "../../engines/market/stock.js";
import { settleMarketDemandReservations, recoverMarketDemand } from "../../engines/market/demand.js";
import { internalDemandBatchClockQd, isResourceBatchPeriodActive, nextInternalDemandBatchAvailabilityQd } from "../../core/resource-batches.js";
import { cargoValue } from "../../engines/transport/quantities.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { beginTransportShip, advanceTransportShip, recordTransportShipIncome } from "./ships.js";
import { remittanceDeliveryStorageEntry } from "../../engines/ships/world-economy.js";
import { ensureTransportState, outboundStorageLotConflicts, pruneCompletedTransportRuns } from "../../data/transport/state.js";
import { storageExpiresInQd } from "../../engines/economy/perishable-storage.js";
import { sharedMarketEventTenday, advanceSharedMarketClock } from "../../data/market/shared-context.js";
import { recordTransportClock, transportHoldingQd, transportLocalQd } from "../../data/transport/clock.js";

function check(result) { if (!result?.ok) throw new Error(result?.message || "Не удалось исполнить рыночную операцию."); return result; }

export function startTransportShip(data, holding, order) {
  if (order.ownShipId) beginTransportShip(data, holding, order);
}

export function cancelTransportShipment(data, holding, order) {
  return cancelTransportOrder({ state: data.meta.transportV2, holding, order, refundCommercial: () => {
    if (order.direction === "inbound") check(restoreMarketStockReservations({ holding, reservations: order.stockReservations,
      operationId: `${order.id}:stock-restore` }));
    else check(settleMarketDemandReservations({ holding, reservations: order.demandReservations, outcome: "restored", operationId: `${order.id}:demand-restore` }));
  } });
}

export function advanceTransportShipments(data, holding, targetQd, workflow, { log = true, deferInternalDemand = false, retainRuns = false } = {}) {
  const state = ensureTransportState(data);
  const commonTargetQd = transportHoldingQd(data, holding, targetQd);
  recordTransportClock(data, holding);
  // Without calendar dates the common transport coordinate is also the shared
  // market clock. Falling back to the holding's age loses its saved offset.
  const absoluteQd = qd => (Number.isSafeInteger(state.calendarEpochQd) ? state.calendarEpochQd : 0) + qd;
  advanceSharedMarketClock(holding, targetQd, absoluteQd(commonTargetQd));
  const entries = [];
  const cashBefore = holding.storage.moneyCopper;
  check(recoverMarketDemand({ holding, currentTenday: Math.floor(targetQd / 40) }));
  const before = new Map((holding.special?.transportV2?.orders ?? []).map((order) => [order.id,
    { spent: order.money.spentCopper, insurance: order.insurancePaidCopper }]));
  const advanceShip = (order) => {
    const result = advanceTransportShip(data, holding, order, commonTargetQd);
    for (const expense of result?.expenses ?? []) {
      for (const [roomId, amount] of [["treasury", expense.treasuryPaidCopper], [`ship:${expense.shipId}`, expense.onboardPaidCopper]]) {
        if (amount) entries.push({ kind: "expense", resourceId: "money", name: "Содержание корабля после перевозки", qty: -amount,
          roomId, source: expense.name, operationId: order.id });
      }
    }
    for (const row of result?.remittances ?? []) entries.push(remittanceDeliveryStorageEntry(row));
    return result;
  };
  let sourceConflicts;
  const report = advanceTransportOrders({ state, holding, targetQd: commonTargetQd, dependencies: {
    dispatchCargo(order, cargo, atQd, { committed }) {
      const elapsed = Math.max(0, transportLocalQd(order, atQd) - Number(holding.gm?.calendaria?.lastQd ?? 0));
      const spoiledAtWarehouse = lot => Math.min(lot.qty, order.sourceSpoiledPending?.[lot.lotId] ?? 0);
      const available = cargo.map(lot => ({ ...lot,
        qty: lot.qty - (committed ? lot.spoiledQty ?? 0 : spoiledAtWarehouse(lot))
      })).filter(lot => lot.qty > 0);
      const dispatched = applyMarketOutboundDispatch({
        resources: holding.storage.resources, cargoReservations: available,
        conflicts: sourceConflicts ??= outboundStorageLotConflicts(holding),
        // Keep the undebited lot until the warehouse closes the period. An
        // earlier departure can still need it even if processed after this order.
        canLoadSource: ({ row, ageQd }) => committed || storageExpiresInQd(holding, row, ageQd + elapsed) > 0
      });
      if (!dispatched.ok) {
        throw new Error(`${dispatched.message} Заказ ${order.id}, строка склада ${dispatched.rowId}, партия ${dispatched.batchId}. Сверьте исходный груз.`);
      }
      // Warehouse batches already reflect all completed economy periods. Add only the open interval.
      const dispatchedByLot = new Map(dispatched.cargo.map((row) => [row.lotId, row]));
      for (const lot of cargo) {
        const actual = dispatchedByLot.get(lot.lotId);
        if (actual && !committed) lot.ageQd = actual.ageQd + elapsed;
        const pending = Math.min(spoiledAtWarehouse(lot), lot.qty - (actual?.qty ?? 0));
        if (pending) order.sourceSpoiledPending[lot.lotId] -= pending;
        lot.spoiledQty = lot.qty - (actual?.qty ?? 0);
        lot.ageAtQd = atQd;
        if (actual?.qty) entries.push({ kind: "transport", resourceId: lot.resourceId, name: lot.name, qty: -actual.qty,
          roomId: actual.roomId, source: "Отправление груза", operationId: order.id });
      }
    },
    receiveCargo(order, cargo, atQd, receipt) {
      if (order.direction === "outbound") {
        const quantities = lots => lots.reduce((totals, lot) => {
          const key = lot.demandId ?? lot.resourceId;
          return totals.set(key, (totals.get(key) ?? 0) + lot.qty);
        }, new Map());
        const shipped = quantities(receipt.cargo), received = quantities(cargo);
        const reservations = (order.demandReservations ?? []).map(row => ({ ...row,
          qty: Math.min(row.qty - (row.settledQty ?? 0), shipped.get(row.demandId) ?? 0), consumedQty: received.get(row.demandId) ?? 0 }));
        check(settleMarketDemandReservations({ holding, reservations, outcome: "consumed",
          operationId: `${order.id}:receipt:${receipt.runId}`, occurredTenday: sharedMarketEventTenday(holding, transportLocalQd(order, atQd), absoluteQd(atQd)), currentTenday: Math.floor(targetQd / 40) }));
        for (const [index, row] of (order.demandReservations ?? []).entries()) row.settledQty = (row.settledQty ?? 0) + reservations[index].qty;
        const revenue = cargoValue(cargo);
        if (order.commercial.revenueOnBoard) recordTransportShipIncome(holding, order, revenue, atQd);
        else holding.storage.moneyCopper += revenue;
        entries.push({ kind: "transport-sale", resourceId: "money", name: "Продажа доставленного груза", qty: revenue,
          roomId: order.commercial.revenueOnBoard ? `ship:${order.ownShipId}` : "treasury", source: order.commercial.marketLabel, operationId: order.id });
        return;
      }
      for (const lot of cargo) {
        const availableFromQd = deferInternalDemand ? nextInternalDemandBatchAvailabilityQd(holding) : internalDemandBatchClockQd(holding);
        if (lot.sourceType === "item") {
          if (!lot.item) throw new Error("В договоре отсутствует сохранённый предмет.");
          holding.storage.items ??= [];
          const item = { ...structuredClone(lot.item), qty: lot.qty };
          const target = order.commercial.targetRoomId;
          const roomId = !target || target === "outdoors" ? "outdoors" : workflow._storageItemDepositRoom(holding, item, target);
          if (item.itemData && typeof workflow._setItemQuantityData === "function") item.itemData = workflow._setItemQuantityData(item.itemData, lot.qty);
          holding.storage.items.push({ ...item, id: `transport-item-${stableDataHash([order.id, lot.lotId, lot.deliveryRunId])}`,
            roomId, internalDemandAvailableFromQd: availableFromQd });
          entries.push({ kind: "transport-purchase", resourceId: "custom", name: lot.name, qty: lot.qty,
            roomId, source: order.commercial.marketLabel,
            note: target && roomId !== target ? `переполнение: ${workflow._storageRoomLabel(holding, target)}` : "",
            operationId: order.id });
        } else {
          const tailQd = Math.max(0, commonTargetQd - atQd);
          const activePeriod = isResourceBatchPeriodActive(holding);
          const placements = workflow._storageAddWithOverflow(holding, {
            ...lot,
            roomId: order.commercial.targetRoomId,
            ageQd: activePeriod ? lot.ageQd : lot.ageQd + tailQd,
            ...(activePeriod && tailQd > 0 ? { periodAgeTailQd: tailQd } : {}),
            internalDemandAvailableFromQd: availableFromQd
          }, lot.qty);
          for (const placement of placements ?? [{ qty: lot.qty, roomId: order.commercial.targetRoomId }]) {
            if (placement.qty) entries.push({ kind: "transport-purchase", resourceId: lot.resourceId, name: lot.name, qty: placement.qty,
              roomId: placement.roomId, source: order.commercial.marketLabel, operationId: order.id });
            if (placement.spoiledQty) entries.push({ kind: "note", resourceId: lot.resourceId, name: lot.name, qty: 0,
              roomId: placement.roomId, source: order.commercial.marketLabel, status: "expired",
              note: `${placement.spoiledQty} ед. груза прибыло, но было испорчено до зачисления на склад.`, operationId: order.id });
          }
          continue;
        }
      }
    },
    completeOrder(order) {
      if (order.ownShipId) advanceShip(order);
      if (order.direction !== "outbound") return;
      check(settleMarketDemandReservations({ holding,
        reservations: (order.demandReservations ?? []).map(row => ({ ...row, qty: row.qty - (row.settledQty ?? 0) })),
        outcome: "restored", currentTenday: Math.floor(targetQd / 40), operationId: `${order.id}:demand-settle` }));
    }
  } });
  for (const order of holding.special?.transportV2?.orders ?? []) {
    if (order.ownShipId && order.status !== "cancelled") advanceShip(order);
    if (["delivered", "lost"].includes(order.status) && !order.fundingNeededCopper) {
      const refund = Math.max(0, order.money.escrowCopper - order.money.reserveCopper);
      holding.storage.moneyCopper += refund;
      order.money.escrowCopper -= refund; order.money.refundedCopper += refund;
    }
    const previous = before.get(order.id);
    const spent = order.money.spentCopper - (previous?.spent ?? 0), insurance = order.insurancePaidCopper - (previous?.insurance ?? 0);
    if (spent) entries.push({ kind: "expense", resourceId: "money", name: "Исполнение перевозки из резерва", qty: -spent,
      roomId: `transport:${order.id}`, source: "Перевозки", note: "Оплачено из ранее зарезервированных денег; повторного списания из казны нет.", operationId: order.id });
    if (insurance) entries.push({ kind: "transport-insurance", resourceId: "money", name: "Страховая выплата", qty: insurance,
      roomId: "treasury", source: "Перевозки", operationId: order.id });
  }
  const explained = entries.filter((entry) => entry.resourceId === "money" && entry.roomId === "treasury").reduce((sum, entry) => sum + entry.qty, 0);
  const transfer = holding.storage.moneyCopper - cashBefore - explained;
  if (transfer) entries.push({ kind: "transfer", resourceId: "money", name: "Возврат транспортного резерва и бортовых денег", qty: transfer,
    roomId: "treasury", source: "Перевозки", note: "Внутренний перевод, не торговая прибыль." });
  if (log && entries.length) workflow._appendStorageLog(holding, entries);
  if (!retainRuns) pruneCompletedTransportRuns(data);
  report.entries = entries;
  return report;
}
