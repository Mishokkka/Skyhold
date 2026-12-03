import { canReadHolding, canReadWorkTarget, canReadResident } from "../../data/access-guard.js";
import { BUILDING_DEMOLITION_LOG_SOURCE } from "../../data/storage-log.js";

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
    warnings: row.warnings, workerIds: row.workerIds.filter((id) => residents.has(id)), caredDays: row.caredDays,
    feedConsumed: row.feedConsumed, harvestedQty: row.harvestedQty, completedCount: row.completed.length
  }));
  return structuredClone({ periodQd: report.periodQd, production: { operations, outputs: visible(report.production?.outputs) },
    ledger: visible(report.ledger).filter((row) => row.sourceId && row.functionId), notices: report.notices ?? [] });
}

export function projectPublicTendayChatV74(holding, report) {
  return projectTendayReportV74(holding, report, { isGM: false });
}
