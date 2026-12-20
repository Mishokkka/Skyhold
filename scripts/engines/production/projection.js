import { resourceLabel } from "../../core/resources.js";
import { canReadHolding, canReadWorkTarget, canReadResident } from "../../data/access-guard.js";
import { BUILDING_DEMOLITION_LOG_SOURCE } from "../../data/storage-log.js";
import { economyLedgerTotals } from "../economy/ledger.js";

function roomVisible(holding, row, user) {
  if (user?.isGM) return true;
  const roomId = String(row?.roomId ?? "").trim();
  if (!roomId || roomId === "outdoors") return true;
  const exists = (holding?.buildings?.list ?? []).some((building) => String(building.id) === roomId);
  if (!exists) return row?.visibility === "public";
  return canReadWorkTarget(holding, { sourceId: roomId }, user);
}

const canReadRow = (holding, row, user) => canReadWorkTarget(holding, row, user)
  && roomVisible(holding, row, user);

const WARNING_LABELS = {
  unfunded: "не оплачено содержание или труд", unavailable: "работа недоступна",
  "composition-missing": "Не выполнен обязательный состав специалистов",
  insufficientWork: "недостаточно рабочего времени", prerequisites: "не выполнены условия работы",
  consumables: "не хватает расходников", inputs: "не хватает сырья"
};

export function tendayProductionReportRows(report = {}) {
  const operations = report.production?.operations ?? [];
  const labels = new Map(operations.map((row) => [JSON.stringify([row.sourceId, row.functionId]), row.label]));
  const label = (row) => labels.get(JSON.stringify([row.sourceId, row.functionId])) ?? row.source ?? "";
  const describe = (row, sign) => `${label(row) || "Хозяйство"}: ${resourceLabel(row)} ${sign}${Math.abs(row.qty)}.`;
  const ledger = report.ledger ?? [];
  return {
    produced: (report.production?.outputs ?? []).map((row) => describe(row, "+")),
    consumed: (report.production?.inputs ?? []).map((row) => describe(row, "−")),
    income: ledger.filter((row) => row.domain === "income" && row.qty > 0).map((row) => describe(row, "+")),
    skipped: operations.flatMap((row) => (row.warnings ?? []).map((reason) => `${row.label}: ${WARNING_LABELS[reason] ?? reason}.`))
  };
}

export function projectStorageLogV74(holding, user) {
  if (!canReadHolding(holding, user ?? {})) return [];
  const rows = holding.storage?.log ?? [];
  if (user?.isGM) return structuredClone(rows);
  const hiddenDemolitions = new Set(rows
    .filter((row) => row?.source === BUILDING_DEMOLITION_LOG_SOURCE && row?.operationId && !canReadRow(holding, row, user))
    .map((row) => String(row.operationId)));
  return structuredClone(rows.filter((row) => canReadRow(holding, row, user)
    && !(row?.source === BUILDING_DEMOLITION_LOG_SOURCE && row?.operationId && hiddenDemolitions.has(String(row.operationId)))));
}

export function projectTendayReportV74(holding, report, user) {
  if (!canReadHolding(holding, user ?? {})) return null;
  if (user?.isGM) return structuredClone(report);
  const visible = (rows = []) => rows.filter((row) => canReadRow(holding, row, user));
  const residents = new Set((holding.people?.list ?? []).filter((person) => canReadResident(person, user ?? {})).map((person) => person.id));
  const operations = visible(report.production?.operations).map((row) => ({
    sourceId: row.sourceId, functionId: row.functionId, kind: row.kind, label: row.label, workQd: row.workQd,
    warnings: row.warnings, workerIds: (row.workerIds ?? []).filter((id) => residents.has(id)), caredDays: row.caredDays,
    feedConsumed: row.feedConsumed, harvestedQty: row.harvestedQty, completedCount: row.completed?.length ?? 0
  }));
  const ledger = visible(report.ledger).filter((row) => row.sourceId && row.functionId);
  return structuredClone({ periodQd: report.periodQd, production: { operations,
    outputs: visible(report.production?.outputs), inputs: visible(report.production?.inputs) },
    ledger, ledgerTotals: economyLedgerTotals(ledger), notices: report.notices ?? [] });
}

export function projectPublicTendayChatV74(holding, report) {
  return projectTendayReportV74(holding, report, { isGM: false });
}
