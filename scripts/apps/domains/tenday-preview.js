import { canReadStorageRow, hiddenStorageRoomIds } from "../../data/access-guard.js";
import { createMarketVisibility } from "../../data/market/visibility.js";
import { formatShipMoney } from "../../core/ship-gold.js";
import { isFoodResource } from "../../engines/economy/food-consumption.js";
import { shipMoneySummary } from "../../engines/ships/summary.js";

export function foodStockPreview(holding, user, needed, deps, { availableBeforeConsumption = null, eaten = null } = {}) {
  const isGM = Boolean(user?.isGM);
  const hidden = hiddenStorageRoomIds(holding, isGM);
  let readyFoodUnits = 0, rawFoodUnits = 0, excludedFoodUnits = 0;
  for (const row of holding?.storage?.resources ?? []) {
    if (!canReadStorageRow(holding, row, user, hidden)) continue;
    const qty = deps.availableResourceRowQuantity(row, holding);
    if (!(qty > 0)) continue;
    if (isFoodResource(row, deps)) {
      readyFoodUnits += qty;
      continue;
    }
    const id = deps.storageResourceId(row);
    const item = id === "custom" ? row : deps.resourceDef(id) ?? row;
    const edible = id === "custom" ? row.foodEdible === true : item.foodEdible === true;
    if (edible && (row.noAutoConsume === true || item.noAutoConsume === true)) {
      excludedFoodUnits += qty;
      continue;
    }
    if (item.categoryTag === "animal.feed") continue;
    if (item.foodType || item.categoryTag === "food"
      || ["food", "Пищевое сырьё", "Готовая пища"].includes(item.category)) {
      rawFoodUnits += qty;
    }
  }
  const supplied = [availableBeforeConsumption, eaten]
    .filter((value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value)))
    .map(Number);
  const effectiveAvailable = supplied.length ? Math.max(...supplied) : readyFoodUnits;
  return {
    readyFoodUnits,
    rawFoodUnits,
    excludedFoodUnits,
    requiredFoodUnits: needed,
    warnRaw: Number.isFinite(Number(needed)) && effectiveAvailable < Number(needed) && rawFoodUnits > 0
  };
}

export function shipPortPreview(source, preview, data, user) {
  const isGM = Boolean(user?.isGM);
  const visibility = createMarketVisibility(data, { isGM });
  const before = new Map((source?.special?.ships?.list ?? []).map(ship => [ship.id, ship]));
  const rows = [];
  for (const ship of preview?.special?.ships?.list ?? []) {
    if (ship.navigationMode !== "world" || (!isGM && ship.visibility === "gm")) continue;
    const foreign = ship.location?.kind === "market" && (!ship.activeVoyage || ship.activeVoyage.awaitingOutcome === true);
    const daily = foreign ? Number(ship.portBilling?.dailyCopper ?? 0) : 0;
    if (!daily && !ship.pendingPortBillCopper && !ship.portBilling) continue;
    const { portDebtCopper: debt, walletCopper: wallet, calculationValid } = shipMoneySummary(preview, ship,
      { clockQd: Number(preview.gm?.calendaria?.lastQd ?? 0) });
    if (!calculationValid) continue;
    const previous = new Set((before.get(ship.id)?.worldLedger ?? []).map(row => row.id));
    const paid = (ship.worldLedger ?? []).reduce((sum, row) => row.id?.startsWith(`${ship.id}:idle:`) && !previous.has(row.id)
      ? sum - row.externalDeltaCopper : sum, 0);
    const blocked = debt > wallet + (ship.location?.kind === "home" ? Number(preview.storage?.moneyCopper ?? 0) : 0);
    const short = daily > 0 && wallet - debt < daily * 10;
    // Calm docked ships at home without unpaid debt should not suppress the calm preview state.
    if (!foreign && !debt) continue;
    if (!paid && !debt && !daily) continue;
    const note = blocked ? " Следующий рейс заблокирован до оплаты долга."
      : short ? " На следующий десятник стоянки не хватит денег." : "";
    const awaitingOutcome = ship.activeVoyage?.awaitingOutcome === true;
    const idle = foreign && (!ship.activeVoyage || awaitingOutcome) && !ship.orderBundle && !ship.transportOrderId && (paid > 0 || daily > 0)
      && !preview.special?.market?.outbound?.orders?.some((order) => order.ownShipId === ship.id
        && !["delivered", "lost", "cancelled"].includes(order.status));
    const layover = idle
      ? (awaitingOutcome
        ? `Простой в чужом порту (ожидает итогов рейса, ${formatShipMoney(daily)}/день). `
        : `Простой в чужом порту без рейса (${formatShipMoney(daily)}/день). `)
      : "";
    rows.push({ title: `${ship.name} · ${foreign ? visibility.pointLabel(ship.location, "Чужой порт") : "Стоянка"}`,
      severity: idle || debt || short ? "warning" : "info", icon: "fa-solid fa-ship",
      text: `${layover}Спишется: ${formatShipMoney(paid)} · на борту останется: ${formatShipMoney(wallet)} · долг: ${formatShipMoney(debt)}.${note}` });
  }
  return rows;
}
