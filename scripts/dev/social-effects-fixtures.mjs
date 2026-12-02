// Explicit completed-work evidence for tests whose subject is downstream UI or pooling.
export function confirmSocialWork(holding, building, ids, qdPerWorker = 18, functionId = "culture") {
  holding.gm ??= {};
  holding.gm.calendaria = { ...holding.gm.calendaria, lastQd: 40 };
  const idSet = new Set(ids.map((id) => String(id)));
  const activeBuildingIds = new Set((holding.buildings?.list ?? []).map((row) => String(row?.id ?? "")));
  const people = holding.people?.list ?? [];
  for (const person of people) {
    const existing = Array.isArray(person.workAllocations) ? person.workAllocations : [];
    const remaining = existing.filter((row) => activeBuildingIds.has(String(row?.sourceId ?? ""))
      && String(row?.sourceId ?? "") !== String(building.id));
    if (idSet.has(String(person.id))) {
      remaining.push({ id: `${building.id}-${functionId}`, sourceId: building.id, functionId, normalQd: qdPerWorker, overtimeQd: 0 });
    }
    person.workAllocations = remaining;
  }
  building.serviceState = {
    periodKey: "tenday:1", functionId, active: true, meaningfulResult: true,
    activeWorkerIds: [...ids], activeWorkerIdsByFunction: { [functionId]: [...ids] },
    workedQd: ids.length * qdPerWorker, workedQdByFunction: { [functionId]: ids.length * qdPerWorker },
    workedQdByWorkerAndFunction: Object.fromEntries(ids.map((id) => [id, { [functionId]: qdPerWorker }]))
  };
}
