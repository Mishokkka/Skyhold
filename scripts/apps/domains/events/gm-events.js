// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { requestStorageOperation, SkyholdData } from "../../../data/store.js";
import { findReadableHoldingEntry } from "../../../data/access-guard.js";
import { holdingPermissionContext } from "../../../data/holding-permissions.js";
import { stableDataHash } from "../../../data/storage-commit.js";
import { DEFENSE_SQUAD_CHANGED } from "../defense-operation-domain.js";
import { resolveStorageRow } from "../../../engines/storage/row-identity.js";
import { requestFocusAwareRender } from "../../common/render-scheduler.js";
import { clone, makeId } from "../../../data/utils.js";
import { escapeHtml, rollD6Pool } from "../../../core/helpers.js";
import { normalizeEventRegionOptions, normalizeRandomEventTables, rollRandomEventTable } from "../../../data/random-events.js";
import { controlIncidentSeverity, settlementControlSummary } from "../../../engines/settlement/control.js";
import { appendArrivalGroups, expireStaleArrivals, rollReputationArrivals } from "../../../engines/arrivals/engine.js";
import { createHoldingChatMessage, foundryChatSpeaker } from "../../../integrations/foundry-runtime.js";

function eventHoldingContext(app, holding = {}, { regionOptions = null, morale = null } = {}) {
  return {
    ...holding,
    __eventMorale: morale !== null && morale !== undefined && Number.isFinite(Number(morale)) ? Number(morale) : (app._calculateMorale?.(holding) ?? 0),
    __eventReputation: app._reputationSummary?.(holding)?.total ?? 0,
    __eventRegionOptions: normalizeEventRegionOptions(regionOptions ?? app._contextData?.catalog?.eventRegions)
  };
}

function rollEventForHolding(app, holding, kind = "general", options = {}) {
  const tables = normalizeRandomEventTables(holding?.gm?.eventTables);
  const table = tables[kind] ?? tables.general;
  return rollRandomEventTable(table, eventHoldingContext(app, holding, options));
}

function eventEntryText(result = null) {
  const row = result?.row;
  if (!row) return "Событие не найдено.";
  return String(row.text ?? "").trim() || String(row.title ?? "").trim();
}

function isGmOnlyEvent(result = null) {
  return String(result?.row?.visibility ?? "public") === "gm";
}

/** Require a private audience for the whole card if any included event is GM-only. */
function eventChatOptions(results = []) {
  const list = Array.isArray(results) ? results : [results];
  return { gmOnly: list.some((result) => isGmOnlyEvent(result)) };
}

export function eventResultHtml(result = null, { gmDetails = false } = {}) {
  const row = result?.row;
  if (!row) return "<p>В таблице нет активных событий.</p>";
  const title = String(row.title ?? "Событие").trim() || "Событие";
  const text = String(row.text ?? "").trim();
  const gmText = String(row.gmText ?? "").trim();
  const hints = [];
  if (row.combatPreset) hints.push(`Масс-комбат: ${row.combatPreset}`);
  if (row.chainId) hints.push(`Цепочка: ${row.chainId}`);
  if (row.nextEventId) hints.push(`Следующее: ${row.nextEventId}`);
  return `
    <section class="fbls-chat-event-roll">
      <h4>${escapeHtml(title)}</h4>
      <p>${escapeHtml(text || "—")}</p>
      ${gmDetails && gmText ? `<p><strong>ГМ:</strong> ${escapeHtml(gmText)}</p>` : ""}
      ${gmDetails && hints.length ? `<p><em>${hints.map((hint) => escapeHtml(hint)).join("; ")}</em></p>` : ""}
    </section>
  `;
}

