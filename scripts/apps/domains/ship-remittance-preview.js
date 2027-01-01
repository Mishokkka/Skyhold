import { formatShipMoney, parseShipGoldInput, shipGoldInput } from "../../core/ship-gold.js";
import { shipMoneySummary } from "../../engines/ships/summary.js";
import { worldShipPortDebtCopper, worldShipTimelineQd } from "../../engines/ships/world-voyage.js";
import {
  SHIP_REMITTANCE_CHANNELS,
  maxWorldShipRemittanceCopper,
  worldShipRemittanceFeeCopper
} from "../../engines/ships/world-market.js";

/** Concise reason why money remittance to the settlement is unavailable for a world ship away from home. */
export function shipRemittanceUnavailableReason({
  isWorld = false,
  atHome = false,
  canRemitHome = false,
  permissions = null,
  transport = null,
  management = null,
  ship = null
} = {}) {
  if (!isWorld || atHome || canRemitHome) return "";
  if (transport?.busy) return "Корабль занят перевозкой; пересылка денег в поселение недоступна.";
  if (management?.commands?.clockBlocked) {
    return management.commands.clockIssue || "Сначала синхронизируйте дату корабля с поселением.";
  }
  const dockedInForeignPort = Boolean(
    ship
    && ship.status === "away"
    && ship.location?.kind === "market"
    && !(ship.activeVoyage && !ship.activeVoyage.awaitingOutcome)
    && ship.orderBundle?.status !== "travelling"
  );
  if (!dockedInForeignPort) return "Пересылка денег в поселение доступна во время стоянки в чужом порту.";
  if (permissions && !permissions.canManageShips) {
    return management?.permissionReason || "Пересылкой денег управляют игроки с правом на корабли или ГМ.";
  }
  return "Из этого порта нет маршрута пересылки денег в поселение.";
}

export function shipRemittanceFinances(holding, ship, returnOffer) {
  const shipQd = worldShipTimelineQd(holding, ship);
  const clockQd = Math.max(shipQd, Number(holding.gm?.calendaria?.lastQd ?? 0));
  const moneySummary = shipMoneySummary(holding, ship, { returnOffer, clockQd });
  const immediateDebtCopper = worldShipPortDebtCopper(ship, shipQd);
  const projectedDebtCopper = Math.max(immediateDebtCopper, moneySummary.portDebtCopper);
  return { moneySummary, immediateDebtCopper, projectedDebtCopper,
    futureDebtCopper: projectedDebtCopper - immediateDebtCopper + moneySummary.outcomeDueCopper };
}

export function remittanceBalance(afterOnboardCopper, futureDebtCopper) {
  const balance = afterOnboardCopper - futureDebtCopper;
  return { availableAfterBills: Math.max(0, balance), deficitCopper: Math.max(0, -balance) };
}

/** Enrich remittance channels and form budget metadata for the ship finance template. */
export function buildShipRemittanceFormState({ channels = [], moneySummary = null, portDebtCopper: explicitPortDebtCopper = null, onboardCopper = 0 } = {}) {
  const calculationValid = moneySummary?.calculationValid !== false;
  const walletCopper = calculationValid ? Math.max(0, Math.floor(Number(moneySummary?.walletCopper ?? onboardCopper ?? 0))) : 0;
  const portDebtCopper = calculationValid ? Math.max(0, Math.floor(Number(explicitPortDebtCopper ?? moneySummary?.portDebtCopper ?? 0))) : 0;
  const reserveKnown = Boolean(calculationValid && moneySummary?.reserveKnown);
  const reserveCopper = reserveKnown ? Math.max(0, Math.floor(Number(moneySummary?.reserveCopper ?? 0))) : 0;
  const projectedDebtCopper = calculationValid ? Math.max(portDebtCopper, Math.floor(Number(moneySummary?.portDebtCopper) || 0)) : 0;
  const outcomeDueCopper = calculationValid ? Math.max(0, Math.floor(Number(moneySummary?.outcomeDueCopper) || 0)) : 0;
  const maxBudgetCopper = Math.max(0, walletCopper - projectedDebtCopper - outcomeDueCopper);
  const aboveReserveBudgetCopper = reserveKnown ? Math.max(0, maxBudgetCopper - reserveCopper) : 0;

  const enrichedChannels = (Array.isArray(channels) ? channels : []).map((row) => {
    const minAmountCopper = Number(row.minAmountCopper ?? SHIP_REMITTANCE_CHANNELS[row.id]?.minAmountCopper ?? 100);
    const minFeeCopper = Number(row.minFeeCopper ?? SHIP_REMITTANCE_CHANNELS[row.id]?.minFeeCopper ?? 10);
    const maxAmountCopper = maxWorldShipRemittanceCopper(maxBudgetCopper, row);
    const aboveReserveAmountCopper = reserveKnown ? maxWorldShipRemittanceCopper(aboveReserveBudgetCopper, row) : 0;
    return {
      ...row,
      minAmountCopper,
      minAmountText: formatShipMoney(minAmountCopper),
      minAmountGold: shipGoldInput(minAmountCopper),
      minFeeCopper,
      minFeeText: formatShipMoney(minFeeCopper),
      maxAmountCopper,
      aboveReserveAmountCopper,
      canAffordMin: Boolean(row.available && maxAmountCopper >= minAmountCopper)
    };
  });

  const defaultChannel = enrichedChannels.find((row) => row.available) ?? enrichedChannels[0] ?? null;
  const initialPreview = defaultChannel
    ? evaluateShipRemittanceDraft({
      channel: defaultChannel.id,
      available: defaultChannel.available,
      disabledReason: defaultChannel.disabledReason,
      rawAmount: "",
      walletCopper,
      portDebtCopper,
      projectedDebtCopper,
      outcomeDueCopper,
      reserveCopper,
      reserveKnown,
      calculationValid
    })
    : null;

  return {
    calculationValid,
    walletCopper,
    portDebtCopper,
    projectedDebtCopper,
    outcomeDueCopper,
    reserveCopper,
    reserveKnown,
    maxBudgetCopper,
    aboveReserveBudgetCopper,
    channels: enrichedChannels,
    defaultChannelId: defaultChannel?.id ?? "courier",
    initialPreview
  };
}

