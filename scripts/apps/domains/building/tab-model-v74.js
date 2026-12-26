import { buildingCardLabor, describeBuildingCardV74 } from "./card-model-v74.js";
import { buildingFieldPolicy } from "../building-commands/field-policy.js";

export const BUILDING_ACTION_LABELS = Object.freeze({
  "production.settleLivestock": "Заселить скот", "production.transferLivestock": "Перевести в другой загон",
  "production.releaseLivestock": "Вывести взрослых на склад (Под открытым небом)",
  "construction.plan": "Запланировать стройку", "construction.cancel": "Отменить стройку",
  "construction.roll": "Бросок стройбригады", "construction.startRepair": "Начать ремонт",
  "demolition.demolish": "Снести здание", "production.startSowing": "Начать посев",
  "production.cancelCraftBatch": "Прервать партию", "production.cancelAllCraftBatches": "Прервать все",
  "gm-template-modify.delete": "Удалить чертёж", "gm-building-modify.patch": "Сохранить правки здания"
});

export function presentBuildingActions(actions) {
  return actions.flatMap((entry) => {
    const key = `${entry.type}.${entry.action}`;
    if (key === "gm-building-modify.patch") return [];
    const label = BUILDING_ACTION_LABELS[key];
    const danger = ["demolish", "cancel", "cancelCraftBatch", "cancelAllCraftBatches", "delete"].includes(entry.action);
    return label ? [{ ...entry, label, danger }] : [];
  });
}

export function filterBuildingCards(cards, user, { query = "", filter = "all" } = {}) {
  const options = { all: "Все", active: "Действующие", projects: "Стройки и ремонт", attention: "Требуют внимания", stopped: "Остановлены" };
  if (user?.isGM) options.hidden = "Скрытые";
  const selected = Object.hasOwn(options, filter) ? filter : "all";
  const search = query.trim().toLocaleLowerCase("ru");
  const filters = Object.entries(options).map(([value, label]) => ({ value, label, selected: selected === value }));
  const rows = cards.map((card) => ({ ...card, filtered: (search && ![card.name, card.notes].some((text) => text?.toLocaleLowerCase("ru").includes(search)))
    || (selected !== "all" && !card.states[selected]) }));
  return { query, filters, cards: rows, empty: rows.every((row) => row.filtered) };
}

export function describeBuildingsTabV74({ holding, user, workTargets, lastReport }, session) {
  const labor = holding ? buildingCardLabor(holding) : null;
  const cards = (holding?.buildings?.list ?? []).flatMap((building) => {
    const card = describeBuildingCardV74(holding, building, user, { workTargets, lastReport, labor });
    return card ? [{ ...card, icon: building.icon || "fa-solid fa-house", img: building.img, notes: building.notes,
      actions: presentBuildingActions(card.actions) }] : [];
  });
  const canReorder = buildingFieldPolicy(holding, user)?.actions
    .some(({ type, actions }) => type === "instance-edit" && actions.includes("reorder"));
  return filterBuildingCards(cards.map((card, position) => {
    const moveUp = canReorder && position > 0;
    const moveDown = canReorder && position < cards.length - 1;
    const targets = card.targets.map((target) => card.idleReason && target.idleReason === card.idleReason
      ? { ...target, idleReason: "" } : target);
    return { ...card, targets, moveUp, moveDown, hasActions: Boolean(card.actions.length || moveUp || moveDown) };
  }), user, session);
}