function appendEventHistory(holding, results = []) {
  if (!holding.gm || typeof holding.gm !== "object") holding.gm = {};
  if (!Array.isArray(holding.gm.eventHistory)) holding.gm.eventHistory = [];
  const createdAt = new Date().toISOString();
  const entries = (Array.isArray(results) ? results : [results])
    .map((result) => result?.row ? ({
      id: String(result.row.id ?? ""),
      tableId: String(result.tableId ?? ""),
      title: String(result.row.title ?? ""),
      createdAt
    }) : null)
    .filter((entry) => entry?.id);
  holding.gm.eventHistory.push(...entries);
  holding.gm.eventHistory = holding.gm.eventHistory.slice(-80);
}

function dicePoolHtml(rolls = []) {
  return rolls.map((roll) => roll >= 6 ? `<strong>${roll}</strong>` : String(roll)).join(", ");
}

function buildReputationEventRoll(app, holding, options = {}) {
  const reputation = Math.max(0, app._safeNumber?.(app._reputationSummary?.(holding)?.total, 0) ?? 0);
  const rolls = rollD6Pool(reputation);
  const successes = rolls.filter((roll) => roll >= 6).length;
  const morale = options.morale !== null && options.morale !== undefined && Number.isFinite(Number(options.morale))
    ? Number(options.morale)
    : (app._calculateMorale?.(holding) ?? 0);
  const worldData = options.data ?? app?._contextData ?? (globalThis.game?.settings ? SkyholdData.view() : null);
  const regionOptions = normalizeEventRegionOptions(options.regionOptions ?? worldData?.catalog?.eventRegions);
  const currentQd = Math.max(0, Math.floor(Number(options.currentQd ?? holding?.gm?.calendaria?.lastQd ?? 0) || 0));
  const arrivals = rollReputationArrivals(holding, {
    data: worldData,
    successes,
    morale,
    regionOptions,
    currentQd,
    periodKey: String(options.periodKey ?? "")
  });
  const external = arrivals.outcomes.map((outcome) => ({
    index: outcome.index,
    arrivalRoll: outcome.arrivalRoll,
    arrivalChance: outcome.effectiveChance,
    arrivalExcessChance: outcome.excessChance,
    arrivalBonusRoll: outcome.bonusRoll,
    arrivalUpgraded: outcome.upgraded,
    arrivalGroupId: outcome.groupId ?? "",
    arrivalBlockedReason: outcome.blockedReason,
    newcomer: outcome.arrived,
    event: rollEventForHolding(app, holding, "external", options)
  }));
  return {
    reputation,
    rolls,
    successes,
    external,
    arrivals
  };
}

const CONTROL_INCIDENTS = {
  theft: ["Кража или нарушение порядка", "Кто-то воспользовался слабой охраной, чтобы нарушить запрет или украсть припасы.", "Выберите подозреваемого и след для расследования. Потери не списываются автоматически."],
  protest: ["Протест или локальный конфликт", "Жители требуют выслушать их жалобы.", "Определите требования жителей и предложите переговоры."],
  sabotage: ["Саботаж", "Жители срывают работы или намеренно портят имущество.", "Выберите одну функцию, запас или стройку под угрозой."],
  riot: ["Открытый бунт", "Толпа отказывается подчиняться и требует немедленного решения.", "Определите участников, их требования и условия прекращения бунта."]
};

export function buildControlIncidentRoll(app, holding, roll = rollD6Pool, { control: settledControl = null } = {}) {
  const control = settledControl ?? app?._controlSummary?.(holding)
    ?? settlementControlSummary(holding, { rawMorale: app?._calculateMorale?.(holding) ?? 0 });
  const incidents = [];
  function check(dice, id) {
    const rolls = roll(dice);
    const successes = rolls.filter((value) => value === 6).length;
    if (successes) {
      const [title, description, gmText] = CONTROL_INCIDENTS[id];
      const scale = successes === 1 ? "локальное" : successes === 2 ? "организованное или крупное" : "масштабное";
      incidents.push({
        tableId: "control", tableTitle: "Контроль поселения", roll: 6, totalWeight: dice,
        row: { id: `control-${id}`, title, text: `${description} Событие: ${scale} (шестёрок: ${successes}).`,
          gmText, visibility: "public", effects: [] }
      });
    }
    return { rolls, successes };
  }
  const crime = check(control.crimeDice, "theft");
  const unrest = check(control.unrestDice, controlIncidentSeverity(control).id);
  return { ...control, crime, unrest, incidents };
}