/** Pure validation and live breakdown for the ship remittance form. */
export function evaluateShipRemittanceDraft({
  channel = "courier",
  available = true,
  disabledReason = "",
  rawAmount = "",
  walletCopper = 0,
  portDebtCopper = 0,
  projectedDebtCopper = portDebtCopper,
  outcomeDueCopper = 0,
  reserveCopper = 0,
  reserveKnown = false,
  calculationValid = true
} = {}) {
  const spec = SHIP_REMITTANCE_CHANNELS[String(channel ?? "")] ?? SHIP_REMITTANCE_CHANNELS.courier;
  const wallet = Math.max(0, Math.floor(Number(walletCopper) || 0));
  const portDebt = Math.max(0, Math.floor(Number(portDebtCopper) || 0));
  const reserve = reserveKnown ? Math.max(0, Math.floor(Number(reserveCopper) || 0)) : 0;
  const projectedDebt = Math.max(portDebt, Math.floor(Number(projectedDebtCopper) || 0));
  const outcome = Math.max(0, Math.floor(Number(outcomeDueCopper) || 0));
  const futureDebtCopper = projectedDebt - portDebt + outcome;
  const physicalBudget = calculationValid ? Math.max(0, wallet - portDebt) : 0;
  const physicalMax = maxWorldShipRemittanceCopper(physicalBudget, spec);
  const maxBudgetCopper = Math.max(0, physicalBudget - futureDebtCopper);
  const aboveReserveBudgetCopper = calculationValid && reserveKnown ? Math.max(0, maxBudgetCopper - reserve) : 0;
  const maxAmountCopper = available ? maxWorldShipRemittanceCopper(maxBudgetCopper, spec) : 0;
  const aboveReserveAmountCopper = available && reserveKnown ? maxWorldShipRemittanceCopper(aboveReserveBudgetCopper, spec) : 0;
  const minAmountGold = shipGoldInput(spec.minAmountCopper);
  const canFillMax = Boolean(calculationValid && available && maxAmountCopper >= spec.minAmountCopper);
  const canFillAboveReserve = Boolean(calculationValid && available && reserveKnown && aboveReserveAmountCopper >= spec.minAmountCopper);
  const limits = [];
  if (calculationValid && available && physicalMax >= spec.minAmountCopper) {
    limits.push(`Предел вручную — ${shipGoldInput(physicalMax)} З`);
    limits.push(`После счетов — ${canFillMax ? shipGoldInput(maxAmountCopper) + " З" : "меньше минимума"}`);
    limits.push(!reserveKnown ? "Запас не рассчитан" : `С сохранением запаса — ${canFillAboveReserve ? shipGoldInput(aboveReserveAmountCopper) + " З" : "меньше минимума"}`);
  }

  const base = {
    channel: spec.id,
    channelLabel: spec.label,
    minAmountCopper: spec.minAmountCopper,
    minAmountGold,
    physicalMaxGold: shipGoldInput(physicalMax),
    limitsText: limits.join(" · "),
    minFeeCopper: spec.minFeeCopper,
    maxAmountCopper,
    aboveReserveAmountCopper,
    canFillMax,
    canFillAboveReserve,
    amountCopper: 0,
    feeCopper: 0,
    totalDebitCopper: 0,
    afterOnboardCopper: physicalBudget,
    belowReserve: false
  };

  if (!calculationValid) {
    return {
      ...base,
      valid: false,
      tone: "error",
      message: "Финансовый снимок корабля некорректен; пересылка заблокирована."
    };
  }
  if (!available) {
    return {
      ...base,
      valid: false,
      tone: "error",
      message: disabledReason || "Этот способ пересылки сейчас недоступен."
    };
  }
  if (physicalMax < spec.minAmountCopper) {
    const minFeeForMin = worldShipRemittanceFeeCopper(spec.minAmountCopper, spec);
    const minNeeded = spec.minAmountCopper + minFeeForMin + portDebt;
    const debtSuffix = portDebt > 0 ? ` + стоянка ${formatShipMoney(portDebt)}` : "";
    return {
      ...base,
      valid: false,
      tone: "warning",
      message: `Недостаточно средств на борту для «${spec.label}»: минимум ${formatShipMoney(spec.minAmountCopper)} + комиссия ${formatShipMoney(minFeeForMin)}${debtSuffix} = ${formatShipMoney(minNeeded)}.`
    };
  }

  const trimmed = String(rawAmount ?? "").trim();
  if (!trimmed) {
    return {
      ...base,
      valid: false,
      tone: "muted",
      message: `Мин. ${formatShipMoney(spec.minAmountCopper)} · комиссия ${spec.feePercent}% (мин. ${formatShipMoney(spec.minFeeCopper)}).`
    };
  }

  let amountCopper = 0;
  try {
    amountCopper = parseShipGoldInput(trimmed);
  } catch (error) {
    return {
      ...base,
      valid: false,
      tone: "error",
      message: error.message
    };
  }
  if (amountCopper < 1) {
    return {
      ...base,
      valid: false,
      tone: "error",
      message: "Укажите положительную сумму пересылки."
    };
  }
  if (amountCopper < spec.minAmountCopper) {
    return {
      ...base,
      valid: false,
      tone: "error",
      message: `Минимальная сумма для способа «${spec.label}» — ${formatShipMoney(spec.minAmountCopper)}.`
    };
  }

  const feeCopper = worldShipRemittanceFeeCopper(amountCopper, spec);
  const totalDebitCopper = amountCopper + feeCopper;
  const totalNeededCopper = totalDebitCopper + portDebt;
  if (totalNeededCopper > wallet) {
    const debtSuffix = portDebt > 0 ? " (с учётом стоянки)" : "";
    return {
      ...base,
      amountCopper,
      feeCopper,
      totalDebitCopper,
      valid: false,
      tone: "error",
      message: `Недостаточно средств на борту: нужно ${formatShipMoney(totalNeededCopper)}${debtSuffix}, на борту ${formatShipMoney(wallet)}. Макс.: ${formatShipMoney(physicalMax)}.`
    };
  }

  const afterOnboardCopper = wallet - totalNeededCopper;
  const { availableAfterBills, deficitCopper } = remittanceBalance(afterOnboardCopper, futureDebtCopper);
  const belowReserve = Boolean(reserveKnown && availableAfterBills < reserve);
  const bills = outcome ? "стоянки и рейса" : "стоянки";
  const billsNote = futureDebtCopper ? ` · после счетов ${bills} доступно ${formatShipMoney(availableAfterBills)}` : "";
  const deficitNote = deficitCopper ? ` · дефицит на начисленные счета ${bills}: ${formatShipMoney(deficitCopper)}` : "";
  const debtNote = portDebt > 0 ? ` + стоянка ${formatShipMoney(portDebt)}` : "";
  const reserveNote = belowReserve ? ` · ниже запаса (${formatShipMoney(reserve)})` : "";
  return {
    ...base,
    amountCopper,
    feeCopper,
    totalDebitCopper,
    afterOnboardCopper,
    availableAfterBills,
    deficitCopper,
    belowReserve,
    valid: true,
    tone: belowReserve || deficitCopper ? "warning" : "ok",
    message: `В казну: ${formatShipMoney(amountCopper)} · комиссия ${formatShipMoney(feeCopper)} · с борта ${formatShipMoney(totalDebitCopper)}${debtNote} · останется ${formatShipMoney(afterOnboardCopper)}${billsNote}${deficitNote}${reserveNote}.`
  };
}
