import { isStorageMoneyResource, resourceLabel } from "../../core/resources.js";
import { canReadHolding, canReadWorkTarget, canReadResident } from "../../data/access-guard.js";
import { BUILDING_DEMOLITION_LOG_SOURCE } from "../../data/storage-log.js";
import { economyLedgerTotals } from "../economy/ledger.js";

function roomVisible(holding, row, user) {
  if (user?.isGM) return true;
  const roomId = String(row?.roomId ?? "").trim();
  if (roomId === "treasury" && (row.kind === "bank" || isStorageMoneyResource(row))) return row.visibility !== "gm";
  if (!roomId || roomId === "outdoors") return true;
  const exists = (holding?.buildings?.list ?? []).some((building) => String(building.id) === roomId);
  if (!exists) return row?.visibility === "public";
  return canReadWorkTarget(holding, { sourceId: roomId }, user);
}

const canReadRow = (holding, row, user) => canReadWorkTarget(holding, row, user)
  && roomVisible(holding, row, user);

const WARNING_LABELS = {
  disabled: "операция отключена", noCapacity: "нет доступных рабочих мест", insufficientCapacity: "лимит труда ниже минимума",
  mothballed: "здание законсервировано", repairActive: "идёт ремонт", damaged: "здание повреждено",
  destroyed: "здание разрушено", construction: "идёт строительство", planned: "здание ещё не построено",
  season: "не сезон для посева", harvestLimit: "достигнут годовой предел урожаев", seeds: "не хватает семян",
  unfunded: "не оплачено содержание или труд", unavailable: "работа недоступна",
  "composition-missing": "Не выполнен обязательный состав специалистов",
  insufficientWork: "недостаточно рабочего времени", prerequisites: "не выполнены условия работы",
  consumables: "не хватает расходников", inputs: "не хватает сырья"
};

function warningLabel(reason) {
  if (Object.hasOwn(WARNING_LABELS, reason)) return WARNING_LABELS[reason];
  if (!/[а-яё]/iu.test(reason)) return "работа недоступна";
  return reason.replace(/Уход за стадом остановлен: ([a-zA-Z-]+)\./u,
    (_, code) => `Уход за стадом остановлен: ${WARNING_LABELS[code] ?? "работа недоступна"}.`);
}

function hasProgress(row) {
  return row.workQd > 0 || (row.completed?.length ?? row.completedCount) > 0 || row.harvestedQty > 0;
}

function reportReason(reason) {
  return warningLabel(reason).trimEnd().replace(/\.+$/, "");
}

function partialWork(row, reason) {
  const batches = row.completed?.length ?? row.completedCount;
  const progress = [`${row.workQd ?? 0}${row.plannedQd ? "/" + row.plannedQd : ""} QD`];
  if (batches) progress.push(`партий: ${batches}`);
  if (row.harvestedQty > 0) progress.push(`собрано: ${row.harvestedQty}`);
  return `выполнено частично (${progress.join(", ")}) — на остаток ${reason}`;
}

export function tendayWorkAttention(report, beforePeriod = 0) {
  const periods = report.production?.periods ?? [report.production];
  const groups = new Map();
  periods.forEach((period, index) => {
    for (const row of period?.operations ?? []) {
      const reasons = row.warnings?.length ? row.warnings : [row.blockedReason].filter(Boolean);
      const readyWork = Boolean(row.ready && row.ready.revenueMode !== "internal-demand");
      if (!(row.plannedQd > 0) || (!reasons.length && (hasProgress(row) || readyWork))) continue;
      const name = [row.buildingName, row.label].filter(Boolean).join(" — ");
      const fallback = row.ready?.revenueMode === "internal-demand" ? "нет продаж по внутреннему спросу" : "назначенный труд не использован";
      const reason = [...new Set(reasons.map(warningLabel))].join("; ") || fallback;
      const message = hasProgress(row) ? `${name}: ${partialWork(row, reason)}`
        : `${name}: назначено ${row.plannedQd} QD — ${reason}`;
      const key = JSON.stringify([row.sourceId, row.buildingId, row.functionId, row.operationId, reasons, message]);
      if (!groups.has(key)) groups.set(key, { message, numbers: new Set() });
      groups.get(key).numbers.add(`№${beforePeriod + index + 1}`);
    }
  });
  return [...groups.values()].map(({ message, numbers }) => {
    if (periods.length < 2) return message;
    const labels = [...numbers];
    const last = labels.pop();
    return `${message} · в ${labels.length ? `десятниках ${labels.join(", ")} и ` : "десятнике "}${last}`;
  });
}