function tendayEventResults(entries = []) {
  return (Array.isArray(entries) ? entries : []).flatMap((entry) => [
    entry?.general,
    ...(entry?.reputation?.external ?? []).map((item) => item?.event),
    ...(entry?.control?.incidents ?? [])
  ]).filter((result) => result?.row);
}

function tendayEventSnapshot(result = null, {
  period = 1,
  kind = "general",
  newcomer = false,
  arrivalRoll = null,
  arrivalChance = null,
  arrivalUpgraded = "",
  arrivalGroupId = ""
} = {}) {
  const row = result?.row;
  if (!row) return null;
  return {
    period,
    kind,
    eventId: String(row.id ?? ""),
    tableId: String(result.tableId ?? kind),
    tableTitle: String(result.tableTitle ?? ""),
    title: String(row.title ?? "Событие"),
    text: String(row.text ?? ""),
    gmText: String(row.gmText ?? ""),
    visibility: String(row.visibility ?? "public"),
    effects: clone(row.effects ?? []),
    roll: Number(result.roll) || 0,
    totalWeight: Number(result.totalWeight) || 0,
    newcomer: Boolean(newcomer),
    arrivalRoll: arrivalRoll !== null && arrivalRoll !== undefined && Number.isFinite(Number(arrivalRoll)) ? Number(arrivalRoll) : null,
    arrivalChance: arrivalChance !== null && arrivalChance !== undefined && Number.isFinite(Number(arrivalChance)) ? Number(arrivalChance) : null,
    arrivalUpgraded: String(arrivalUpgraded ?? ""),
    arrivalGroupId: String(arrivalGroupId ?? "")
  };
}

