import { toNumber } from "../../data/utils.js";

const wageWeight = (row) => (toNumber(row?.normalQd) + 2 * toNumber(row?.overtimeQd))
  * toNumber(row?.effectiveDailyRateCopper);

export function personnelOfficeCashback(result, ids, active) {
  const officeIds = new Set(ids.map(String));
  if (!officeIds.size) return { copper: 0, baseCopper: 0, officeIds: [] };
  const obligations = new Map((result?.finance?.obligations ?? []).map((row) => [String(row.id), row]));
  let baseCopper = 0;
  let officePaidCopper = 0;
  for (const payment of result?.allocation?.payments ?? []) {
    const obligation = obligations.get(String(payment.obligationId));
    const paid = Math.max(0, Math.floor(toNumber(payment.amountCopper)));
    if (!obligation || !paid) continue;
    if (["building-operating-upkeep", "building-base-upkeep"].includes(obligation.kind)) {
      if (officeIds.has(String(obligation.recipientId))) officePaidCopper += paid;
      else if (obligation.kind === "building-operating-upkeep") baseCopper += paid;
    } else if (obligation.kind === "wage") {
      const { total, external } = (obligation.meta?.assignments ?? []).reduce((sums, row) => {
        const weight = wageWeight(row);
        sums.total += weight;
        if (!officeIds.has(String(row.sourceId))) sums.external += weight;
        return sums;
      }, { total: 0, external: 0 });
      const eligiblePaid = total > 0 ? Math.floor(paid * external / total) : paid;
      baseCopper += eligiblePaid;
      officePaidCopper += paid - eligiblePaid;
    }
  }
  return { copper: active ? Math.floor(baseCopper / 10) : 0, baseCopper: active ? baseCopper : 0, officePaidCopper, officeIds: [...officeIds] };
}