export function tendayProductionReportRows(report = {}, { groupOutputs = false } = {}) {
  const operations = report.production?.operations ?? [];
  const labels = new Map(operations.map((row) => [JSON.stringify([row.sourceId, row.functionId]), row.label]));
  const label = (row) => labels.get(JSON.stringify([row.sourceId, row.functionId])) ?? row.source ?? "";
  const describe = (row, sign) => `${label(row) || "Хозяйство"}: ${resourceLabel(row)} ${sign}${Math.abs(row.qty)}.`;
  const ledger = report.ledger ?? [];
  const outputs = report.production?.outputs ?? [];
  const groups = new Map();
  if (groupOutputs) for (const row of outputs) {
    const key = JSON.stringify([row.sourceId, row.functionId, row.resourceId, resourceLabel(row)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return {
    produced: !groupOutputs ? outputs.map((row) => describe(row, "+")) : [...groups.values()].map((rows) => {
      const first = rows[0];
      if (rows.length === 1) return describe(first, "+");
      const qty = rows.reduce((sum, row) => sum + Number(row.qty), 0);
      const plural = new Intl.PluralRules("ru").select(rows.length);
      const unit = plural === "one" ? "партия" : plural === "few" ? "партии" : "партий";
      return { text: `${label(first) || "Хозяйство"}: ${resourceLabel(first)} +${qty} (${rows.length} ${unit})`,
        details: rows.map((row) => describe(row, "+")) };
    }),
    consumed: (report.production?.inputs ?? []).map((row) => describe(row, "−")),
    income: ledger.filter((row) => row.domain === "income" && row.qty > 0).map((row) => describe(row, "+")),
    partial: operations.filter(hasProgress).flatMap((row) => {
      const reasons = row.warnings?.length ? row.warnings : [row.blockedReason].filter(Boolean);
      return reasons.length ? [`${row.label}: ${partialWork(row, reasons.map(reportReason).join("; "))}.`] : [];
    }),
    skipped: operations.filter((row) => !hasProgress(row)).flatMap((row) => (row.warnings ?? []).map((reason) => `${row.label}: ${reportReason(reason)}.`))
  };
}

export function projectStorageLogV74(holding, user) {
  if (!canReadHolding(holding, user ?? {})) return [];
  const rows = holding.storage?.log ?? [];
  if (user?.isGM) return structuredClone(rows);
  const hiddenDemolitions = new Set(rows
    .filter((row) => row?.source === BUILDING_DEMOLITION_LOG_SOURCE && row?.operationId && !canReadRow(holding, row, user))
    .map((row) => String(row.operationId)));
  const legacyShop = (row) => row?.source === "Лавка Фасти ди Ото" && !row.sourceId && !row.visibility;
  const buildings = holding.buildings?.list ?? [];
  const shops = rows.some(legacyShop) ? buildings.filter((building) => building.uniqueBuildingId === "fasti-shop"
    || ["fasti-shop", "laputa-fasti-shop"].includes(building.templateId)) : [];
  const projected = rows.flatMap((row) => {
    if (!legacyShop(row)) return [row];
    const matches = String(row.operationId ?? "").trim() ? buildings.filter((building) =>
      building.special?.data?.contributionLog?.some((entry) => entry.operationId === row.operationId || entry.id === row.operationId)) : [];
    const candidates = matches.length ? matches : shops;
    const shop = candidates.length === 1 && candidates[0].visibility !== "gm" ? candidates[0] : null;
    return shop ? [{ ...row, sourceId: String(shop.id), source: shop.name || row.source }] : [];
  });
  return structuredClone(projected.filter((row) => canReadRow(holding, row, user)
    && !(row?.source === BUILDING_DEMOLITION_LOG_SOURCE && row?.operationId && hiddenDemolitions.has(String(row.operationId)))));
}

export function projectTendayReportV74(holding, report, user) {
  if (!canReadHolding(holding, user ?? {})) return null;
  if (user?.isGM) return structuredClone(report);
  const visible = (rows = []) => rows.filter((row) => canReadRow(holding, row, user));
  const residents = new Set((holding.people?.list ?? []).filter((person) => canReadResident(person, user ?? {})).map((person) => person.id));
  const operations = visible(report.production?.operations).map((row) => ({
    sourceId: row.sourceId, functionId: row.functionId, kind: row.kind, label: row.label, workQd: row.workQd,
    plannedQd: row.plannedQd,
    warnings: row.warnings, workerIds: (row.workerIds ?? []).filter((id) => residents.has(id)), caredDays: row.caredDays,
    feedConsumed: row.feedConsumed, harvestedQty: row.harvestedQty, completedCount: row.completed?.length ?? 0
  }));
  const ledger = visible(report.ledger).filter((row) => (row.sourceId && row.functionId)
    || (row.status === "expired" && row.visibility === "public"));
  return structuredClone({ periodQd: report.periodQd, production: { operations,
    outputs: visible(report.production?.outputs), inputs: visible(report.production?.inputs) },
    ledger, ledgerTotals: economyLedgerTotals(ledger), notices: report.notices ?? [] });
}

export function projectPublicTendayChatV74(holding, report) {
  return projectTendayReportV74(holding, report, { isGM: false });
}