export function prepareTendayRandomEvents(app, holding, { data = null, periods = 1, expiredArrivals = null, regionOptions = null, operationId = "", control = null, morale = null } = {}) {
  const periodCount = Math.max(1, Math.floor(app?._safeNumber?.(periods, 1) ?? 1));
  const currentQd = Math.max(0, Math.floor(Number(holding?.gm?.calendaria?.lastQd ?? 0) || 0));
  expiredArrivals ??= expireStaleArrivals(holding, currentQd);
  const entries = [];
  const warnings = [];
  if (expiredArrivals.openExpiredCount > 0) {
    warnings.push(`Не дождались решения и покинули поселение групп прибывших: ${expiredArrivals.openExpiredCount}.`);
  }
  const generatedArrivalGroups = [];
  for (let index = 0; index < periodCount; index += 1) {
    const general = rollEventForHolding(app, holding, "general", { regionOptions, morale: periodCount === 1 ? morale : null });
    const reputation = buildReputationEventRoll(app, holding, {
      data: data ?? app?._contextData ?? null,
      regionOptions,
      morale: periodCount === 1 ? morale : null,
      currentQd,
      periodKey: operationId ? `${operationId}:p${index + 1}` : ""
    });
    const periodControl = buildControlIncidentRoll(app, holding, rollD6Pool, { control: periodCount === 1 ? control : null });
    if (!general) warnings.push(periodCount > 1 ? `Десятник ${index + 1}: в общей таблице нет активных событий.` : "В общей таблице нет активных событий.");
    const periodResults = [general, ...reputation.external.map((item) => item.event), ...periodControl.incidents].filter((result) => result?.row);
    appendEventHistory(holding, periodResults);
    if (reputation.arrivals?.groups?.length) {
      const { added, droppedIds } = appendArrivalGroups(holding, reputation.arrivals.groups);
      generatedArrivalGroups.push(...added);
      if (droppedIds.length) {
        const droppedSet = new Set(droppedIds);
        reputation.arrivals.groups = reputation.arrivals.groups.filter((group) => !droppedSet.has(group.id));
        for (const ext of reputation.external) {
          if (droppedSet.has(ext.arrivalGroupId)) {
            ext.newcomer = false;
            ext.arrivalGroupId = "";
            ext.arrivalBlockedReason = "Очередь прибывших заполнена (40): разберите ожидающие группы.";
          }
        }
        warnings.push("Очередь прибывших заполнена (40): часть новых заявок не добавлена. Разберите ожидающие группы.");
      }
    }
    entries.push({ index: index + 1, general, reputation, control: periodControl });
  }

  const title = periodCount > 1 ? `События ${periodCount} десятников` : "События десятника";
  const results = tendayEventResults(entries);
  const events = [];
  for (const entry of entries) {
    const general = tendayEventSnapshot(entry.general, { period: entry.index, kind: "general" });
    if (general) events.push(general);
    for (const external of entry.reputation.external) {
      const snapshot = tendayEventSnapshot(external.event, {
        period: entry.index,
        kind: "external",
        newcomer: external.newcomer,
        arrivalRoll: external.arrivalRoll,
        arrivalChance: external.arrivalChance,
        arrivalUpgraded: external.arrivalUpgraded,
        arrivalGroupId: external.arrivalGroupId
      });
      if (snapshot) events.push(snapshot);
    }
    for (const incident of entry.control.incidents) {
      const snapshot = tendayEventSnapshot(incident, { period: entry.index, kind: "control" });
      if (snapshot) events.push(snapshot);
    }
  }
  const bundleId = String(operationId || makeId("tenday-events", 20));
  events.forEach((event, index) => {
    const hasEventEffects = (event.effects ?? []).some((effect) => Number(effect?.amount) !== 0);
    event.decisionId = `${bundleId}:event:${index + 1}`;
    event.effectStatus = hasEventEffects ? "pending" : "none";
    event.effectOperationId = "";
    event.scheduleId = "";
  });
  const effects = events.flatMap((event) => event.effects ?? []);
  const hasEffects = effects.some((effect) => Number(effect?.amount) !== 0);
  if (!holding.gm || typeof holding.gm !== "object") holding.gm = {};
  holding.gm.lastRoll = {
    kind: "tenday",
    eventId: `tenday:${bundleId}`,
    tableId: "tenday",
    title,
    result: entries.map((entry) => `#${entry.index}: общее ${entry.general ? `${entry.general.roll}/${entry.general.totalWeight}` : "нет"}; репутация ${entry.reputation.successes}/${entry.reputation.reputation}; преступность ${entry.control.crime.successes}/${entry.control.crimeDice}; беспорядки ${entry.control.unrest.successes}/${entry.control.unrestDice}`).join(" | "),
    entry: events.map((event) => event.title).filter(Boolean).join("; ") || "Активных событий нет.",
    effects: clone(effects),
    hasEffects,
    effectStatus: hasEffects ? "pending" : "none",
    effectOperationId: "",
    scheduleId: "",
    events,
    eventCount: events.length,
    eventsTruncated: false,
    createdAt: new Date().toISOString()
  };
  return {
    periods: periodCount,
    entries,
    events,
    results,
    effects,
    hasEffects,
    title,
    warnings,
    lastRoll: holding.gm.lastRoll,
    generatedArrivalGroups,
    expiredArrivalGroups: expiredArrivals.expiredGroups
  };
}

