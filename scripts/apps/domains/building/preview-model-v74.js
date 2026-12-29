import { resourceLabel } from "../../../core/resources.js";
import { allocationTotalQd } from "../../../data/labor-primitives.js";
import { BUILDING_ACTION_LABELS } from "./tab-model-v74.js";

const qty = (value) => Number.isFinite(value) ? value : 0;
const sum = (rows, key) => (rows ?? []).reduce((total, row) => total + qty(row[key]), 0);

function lines(rows) {
  return (rows ?? []).map((row) => {
    const name = row.name || (row.resourceId ? resourceLabel(row.resourceId) : "Запасы");
    return `${name} × ${qty(row.qty)}${row.roomLabel ? ` → ${row.roomLabel}` : ""}`;
  });
}

export function describeBuildingPreview(preview, { type, action, args }) {
  const labor = Array.isArray(preview.labor) ? preview.labor : preview.labor ? [preview.labor] : [];
  const released = labor.flatMap((row) => row.removedAllocations ?? []).reduce((total, row) => total + allocationTotalQd(row), 0);
  const overtime = labor.flatMap((row) => row.trims ?? [])
    .reduce((total, row) => total + qty(row.overtimeBefore) - qty(row.overtimeAfter), 0);
  const removedLocks = labor.reduce((total, row) => total + (row.removedLocks?.length ?? 0), 0);
  const removedGoals = labor.reduce((total, row) => total + (row.removedGoals?.length ?? 0), 0);
  const details = [];
  const add = (label, items) => { if (items.length) details.push({ label, items }); };
  const zeroYieldList = preview.kind === "zero-yield-slaughter"
    ? [preview]
    : (Array.isArray(preview.zeroYieldSlaughter) ? preview.zeroYieldSlaughter : []);
  add("Выбраковка без выхода", zeroYieldList.flatMap((item) => [
    `${item.label || item.speciesId || "Скот"}: к выбраковке — ${qty(item.slaughterQty)} гол.`,
    item.warning || "Этот вид не даёт мяса, шкур или жира при забое."
  ]));
  add("Возврат на склад", lines(preview.refunds ?? preview.placements ?? preview.craft?.flatMap((row) => row.returned ?? [])));
  add("Перенос запасов", lines(preview.moved));
  const consumedFuelQty = preview.consumedFuelQty ?? sum(preview.craft, "consumedFuelQty");
  if (sum(preview.herds, "releasedAdults")) add("Под открытое небо", [`Взрослых животных — ${sum(preview.herds, "releasedAdults")}`]);
  add("Потери", [
    ...(consumedFuelQty ? [`Потрачено топлива — ${consumedFuelQty}`] : []),
    ...(preview.spentWorkQd ? [`Уже вложено труда — ${preview.spentWorkQd} QD`] : []),
    ...(preview.progress ? [`Строительный прогресс будет потерян — ${preview.progress}`] : []),
    ...(preview.spoiledQty ? [`Испорчено запасов — ${preview.spoiledQty}`] : []),
    ...((preview.discardedQty || sum(preview.craft, "discardedQty")) ? [`Утрачено запасов — ${preview.discardedQty || sum(preview.craft, "discardedQty")}`] : []),
    ...(sum(preview.crops, "lostQty") ? [`Утрачено урожая — ${sum(preview.crops, "lostQty")}`] : []),
    ...(sum(preview.herds, "lostYoungHeads") ? [`Молодняк будет потерян — ${sum(preview.herds, "lostYoungHeads")} голов`] : []),
    ...(args?.herdDisposition === "discard" && sum(preview.herds, "headcount") ? [`Стадо покинет владение — ${sum(preview.herds, "headcount")} голов`] : [])
  ]);
  add("Труд", [
    ...(released ? [`Снимутся назначения на ${released} QD`] : []),
    ...(overtime ? [`Сократятся сверхурочные на ${overtime} QD`] : []),
    ...(removedLocks ? [`Снимутся закрепления — ${removedLocks}`] : []),
    ...(removedGoals ? [`Снимутся цели подготовки — ${removedGoals}`] : [])
  ]);
  add("Жильё и склад", [
    ...(preview.affected?.housedCount ? [`Потребуется расселить жителей — ${preview.affected.housedCount}`] : []),
    ...(preview.affected?.roomLinks?.length ? [`Изменятся места приёмки — ${preview.affected.roomLinks.length}`] : []),
    ...(preview.reservedQty ? [`Будут затронуты зарезервированные запасы — ${preview.reservedQty}`] : [])
  ]);
  return { title: BUILDING_ACTION_LABELS[`${type}.${action}`] ?? "Подтвердите изменения", name: preview.buildingName ?? preview.name,
    details, blocked: preview.requiresHerdDecision ? "Сначала выберите, что сделать со стадом." : "",
    deleting: type === "gm-template-modify" && action === "delete", herdDiscard: args?.herdDisposition === "discard" };
}
