import { canReadHolding, canReadWorkTarget, canReadResident } from "../../data/access-guard.js";

const canReadRow = (holding, row, user) => canReadWorkTarget(holding, row, user)
  && canReadWorkTarget(holding, { sourceId: row.roomId }, user);

export function projectStorageLogV74(holding, user) {
  if (!canReadHolding(holding, user ?? {})) return [];
  return structuredClone((holding.storage?.log ?? []).filter((row) => canReadRow(holding, row, user)));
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