function arrivalOutcomeLine(item = {}) {
  const chance = Number.isFinite(Number(item.arrivalChance)) ? Number(item.arrivalChance) : 66;
  const upgradeLabel = item.arrivalUpgraded === "family" ? "семья"
    : item.arrivalUpgraded === "specialist" ? "специалист" : "";
  if (item.newcomer) {
    const rollPart = item.arrivalRoll === null || item.arrivalRoll === undefined
      ? `гарантированно, шанс ${chance}%`
      : `d100: ${item.arrivalRoll}, шанс ${chance}%`;
    const upgradePart = upgradeLabel ? `; усиление: ${upgradeLabel}` : "";
    const draftPart = item.arrivalGroupId ? "; добавлено в черновик ГМа" : "";
    return `Прибывшие: да (${rollPart}${upgradePart}${draftPart}).`;
  }
  if (item.arrivalBlockedReason) {
    return `Прибывшие: нет (${escapeHtml(item.arrivalBlockedReason)}).`;
  }
  const rollPart = item.arrivalRoll === null || item.arrivalRoll === undefined
    ? `шанс ${chance}%`
    : `d100: ${item.arrivalRoll}, шанс ${chance}%`;
  return `Прибывшие: нет (${rollPart}).`;
}

function reputationRollHtml(result = {}) {
  const rolls = Array.isArray(result.rolls) ? result.rolls : [];
  const external = Array.isArray(result.external) ? result.external : [];
  const groups = Array.isArray(result.arrivals?.groups) ? result.arrivals.groups : [];
  const diceLine = result.reputation > 0 ? dicePoolHtml(rolls) : "0к6";
  const eventBlocks = external.length
    ? external.map((item) => `
      <div class="fbls-chat-reputation-event">
        <p><strong>Успех ${item.index}.</strong> ${arrivalOutcomeLine(item)}</p>
        ${eventResultHtml(item.event, { gmDetails: isGmOnlyEvent(item.event) })}
      </div>
    `).join("")
    : "<p>Шестерок нет: внешнее событие репутации не приходит.</p>";
  const groupsSummary = groups.length
    ? `<p><strong>Черновики прибывших (${groups.length}):</strong> ${groups.map((group) => escapeHtml(group.title)).join("; ")}.</p>`
    : "";
  return `
    <section class="fbls-chat-reputation-roll">
      <h4>Проверка репутации</h4>
      <p><strong>Репутация:</strong> ${result.reputation}к6</p>
      <p><strong>Кости:</strong> ${diceLine}</p>
      <p><strong>Успехи:</strong> ${result.successes}</p>
      ${groupsSummary}
      ${eventBlocks}
    </section>
  `;
}

export const GmEventActions = {
  click: {
    "add-defense-squad": "_onAddDefenseSquad",
    "delete-defense-squad": "_onDeleteDefenseSquad",
    "fill-defense-squad-best": "_onFillDefenseSquadBest",
    "assign-defense-armament": "_onAssignDefenseArmament",
    "unassign-defense-armament": "_onUnassignDefenseArmament",
    "roll-event-table": "_onRollEventTable",
    "reset-data": "_onResetData"
  }
};

function defenseSquadTarget(button) {
  const card = button?.closest?.(".fbls-defense-squad");
  const { holdingId, squadId, squadHash } = card?.dataset ?? {};
  const { holding } = findReadableHoldingEntry(SkyholdData.view(), holdingId);
  if (!holding || !squadId || !squadHash || !holdingPermissionContext(holding).canEditDefense) return null;
  return { holding, target: { holdingId, squadId, expectedSquadHash: squadHash }, card };
}

async function submitDefenseOperation(app, operation) {
  try {
    const result = await requestStorageOperation(operation);
    if (!result?.ok) {
      if (result?.message === DEFENSE_SQUAD_CHANGED) requestFocusAwareRender(app, { skipFocused: true });
      return ui.notifications.warn(result?.message ?? DEFENSE_SQUAD_CHANGED);
    }
    if (app.activeHoldingId === operation.holdingId) app.activeTab = "defense";
    app.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Defense operation failed", error);
    if (error.message === DEFENSE_SQUAD_CHANGED) requestFocusAwareRender(app, { skipFocused: true });
    ui.notifications.warn(error.message || "Не удалось сохранить действие с обороной.");
  }
}

export const GmEventDomain = {
async _onAddDefenseSquad(event) {
  event.preventDefault();
  event.stopPropagation();
  const holdingId = String(event.currentTarget?.closest?.("[data-defense-holding-id]")?.dataset.defenseHoldingId ?? "");
  const { holding } = findReadableHoldingEntry(SkyholdData.view(), holdingId);
  if (!holding || !holdingPermissionContext(holding).canEditDefense) return;
  await submitDefenseOperation(this, { holdingId, type: "addDefenseSquad" });
},

async _onDeleteDefenseSquad(event) {
  event.preventDefault();
  event.stopPropagation();
  const context = defenseSquadTarget(event.currentTarget);
  if (!context) return;
  const { holding, target } = context;
  const { row: squad } = resolveStorageRow(holding.gm?.defense?.squads, target.squadId);
  if (!squad || stableDataHash(squad) !== target.expectedSquadHash) {
    requestFocusAwareRender(this, { skipFocused: true });
    return ui.notifications.warn(DEFENSE_SQUAD_CHANGED);
  }
  if (!await this._confirmAction("Расформировать отряд", `Расформировать «${escapeHtml(squad.name || "отряд")}»? Назначения будут сняты, комплект вооружения вернётся на склад.`)) return;
  await submitDefenseOperation(this, { ...target, type: "disbandDefenseSquad" });
},

async _onAssignDefenseArmament(event) {
  event.preventDefault();
  event.stopPropagation();
  const context = defenseSquadTarget(event.currentTarget);
  const resourceId = String(context?.card.querySelector?.("[data-defense-armament-choice]")?.value ?? "");
  if (!context || !resourceId) return;
  await submitDefenseOperation(this, { ...context.target, type: "assignDefenseArmament", resourceId });
},

async _onUnassignDefenseArmament(event) {
  event.preventDefault();
  event.stopPropagation();
  const context = defenseSquadTarget(event.currentTarget);
  if (!context) return;
  await submitDefenseOperation(this, { ...context.target, type: "unassignDefenseArmament" });
},

async _onFillDefenseSquadBest(event) {
  event.preventDefault();
  event.stopPropagation();
  const context = defenseSquadTarget(event.currentTarget);
  if (!context) return;
  await submitDefenseOperation(this, { ...context.target, type: "fillDefenseSquad" });
},

async _onDefenseFieldChange(field, value) {
  const path = String(field.dataset.field ?? "");
  const key = path.match(/^holdings\.\d+\.gm\.defense\.(?:squads\.\d+\.)?(.+)$/)?.[1];
  if (!key) return;
  const context = defenseSquadTarget(field);
  if (path.includes(".squads.")) {
    if (!context) return;
    await submitDefenseOperation(this, { ...context.target, type: "editDefense", field: key, value });
    return;
  }
  const holdingId = String(field.closest("[data-defense-holding-id]")?.dataset.defenseHoldingId ?? "");
  const { holding } = findReadableHoldingEntry(SkyholdData.view(), holdingId);
  if (!holding || !holdingPermissionContext(holding).canEditDefense) return;
  const expectedValue = field.dataset.defenseExpected ?? field.defaultValue;
  await submitDefenseOperation(this, { holdingId, type: "editDefense", field: key, value, expectedValue });
},

async _onRollEventTable(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;

  const data = SkyholdData.get();
  const holding = data.holdings.find((item) => item.id === this.activeHoldingId);
  if (!holding) return;

  const kind = String(event.currentTarget?.dataset?.eventTableKind ?? "general");
  const result = rollEventForHolding(this, holding, kind);
  if (!result) {
    ui.notifications.warn("В этой таблице нет активных событий.");
    return;
  }
  const holdingName = holding.name || "Владение";

  await SkyholdData.updateHolding(holding.id, (freshHolding) => {
    if (!freshHolding.gm) freshHolding.gm = {};
    appendEventHistory(freshHolding, result);
    freshHolding.gm.lastRoll = {
      kind,
      tableId: String(result.tableId ?? kind),
      eventId: String(result.row?.id ?? ""),
      title: String(result.row?.title ?? result.tableTitle ?? "Событие"),
      tableTitle: result.tableTitle,
      result: `${result.roll}/${result.totalWeight}`,
      entry: eventEntryText(result),
      effects: clone(result.row?.effects ?? []),
      hasEffects: (result.row?.effects ?? []).some((effect) => Number(effect?.amount) !== 0),
      effectStatus: (result.row?.effects ?? []).length ? "pending" : "none",
      effectOperationId: "",
      scheduleId: "",
      createdAt: new Date().toISOString()
    };
  }, { reason: "gm:roll" });

  await createHoldingChatMessage(holding, {
    speaker: foundryChatSpeaker({ alias: holdingName }),
    content: `
      <div class="fbls-chat-card">
        <h3>${escapeHtml(result.tableTitle)}</h3>
        <p><strong>${escapeHtml(holding.name)}.</strong></p>
        ${eventResultHtml(result, { gmDetails: isGmOnlyEvent(result) })}
      </div>
    `
  }, eventChatOptions(result));
  this.requestRender();
},

async _postReputationEventRoll(holding) {
  if (!holding) return null;
  const worldData = (globalThis.game?.settings ? SkyholdData.view() : null) ?? this._contextData;
  const result = buildReputationEventRoll(this, holding, { data: worldData });
  if (!result.reputation) ui.notifications.warn("Репутация равна 0: проверка не даст внешних событий.");

  if (game.user?.isGM) {
    let droppedIds = [];
    await SkyholdData.updateHolding(holding.id, (freshHolding) => {
      if (!freshHolding.gm) freshHolding.gm = {};
      appendEventHistory(freshHolding, result.external.map((item) => item.event));
      if (result.arrivals?.groups?.length) {
        ({ droppedIds } = appendArrivalGroups(freshHolding, result.arrivals.groups));
      }
      freshHolding.gm.lastRoll = {
        kind: "reputation",
        title: "Проверка репутации",
        result: `${result.successes}/${result.reputation}`,
        entry: result.external.map((item) => eventEntryText(item.event)).join("; ") || "Внешних событий нет.",
        createdAt: new Date().toISOString()
      };
    }, { reason: "gm:roll-reputation-event" });
    if (droppedIds.length) {
      const droppedSet = new Set(droppedIds);
      result.arrivals.groups = result.arrivals.groups.filter((group) => !droppedSet.has(group.id));
      for (const item of result.external) {
        if (droppedSet.has(item.arrivalGroupId)) {
          item.newcomer = false;
          item.arrivalGroupId = "";
          item.arrivalBlockedReason = "Очередь прибывших заполнена (40): разберите ожидающие группы.";
        }
      }
      ui.notifications?.warn?.("Очередь прибывших заполнена (40): часть новых заявок не добавлена.");
    }
  }

  await createHoldingChatMessage(holding, {
    speaker: foundryChatSpeaker({ alias: holding.name || "Владение" }),
    content: `
      <div class="fbls-chat-card">
        <h3>Проверка репутации</h3>
        <p><strong>${escapeHtml(holding.name)}.</strong></p>
        ${reputationRollHtml(result)}
      </div>
    `
  }, { gmOnly: true });
  this.requestRender?.();
  return result;
},

_prepareTendayRandomEvents(holding, options = {}) {
  return prepareTendayRandomEvents(this, holding, options);
},

async _onResetData(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;

  const confirmed = await this._confirmAction("Сброс данных", "Сбросить все данные всех владений к стартовым значениям? Это нельзя отменить.");
  if (!confirmed) return;

  await SkyholdData.reset();
  this.activeHoldingId = null;
  this.activeTab = "overview";
  this.editingPersonId = null;
  this.requestRender();
}
};
