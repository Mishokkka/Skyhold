import { fleetAccountingSummary } from "../engines/ships/fleet-accounting.js";
import { quoteShipDeparture } from "../engines/ships/runtime.js";
import { attentionLabel, contractGuidance } from "../engines/ships/contracts.js";
import { getShipProfile, SHIP_PROFILES } from "../engines/ships/profiles.js";
import { buildShipWorldContext, canCombineMailWithFreight, quoteWorldShipReturn, quoteWorldShipHomeUpkeep, repriceWorldShipOffer, worldShipRelocationPorts, worldShipRemittanceChannels, worldShipTimeBreakdown } from "../engines/ships/world-market.js";
import { holdingPermissionContext } from "../data/holding-permissions.js";
import { canReadResident } from "../data/access-guard.js";
import { MAGNIFIQUE_CREW_VERSION } from "../data/magnifique-crew.js";
import { isMagnifiqueShip } from "../engines/ships/crew-roster.js";
import { hasResidentSettlementWork, isResidentAway, isResidentRestingOnShip, residentShipAssignment } from "../data/resident-presence.js";
import { shipCrewReadiness, shipWatchRiskReductionPercent } from "../engines/ships/crew-readiness.js";
import { captainRiskTerms } from "../engines/ships/contract-economics.js";
import { foreignPortRunway } from "./domains/ship-port-runway.js";
import { shipMoneySummary, shipOutingSummary } from "../engines/ships/summary.js";
import { gmShipClockBlockReason } from "../engines/ships/gm-override.js";
import { prepareShipManagementState, shipTransportState } from "./domains/ship-management-state.js";
import { prepareShipVoyagePresentation } from "./domains/ship-voyage-presentation.js";
import { prepareShipFinancePresentation } from "./domains/ship-finance-presentation.js";
import { buildShipRemittanceFormState, shipRemittanceFinances, shipRemittanceUnavailableReason } from "./domains/ship-remittance-preview.js";
import { shipPresentationTimelineQd } from "./domains/ship-command-availability.js";
import { shipRemovalBlocker } from "../engines/ships/removal.js";
import { formatShipMoney, formatShipMoneyHtml, shipGoldInput } from "../core/ship-gold.js";
import { shortestMarketRouteDistanceKm } from "../engines/market/logistics.js";
import { allResourceDefs } from "../core/resources.js";
import { clientCargoLifetime } from "../engines/ships/client-cargo.js";
import { createMarketVisibility } from "../data/market/visibility.js";
import { normalizeEventRegionOptions } from "../data/random-events.js";

const KIND_LABELS = Object.freeze({ freight: "Перевозка", commission: "Поручение", smuggling: "Контрабанда" });
const CONDITION_LABELS = Object.freeze({ ready: "Исправен", damaged: "Повреждён", maintenance: "Требуется обслуживание" });
const STYLE_HINTS = Object.freeze({
  cautious: "Дополнительные расходы на предосторожности: 30% базовой сметы; дорожное происшествие мягче на одну ступень.",
  normal: "Договорная плата и обычные расходы без поправки на подход.",
  bold: "Премия 25% только за успешное исполнение без задержки; тяжёлое происшествие добавит 25% базовой сметы к расходам."
});

function shipConditionLabel(condition) {
  return CONDITION_LABELS[String(condition ?? "")] ?? "Требуется обслуживание";
}

function resolveCargoLabel(contract, resourceLabels, fallback = "") {
  const explicit = String(contract?.cargo?.name ?? "").trim();
  if (explicit) return explicit;
  const resourceId = String(contract?.cargo?.resourceId ?? "").trim();
  if (resourceId) {
    const label = String(resourceLabels?.get?.(resourceId) ?? "").trim();
    if (label) return label;
  }
  if (contract?.kind === "commission") return "Пассажиры и почта";
  if (contract?.kind === "smuggling") return "Контрабандный груз";
  if (contract?.kind === "freight") return "Торговый груз";
  return String(fallback ?? "").trim() || "Груз";
}

function normalizedOfferTitle(offer, cargoTitle) {
  const raw = String(offer?.title ?? "").trim();
  const toLabel = offer?.to?.label ?? "порт";
  const pickupLabel = offer?.contract?.pickup?.label ?? "";
  if (raw && !raw.startsWith(":") && !raw.startsWith("→") && !raw.startsWith("—")) return raw;
  const head = offer?.contract?.kind === "smuggling" ? `Груз без декларации (${cargoTitle})` : cargoTitle;
  return `${head}${pickupLabel ? `: ${pickupLabel}` : ""} → ${toLabel}`;
}

function sameLocation(left, right) {
  return String(left?.kind ?? "") === String(right?.kind ?? "") && String(left?.id ?? "") === String(right?.id ?? "");
}

function preparedGuidance(contract) {
  return ["cautious", "normal", "bold"].map((style) => {
    const guidance = contractGuidance(contract, style);
    const riskLabel = guidance.incidentPressure <= 3 ? "низкий" : guidance.incidentPressure <= 6 ? "заметный" : guidance.incidentPressure <= 8 ? "высокий" : "крайний";
    const modern = contract.economics?.version === 1;
    const { boldRiskPercent, cautiousReductionPercent } = captainRiskTerms(contract.economics);
    const boldFactor = (boldRiskPercent / 100).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
    const taxNote = contract.economics?.cleanPassageBonusPercent != null ? " от платы без пошлин" : "";
    const hints = { cautious: `Риск происшествия ниже на ${cautiousReductionPercent}%. Расходы на предосторожности — ${formatShipMoney(contract.economics?.precautionCopper ?? 0)}.`,
      normal: "Договорная плата. Ремонт и содержание при задержке рассчитываются отдельно.",
      bold: `Риск происшествия выше в ${boldFactor} раза; премия ${contract.economics?.cleanPassageBonusPercent ?? 2}%${taxNote} за полное исполнение без задержек.` };
    return { ...guidance, riskLabel: modern ? `${(guidance.riskBps / 100).toLocaleString("ru-RU", { maximumFractionDigits: 2 })}%` : riskLabel,
      styleHint: modern ? hints[style] : STYLE_HINTS[style] };
  });
}

function worldOfferRow(offer, worldContext, resourceLabels = null) {
  const contract = offer?.contract ?? {};
  const quote = offer?.quote ?? {};
  const styles = offer?.contract ? preparedGuidance(contract) : [];
  const costs = quote.costs ?? {};
  const timing = worldShipTimeBreakdown(worldContext, offer);
  const durationDays = Number(quote.durationQd ?? 0) / 4;
  const cargoLifetimeQd = clientCargoLifetime(contract.cargo);
  const cargoFreshnessHint = cargoLifetimeQd && contract.cargo.ageAtQd != null
    ? `Срок годности: ${cargoLifetimeQd / 4} дн. с начала погрузки. При порче плата за груз не начисляется.` : "";
  const difficultyScore = Number(styles[1]?.incidentPressure ?? 0) + (contract.pickup ? 2 : 0)
    + (durationDays >= 20 ? 2 : durationDays >= 10 ? 1 : 0);
  const difficultyLabel = difficultyScore >= 7 ? "Опасный" : difficultyScore >= 4 ? "Сложный" : "Обычный";
  const approachKm = contract.pickup
    ? shortestMarketRouteDistanceKm(offer.from.regionId, contract.pickup.regionId, worldContext.regions, { mode: "airship" }) : 0;
  const totalCostCopper = Number(costs.totalCopper ?? quote.operatingCopper ?? 0);
  const rewardCopper = Number(quote.rewardCopper ?? contract.rewardCopper ?? 0);
  const profitCopper = rewardCopper - totalCostCopper;
  const isProfitable = profitCopper > 0;
  const isLoss = profitCopper < 0;
  const profitLabel = isLoss ? "Убыль" : isProfitable ? "Прибыль" : "В ноль";
  const cargoTitle = resolveCargoLabel(contract, resourceLabels, KIND_LABELS[contract.kind] ?? "Заказ");
  const recommendedBudgetCopper = Number(quote.recommendedBudgetCopper ?? styles[1]?.suggestedBudgetCopper ?? quote.operatingCopper ?? 0);
  const returnReserveCopper = Number(quote.returnReserveCopper ?? 0);
  const idleReserveCopper = Number(quote.idleReserveCopper ?? 0);
  const outcomeReserveCopper = Math.max(0, recommendedBudgetCopper - totalCostCopper - returnReserveCopper - idleReserveCopper);
  const premiumLabel = contract.economics?.cautiousReductionPercent == null ? "за особую услугу"
    : contract.kind === "smuggling" ? "за стоимость скрытого груза и внимание властей"
      : contract.kind === "commission" ? "за почту и пассажиров" : "за объём и класс судна";
  const recommendedReserveCopper = Math.max(0, recommendedBudgetCopper - totalCostCopper);
  return {
    ...offer,
    feeHint: contract.economics?.version === 1
      ? `Плата по рыночному тарифу. Пустой подлёт и возврат домой не оплачиваются. Пошлины и обработка включены. Доплата ${premiumLabel}: ${formatShipMoney(contract.economics.specialPremiumCopper)}; за риск: ${formatShipMoney(contract.economics.riskPremiumCopper)}. ${contract.kind === "smuggling" ? "При срыве сделки плата может быть утрачена." : `При отмене заказчиком: ${contract.kind === "commission" ? 50 : 75}% платы до последствий перевозки.`}`
      : "Плата сохранена по прежним условиям предложения. Дорогая фактическая команда не повышает плату; подход капитана и события меняют итог.",
    title: normalizedOfferTitle(offer, cargoTitle),
    cargoTitle,
    destination: offer?.to?.label ?? "—", kindLabel: KIND_LABELS[contract.kind] ?? "Заказ",
    attention: contract.attention ?? { level: 0, label: attentionLabel(0) },
    durationDays, difficultyLabel, cargoFreshnessHint,
    approachKm, deliveryKm: Math.max(0, Number(quote.distanceKm ?? 0) - Number(approachKm ?? 0)),
    difficultyHint: `Сложность объединяет риск происшествия, длительность рейса${contract.pickup ? " и подход к чужому порту погрузки" : ""}. ${contract.economics?.version === 1
      ? "Риск растёт со временем в пути и опасностью регионов." : "Длительность влияет на расходы; риск определяется прежними условиями договора."}`,
    timing: {
      flightDays: timing.flightQd / 4,
      loadingDays: timing.loadingQd / 4,
      unloadingDays: timing.unloadingQd / 4,
      portDays: (timing.loadingQd + timing.unloadingQd) / 4
    },
    rewardCopper,
    profitCopper,
    withReturnCopper: profitCopper - returnReserveCopper,
    isProfitable,
    isLoss,
    profitLabel,
    recommendedBudgetCopper,
    recommendedReserveCopper,
    returnReserveCopper,
    idleReserveCopper,
    idleUpkeepCopperPerDay: Number(quote.idleUpkeepCopperPerDay ?? 0),
    pickupLabel: contract.pickup?.label || offer?.from?.label || "—",
    departureLabel: offer?.from?.label || "—",
    outcomeReserveCopper,
    recommendedBudgetGoldInput: shipGoldInput(Number(quote.recommendedBudgetCopper ?? 0)),
    costs: {
      foodCopper: Number(costs.foodCopper ?? 0), crewCopper: Number(costs.crewCopper ?? 0),
      upkeepCopper: Number(costs.upkeepCopper ?? 0), handlingCopper: Number(costs.handlingCopper ?? 0),
      taxCopper: Number(costs.taxCopper ?? 0), totalCopper: totalCostCopper
    }, styles, normalGuidance: styles[1]
  };
}

function legacyOfferRow(offer) {
  const styles = preparedGuidance(offer);
  return { ...offer, durationDays: Number(offer.durationQd ?? 0) / 4, styles, normalGuidance: styles[1] };
}

function crewOptions(holding, ship) {
  const selected = new Set((ship.crewResidentIds ?? []).map(String));
  const assignedElsewhere = new Set((holding.special?.ships?.list ?? [])
    .filter((row) => String(row?.id ?? "") !== String(ship.id ?? ""))
    .flatMap((row) => (row?.crewResidentIds ?? []).map(String)));
  return (holding.people?.list ?? []).filter((person) => person && (!person.dead || selected.has(String(person.id)))).map((person) => {
    const assignment = person.shipAssignment;
    const occupied = assignedElsewhere.has(String(person.id))
      || Boolean(assignment?.away && String(assignment.shipId ?? "") !== String(ship.id));
    const dead = Boolean(person.dead);
    const injured = !dead && Number(person.injuredDays ?? 0) > 0;
    const isSelected = selected.has(String(person.id));
    return {
      id: String(person.id ?? ""), label: String(person.name || "Без имени"),
      selected: isSelected, disabled: !isSelected && (occupied || dead),
      selectedLabel: isSelected ? "Убрать из команды" : "Добавить в команду",
      statusLabel: occupied ? "Приписан к другому кораблю" : dead ? "Погиб" : injured ? `Ранен · ${person.injuredDays} дн.` : "Доступен",
      searchText: [person.name, person.shipCrewRank, person.shipCrewRole, occupied ? "другой корабль" : "", dead ? "погиб" : "", injured ? "ранен" : ""]
        .filter(Boolean).join(" ").toLocaleLowerCase("ru")
    };
  }).filter((row) => row.id).sort((left, right) => Number(right.selected) - Number(left.selected)
    || left.label.localeCompare(right.label, "ru"));
}

function shipAttention(ship, ports = []) {
  return Object.entries(ship.attentionByDirection ?? {}).map(([directionKey, entry]) => {
    const rawLevel = entry && typeof entry === "object" ? entry.level : entry;
    const level = Number.isSafeInteger(rawLevel) ? Math.max(0, Math.min(10, rawLevel)) : 0;
    const portId = directionKey.startsWith("port:") ? directionKey.slice(5) : "";
    const direction = portId ? ports.find((port) => String(port.id) === portId)?.label || "Неизвестный порт"
      : directionKey.replace(/^destination:/, "");
    return { directionKey, direction, level, label: attentionLabel(level) };
  });
}

function crewRoster(holding, ship, viewer) {
  const people = new Map((holding.people?.list ?? []).map((person) => [String(person.id), person]));
  return (ship.crewResidentIds ?? []).flatMap((id) => {
    const person = people.get(String(id));
    if (!viewer.isGM && !canReadResident(person, viewer)) return [];
    if (!person) return { id, name: "Житель удалён", duty: "", status: "Требуется уточнить состав" };
    const name = String(person.name || "Без имени");
    const rank = String(person.shipCrewRank ?? "").trim();
    return {
      id: String(id), name: rank && !name.startsWith(`${rank} `) ? `${rank} ${name}` : name,
      canOpenResident: !person.dead,
      duty: String(person.shipCrewRole || "Обязанности не указаны"),
      status: person.dead ? "Погиб"
        : Number(person.injuredDays ?? 0) > 0 ? `Ранен · ${person.injuredDays} дн.`
          : isResidentAway(person) ? "В рейсе"
            : isResidentRestingOnShip(person, holding) ? "Отдыхает на борту"
              : residentShipAssignment(person)?.shoreDuty === true || hasResidentSettlementWork(person, holding) ? "Работает в поселении"
                : "В поселении"
    };
  });
}

function visibleCommanderName(holding, ship, viewer) {
  const people = holding.people?.list ?? [];
  const commanderId = String(ship.commanderResidentId ?? "").trim();
  const commander = commanderId && people.find((person) => String(person.id) === commanderId);
  if (commander) return canReadResident(commander, viewer) ? String(commander.name ?? "") : "";

  const hiddenCommander = ship.commanderName && people.some((person) => person.name === ship.commanderName && !canReadResident(person, viewer));
  return hiddenCommander ? "" : ship.commanderName;
}

function shipRosterFields(ship, viewer) {
  if (viewer.isGM) return ship;
  const { crewResidentIds: _crewIds, commanderResidentId: _commanderId, coCommanderResidentIds: _coCommanderIds,
    crewRefs: _crewRefs, commanderRef: _commanderRef, coCommanderRefs: _coCommanderRefs, ...publicFields } = ship;
  return publicFields;
}

function visibleWorldOfferLocations(ships, period) {
  const shipById = new Map((ships.list ?? []).filter((ship) => ship?.navigationMode === "world").map((ship) => [String(ship.id), ship]));
  const ids = new Set();
  for (const ship of shipById.values()) {
    if (ship.location?.kind === "market" && ship.location.id) ids.add(String(ship.location.id));
  }
  for (const offer of ships.offers ?? []) {
    if (offer?.mode !== "world" || offer?.consumedBy || String(offer?.period) !== String(period)) continue;
    const ship = shipById.get(String(offer.shipId));
    if (!ship || !sameLocation(offer.from, ship.location)) continue;
    if (offer.to?.kind === "market" && offer.to.id) ids.add(String(offer.to.id));
  }
  return { shipById, ids };
}

function periodForHolding(holding) {
  return Math.floor(Math.max(0, Number(holding.gm?.calendaria?.lastQd ?? 0)) / 40);
}

export function currentOffersForShip(ships, ship, period) {
  return (ships.offers ?? []).filter((offer) => String(offer?.period) === String(period)
    && !offer?.consumedBy && String(offer?.shipId ?? "") === String(ship?.id ?? "")
    && (ship.navigationMode !== "world" || (offer.mode === "world" && sameLocation(offer.from, ship.location)))
    && (ship.navigationMode === "world" || offer.mode !== "world"));
}

function overviewShipRow(holding, ship, index, { permissions, period, data, visibility }) {
  const isWorld = ship.navigationMode === "world";
  const inTransit = Boolean(ship.activeVoyage || shipTransportState(holding, ship).inTransit);
  const awaitingOutcome = inTransit && ship.activeVoyage?.awaitingOutcome === true;
  const atHome = isWorld && ship.location?.kind === "home" && !inTransit;
  const readiness = isWorld ? shipCrewReadiness(holding, ship, { catalog: data?.catalog, isGM: permissions.isGM }) : null;
  let profile = null;
  try { profile = isWorld ? getShipProfile(ship.profileId) : null; } catch (_error) { profile = null; }
  const shipQd = isWorld ? shipPresentationTimelineQd(holding, ship) : Number(holding.gm?.calendaria?.lastQd ?? 0);
  const offers = currentOffersForShip(holding.special?.ships ?? {}, ship, isWorld ? Math.floor(shipQd / 40) : period);
  const moneySummary = isWorld
    ? shipMoneySummary(holding, ship, { clockQd: shipQd })
    : null;
  const management = isWorld ? prepareShipManagementState(holding, ship, { permissions, readiness, money: moneySummary, offers }) : null;
  return {
    id: ship.id,
    name: ship.name,
    commanderName: visibleCommanderName(holding, ship, permissions),
    index,
    isWorld,
    isLegacy: !isWorld,
    inTransit,
    atHome,
    statusLabel: management?.statusLabel ?? (awaitingOutcome ? "Ожидает итога" : inTransit ? "В пути" : ship.status === "away" ? "В рейсе" : "В поселении"),
    conditionLabel: shipConditionLabel(ship.condition),
    isConditionWarning: ship.condition !== "ready",
    locationLabel: ship.location?.kind === "transit" && visibility.routeHidden(ship.activeVoyage?.quote) ? "В пути"
      : visibility.pointLabel(ship.location, atHome ? holding.name : inTransit ? "В пути" : "—"),
    profileLabel: profile?.label ?? ship.profileId ?? "Прежний ручной расчёт",
    remainingDays: Number(ship.activeVoyage?.remainingQd ?? 0) / 4,
    readiness,
    linkedCrewCount: readiness?.linkedCount ?? Number(ship.crewResidentIds?.length ?? 0),
    totalCrewCount: readiness?.totalCount ?? Number(ship.crewTarget ?? ship.crewRefs?.length ?? 0),
    abstractCrewCount: readiness?.abstractCount ?? 0,
    moneySummary,
    obligationsHtml: moneySummary?.calculationValid && moneySummary.obligationsCopper > 0
      ? formatShipMoneyHtml(moneySummary.obligationsCopper) : "",
    walletText: formatShipMoney(ship.onboardCopper ?? 0),
    walletHtml: formatShipMoneyHtml(ship.onboardCopper ?? 0),
    nextAction: isWorld ? management.nextAction
      : ship.activeVoyage ? (awaitingOutcome ? "Подвести итог рейса" : "Дождаться возвращения") : "Открыть управление кораблём",
    permissionReason: management?.permissionReason ?? "",
    canOpen: permissions.canView
  };
}

function formattedFleetAccounting(holding) {
  const raw = fleetAccountingSummary(holding);
  return {
    ...raw,
    netText: formatShipMoney(raw.netCopper),
    incomeText: formatShipMoney(raw.incomeCopper),
    expenseText: formatShipMoney(raw.expenseCopper),
    homeIdleText: formatShipMoney(raw.homeIdleCopper),
    portIdleText: formatShipMoney(raw.portIdleCopper),
    netHtml: formatShipMoneyHtml(raw.netCopper, { signed: true }),
    incomeHtml: formatShipMoneyHtml(raw.incomeCopper),
    expenseHtml: formatShipMoneyHtml(raw.expenseCopper),
    homeIdleHtml: formatShipMoneyHtml(raw.homeIdleCopper),
    portIdleHtml: formatShipMoneyHtml(raw.portIdleCopper)
  };
}

export function prepareShipsContext(holding, { revision = 0, data = null } = {}) {
  const permissions = holdingPermissionContext(holding);
  const visibility = createMarketVisibility(data, { isGM: permissions.isGM });
  const ships = holding.special?.ships ?? {};
  const period = periodForHolding(holding);
  const rows = (ships.list ?? []).map((ship, index) => overviewShipRow(holding, ship, index, { permissions, period, data, visibility }));
  return {
    revision,
    period,
    detailMode: false,
    profiles: SHIP_PROFILES,
    canCreateProfile: permissions.isGM,
    canGenerateOffers: permissions.isGM && rows.some((row) => row.isLegacy)
      && (ships.offerPeriod === null || ships.offerPeriod === undefined || ships.offerPeriod === "" || Number(ships.offerPeriod) < period),
    fleetAccounting: formattedFleetAccounting(holding),
    offersGenerated: String(ships.offerPeriod) === String(period),
    worldIssues: [],
    rows,
    history: []
  };
}

export function prepareShipWindowContext(holding, { revision = 0, data = null, shipId = "" } = {}) {
  const permissions = holdingPermissionContext(holding);
  const visibility = createMarketVisibility(data, { isGM: permissions.isGM });
  const ships = holding.special?.ships ?? {};
  const allResources = allResourceDefs({ catalogRows: data?.catalog?.resources ?? [] });
  const resourceLoads = new Map(allResources.map((resource) => [resource.id, resource.loadPoints]));
  const resourceLabels = new Map(allResources.map((resource) => [String(resource.id), String(resource.label || resource.id)]));
  const selectedShips = (ships.list ?? []).filter((ship) => String(ship?.id ?? "") === String(shipId ?? ""));
  const settlementQd = Number(holding.gm?.calendaria?.lastQd ?? 0);
  const shipQd = selectedShips[0]?.navigationMode === "world" ? shipPresentationTimelineQd(holding, selectedShips[0]) : settlementQd;
  const period = Math.floor(Math.max(0, shipQd) / 40);
  let worldContext = { ports: [], home: null, issues: [] };
  const worldLocations = visibleWorldOfferLocations({ ...ships, list: selectedShips }, period);
  if (data && worldLocations.shipById.size > 0) {
    try { worldContext = buildShipWorldContext(data, holding, { offerLocationIds: worldLocations.ids }); }
    catch (error) { worldContext = { ports: [], home: null, issues: [error.message] }; }
  }
  const offersByShip = new Map();
  const offerErrorsByShip = new Map();
  for (const offer of ships.offers ?? []) {
    if (String(offer?.period) !== String(period) || offer?.consumedBy) continue;
    const ship = selectedShips.find((row) => row.id === offer.shipId);
    if (!ship) continue;
    if (ship.orderBundle || ship.transportOrderId) continue;
    if (ship.navigationMode === "world" && (offer.mode !== "world" || !sameLocation(offer.from, ship.location))) continue;
    if (ship.navigationMode !== "world" && offer.mode === "world") continue;
    try {
      const currentOffer = offer.mode === "world" && data
        ? repriceWorldShipOffer(data, holding, ship, offer, { context: worldContext })
        : offer;
      const row = offer.mode === "world" ? worldOfferRow(currentOffer, worldContext, resourceLabels) : legacyOfferRow(currentOffer);
      const rows = offersByShip.get(offer.shipId) ?? [];
      rows.push(row);
      offersByShip.set(offer.shipId, rows);
    } catch (error) {
      offerErrorsByShip.set(offer.shipId, error.message || "Предложение больше нельзя рассчитать.");
    }
  }

  const rows = selectedShips.map((ship) => {
    const index = (ships.list ?? []).findIndex((row) => String(row?.id ?? "") === String(ship.id ?? ""));
    const isWorld = ship.navigationMode === "world";
    const isLegacy = !isWorld;
    const transport = shipTransportState(holding, ship);
    const inTransit = Boolean(ship.activeVoyage || transport.inTransit);
    const awaitingOutcome = inTransit && ship.activeVoyage?.awaitingOutcome === true;
    const outcome = inTransit && ship.activeVoyage?.outcome
      ? { ...ship.activeVoyage.outcome, delayDays: Number(ship.activeVoyage.outcome.delayQd ?? 0) / 4 } : null;
    const shortageCopper = awaitingOutcome && outcome ? Math.max(0, Number(outcome.expenseCopper ?? 0) - Number(ship.onboardCopper ?? 0)) : 0;
    const atHome = isWorld && ship.location?.kind === "home" && !inTransit;
    const ownSale = (holding.special?.market?.outbound?.orders ?? []).find((order) => order.ownShipId === ship.id
      && !["delivered", "lost", "cancelled"].includes(order.status)) ?? null;
    const atForeignPort = isWorld && ship.location?.kind === "market" && !inTransit && !ship.orderBundle && !ownSale && !transport.busy;
    const readiness = isWorld ? shipCrewReadiness(holding, ship, { catalog: data?.catalog, isGM: permissions.isGM }) : null;
    let profile = null;
    try { profile = isWorld ? getShipProfile(ship.profileId) : null; } catch (_error) { profile = null; }
    let returnOffer = null;
    let returnError = "";
    if (data && atForeignPort) {
      try { returnOffer = worldOfferRow(quoteWorldShipReturn(data, holding, ship, { context: worldContext }), worldContext, resourceLabels); }
      catch (error) { returnError = visibility.pointHidden(ship.location?.regionId) && !permissions.isGM
        ? "Не удалось рассчитать возвращение из скрытого порта. Проверьте маршрут с ГМом." : error.message; }
    }
    let quote = null;
    let quoteError = "";
    if (isLegacy && ship.status === "docked") {
      try { quote = quoteShipDeparture(ship); } catch (error) { quoteError = error.message; }
    }
    const options = permissions.isGM ? crewOptions(holding, ship) : [];
    const magnifiqueRosterVersion = Number(ship.magnifiqueCrewRoster?.version ?? 0);
    const offerLockKey = `${ship.id}|${ship.location?.kind ?? ""}:${ship.location?.id ?? ""}|${period}`;
    const worldOffersGenerated = Boolean(ships.worldOfferLocks?.[offerLockKey]);
    const moneySummary = isWorld ? shipMoneySummary(holding, ship, { returnOffer, clockQd: shipQd }) : null;
    const watchReductionPercent = Math.round(shipWatchRiskReductionPercent(ship, readiness?.readyCount ?? 0));
    const rawOffers = offersByShip.get(ship.id) ?? [];
    const availableOffers = rawOffers.map((row) => {
      let next = row;
      if (atHome && moneySummary?.calculationValid) {
        const soloBudget = Math.max(row.recommendedBudgetCopper,
          (row.normalGuidance?.suggestedBudgetCopper ?? 0) + row.returnReserveCopper + row.idleReserveCopper);
        next = { ...row, showWithdrawal: true,
          withdrawalCopper: Math.max(0, soloBudget + moneySummary.portDebtCopper - moneySummary.walletCopper) };
      }
      if (watchReductionPercent > 0 && row.contract?.economics?.cautiousReductionPercent != null) {
        next = { ...next, difficultyHint: `${next.difficultyHint} Усиленная вахта (${readiness.readyCount} чел.) снижает базовый риск на ${watchReductionPercent}%.` };
      }
      if (data && isWorld && row.contract?.kind === "commission") {
        const companion = rawOffers.find(candidate => canCombineMailWithFreight(data, holding, ship, candidate, row, { context: worldContext }));
        if (companion) {
          next = {
            ...next,
            isCompanion: true,
            companionHint: `Попутно к фрахту («${companion.cargoTitle}»): в связке добавит ${formatShipMoney(row.rewardCopper)} выручки без лишнего перелёта.`
          };
        }
      }
      return next;
    });
    const management = isWorld ? prepareShipManagementState(holding, ship, { permissions, readiness, money: moneySummary, offers: availableOffers, returnOffer }) : null;
    const relocationPorts = isWorld && !inTransit && !ship.orderBundle && !ownSale && !transport.busy
      ? worldShipRelocationPorts(worldContext, ship) : [];
    const bundle = ship.orderBundle;
    const presentedStop = stop => stop ? { ...stop, point: { ...stop.point, label: visibility.pointLabel(stop.point) } } : null;
    const bundleCurrentStop = presentedStop(bundle?.stops?.[bundle.nextStopIndex - 1]);
    const bundleNextStop = presentedStop(bundle?.stops?.[bundle.nextStopIndex]);
    const outingReport = isWorld ? shipOutingSummary(ship, { clockQd: shipQd, obligationsCopper: moneySummary.obligationsCopper }) : null;
    let homeUpkeepCopperPerDay = ship.homeUpkeepEnabled === false ? 0 : ship.homeUpkeepCopperPerDay;
    if (data && atHome && worldContext.home) {
      try { homeUpkeepCopperPerDay = quoteWorldShipHomeUpkeep(data, holding, ship, { context: worldContext }).homeUpkeepCopperPerDay; }
      catch (_error) { /* Keep the last configured rate when the catalog is unavailable. */ }
    }
    let homeIdleRunwayText = "";
    let homeIdleRunwayTooltip = "";
    if (atHome && ship.homeUpkeepEnabled !== false && homeUpkeepCopperPerDay > 0 && moneySummary?.calculationValid) {
      const portDebtCopper = Math.max(0, Number(moneySummary.portDebtCopper ?? 0));
      const walletRaw = Math.max(0, Number(moneySummary.walletCopper ?? ship.onboardCopper ?? 0));
      const settlementRaw = Math.max(0, Number(moneySummary.settlementCopper ?? holding.storage?.moneyCopper ?? 0));
      const debtFromWallet = Math.min(walletRaw, portDebtCopper);
      const walletCopper = walletRaw - debtFromWallet;
      const settlementCopper = Math.max(0, settlementRaw - (portDebtCopper - debtFromWallet));
      const walletDays = Math.floor(walletCopper / homeUpkeepCopperPerDay);
      const totalDays = Math.floor((walletCopper + settlementCopper) / homeUpkeepCopperPerDay);
      homeIdleRunwayText = walletCopper > 0
        ? `~${walletDays} дн. с борта`
        : totalDays > 0
          ? `борт пуст · ~${totalDays} дн. из казны`
          : "нет средств на простой";
      homeIdleRunwayTooltip = walletCopper > 0
        ? `Бортового кошелька хватит примерно на ${walletDays} дн. простоя; вместе с казной дома — примерно на ${totalDays} дн.`
        : totalDays > 0
          ? `Бортовой кошелёк пуст; казны дома хватит примерно на ${totalDays} дн. простоя.`
          : "Ни на борту, ни в казне дома сейчас нет средств на простой корабля.";
    }
    const gmControl = permissions.isGM && isWorld ? (() => {
      const openPortIds = new Set((worldContext.ports ?? []).map((port) => String(port.regionId)));
      const regions = normalizeEventRegionOptions(data?.catalog?.eventRegions ?? [], { fallback: false });
      const currentValue = ship.location?.kind === "home"
        ? `home:${holding.id}`
        : ship.location?.kind === "market" ? `market:${ship.location.regionId || ship.location.id}` : "";
      const destinations = [
        { value: `home:${holding.id}`, label: `Домой · ${holding.name || "Поселение"}`, selected: currentValue === `home:${holding.id}` },
        ...regions
          .map((region) => {
            const value = `market:${region.value}`;
            const tag = openPortIds.has(String(region.value)) ? "" : " (вне открытых портов)";
            return { value, label: `${region.label || region.value}${tag}`, selected: currentValue === value };
          })
          .sort((left, right) => left.label.localeCompare(right.label, "ru"))
      ];
      const condition = String(ship.condition ?? "ready");
      const clockBlockedReason = gmShipClockBlockReason(ship, settlementQd);
      const canChangeVoyage = !clockBlockedReason && !transport.busy && !ownSale;
      return {
        canMove: canChangeVoyage,
        moveBlockedReason: clockBlockedReason || (transport.busy ? "Корабль занят перевозкой; сначала завершите или отмените её в окне перевозок."
          : ownSale ? "У корабля есть активная продажа собственного товара во «Внешнем рынке»." : ""),
        destinations,
        conditionOptions: [
          { value: "ready", label: "Исправен", selected: condition === "ready" },
          { value: "damaged", label: "Повреждён", selected: condition === "damaged" },
          { value: "maintenance", label: "На обслуживании", selected: condition !== "ready" && condition !== "damaged" }
        ],
        canArrive: Boolean(canChangeVoyage && ((ship.activeVoyage && !ship.activeVoyage.awaitingOutcome)
          || ship.orderBundle?.status === "final-delay"
          || (ship.orderBundle?.delayUntilQd != null && ship.orderBundle.delayUntilQd > settlementQd))),
        canCancelVoyage: Boolean(canChangeVoyage && (ship.activeVoyage || ship.orderBundle)),
        canClearBills: Boolean(Number(moneySummary?.portDebtCopper ?? 0) > 0 || Number(ship.pendingPortBillCopper ?? 0) > 0),
        canSyncClock: !clockBlockedReason && shipQd !== settlementQd,
        walletGoldInput: shipGoldInput(ship.onboardCopper ?? 0),
        timelineDays: shipQd / 4,
        settlementDays: settlementQd / 4
      };
    })() : null;
    const activeCargoTitle = ship.activeVoyage?.quote?.contract
      ? resolveCargoLabel(ship.activeVoyage.quote.contract, resourceLabels) : "";
    const rawRemittanceChannels = isWorld && data && !transport.busy && !management.commands.clockBlocked
      ? worldShipRemittanceChannels(data, holding, ship, { context: worldContext, isGM: permissions.isGM }) : [];
    const canRemitHome = Boolean(permissions.canManageShips && rawRemittanceChannels.some((row) => row.available));
    let finances;
    if (canRemitHome && moneySummary?.calculationValid) {
      try { finances = shipRemittanceFinances(holding, ship, returnOffer); }
      catch (_error) { finances = { moneySummary: { calculationValid: false } }; }
    }
    const remittanceForm = canRemitHome
      ? buildShipRemittanceFormState({
        channels: rawRemittanceChannels,
        moneySummary: finances?.moneySummary ?? moneySummary,
        portDebtCopper: finances?.immediateDebtCopper,
        onboardCopper: ship.onboardCopper ?? 0
      })
      : null;
    const remittanceChannels = remittanceForm?.channels ?? rawRemittanceChannels;
    const remittanceUnavailableReason = shipRemittanceUnavailableReason({
      isWorld, atHome, canRemitHome, permissions, transport, management, ship
    });
    const pendingRemittances = (ship.remittances ?? [])
      .filter((row) => row?.status === "in-transit")
      .map((row) => ({
        id: row.id,
        channelLabel: row.channelLabel || (row.channel === "bank" ? "Банковский перевод" : "Посыльный"),
        fromLabel: visibility.pointLabel(row.from, "Чужой порт"),
        amountCopper: Number(row.amountCopper ?? 0),
        feeCopper: Number(row.feeCopper ?? 0),
        remainingDays: Math.max(0, Number(row.arrivalQd ?? 0) - settlementQd) / 4
      }));
    return {
      ...shipRosterFields(ship, permissions), commanderName: visibleCommanderName(holding, ship, permissions),
      index, isWorld, isLegacy, inTransit, away: ship.status === "away",
      homeUpkeepCopperPerDay,
      homeUpkeepEnabled: ship.homeUpkeepEnabled !== false,
      homeIdleRunwayText,
      foreignPortRunwayText: atForeignPort ? foreignPortRunway(ship, moneySummary) : "",
      foreignPortRunwayWarning: Boolean(atForeignPort && moneySummary?.calculationValid
        && Number(ship.portBilling?.dailyCopper ?? 0) > 0
        && (moneySummary.walletCopper - moneySummary.portDebtCopper) < Number(ship.portBilling.dailyCopper) * 10),
      homeIdleRunwayTooltip,
      atHome, atForeignPort, locationLabel: ship.location?.kind === "transit" && visibility.routeHidden(ship.activeVoyage?.quote) ? "В пути"
        : visibility.pointLabel(ship.location, (atHome ? worldContext.home?.label : "В пути") || "—"),
      profileLabel: profile?.label ?? ship.profileId ?? "—", linkedCrewCount: readiness?.linkedCount ?? 0,
      abstractCrewCount: readiness?.abstractCount ?? 0, totalCrewCount: readiness?.totalCount ?? 0,
      readiness, moneySummary,
      ...management,
      timelineQd: shipQd, settlementQd, catchUpDays: Math.max(0, settlementQd - shipQd) / 4,
      walletText: formatShipMoney(ship.onboardCopper ?? 0),
      walletHtml: formatShipMoneyHtml(ship.onboardCopper ?? 0),
      activeCargoTitle,
      gmControl,
      ownSale: ownSale ? { ...ownSale, marketLabel: visibility.marketLabel(ownSale) } : null,
      ownSaleCargoText: (ownSale?.cargo ?? []).map((row) => `${row.name || row.resourceId} ×${row.qty}`).slice(0, 5).join(" · "),
      ownSaleRemainingDays: Number(ownSale?.remainingQd ?? 0) / 4,
      ownSaleNeedsResolution: ownSale?.status === "needsResolution",
      voyagePresentation: prepareShipVoyagePresentation(holding, ship, { ownSale, visibility }),
      hasBundle: Boolean(bundle), bundleCurrentStop, bundleNextStop,
      bundleOrders: (bundle?.orders ?? []).map((order) => {
        const cargoName = resolveCargoLabel(order.offer.contract, resourceLabels, order.offer.title);
        return {
          offerId: order.offerId,
          title: visibility.routeHidden(order.offer) ? "Заказ по скрытому маршруту" : normalizedOfferTitle(order.offer, cargoName),
          destination: visibility.pointLabel(order.offer.to),
          pickupLabel: visibility.pointLabel(order.offer.contract?.pickup ?? order.offer.from),
          cargoName,
          stateLabel: order.state === "delivered" ? "Доставлен" : order.outcome && !order.outcomeApplied ? "Исход сохранён · ждёт оплаты" : order.state === "loaded" ? "На борту" : "Ожидает погрузки",
          loadPoints: order.offer.contract?.cargo?.loadPoints ?? 0, rewardCopper: order.offer.contract?.rewardCopper ?? 0,
          outcome: order.outcome
        };
      }),
      canResolveBundle: Boolean(management?.commands.resolveBundle?.allowed),
      canContinueBundle: Boolean(management?.commands.continueBundle?.allowed),
      bundleDelayDays: Math.max(0, Number(bundle?.delayUntilQd ?? 0) - Number(holding.gm?.calendaria?.lastQd ?? 0)) / 4,
      outingReport,
      financePresentation: isWorld ? prepareShipFinancePresentation(holding, ship, { money: moneySummary, outingReport, ownSale, data, isGM: permissions.isGM }) : null,
      nextAction: management?.nextAction ?? "",
      statusLabel: management?.statusLabel ?? (ship.status === "away" ? "В рейсе" : "В поселении"),
      conditionLabel: shipConditionLabel(ship.condition),
      isConditionWarning: ship.condition !== "ready",
      occupiedLoadPoints: ownSale ? (ownSale.dispatchStatus === "booked" ? 0 : (ownSale.cargo ?? []).reduce((sum, row) => sum + Number(row.qty || 0)
        * Number(resourceLoads.get(row.resourceId) ?? 0), 0))
        : bundle ? bundle.orders.reduce((sum, order) => sum + (order.state === "loaded" ? Number(order.offer.contract?.cargo?.loadPoints ?? 0) : 0), 0)
        : Number(ship.activeVoyage?.quote?.contract?.cargo?.loadPoints ?? 0),
      crewOptions: options, hasCrewOptions: options.length > 0,
      crewRoster: crewRoster(holding, ship, permissions),
      canEditPlan: permissions.isGM && !inTransit && !bundle && !ownSale && !transport.busy,
      canAdopt: permissions.isGM && isLegacy && ship.status === "docked" && !ship.activeVoyage,
      canConfigureCrew: permissions.isGM && atHome && !transport.busy,
      canDelete: permissions.isGM && !ownSale && !shipRemovalBlocker(holding, ship),
      deleteReason: ownSale ? "Дождитесь исхода продажи собственного товара" : shipRemovalBlocker(holding, ship) || "Удалить корабль; жители и их работа сохранятся",
      canInstallMagnifiqueCrew: permissions.isGM && atHome && !transport.busy && isMagnifiqueShip(ship)
        && magnifiqueRosterVersion < MAGNIFIQUE_CREW_VERSION,
      magnifiqueCrewInstalled: isMagnifiqueShip(ship) && magnifiqueRosterVersion >= MAGNIFIQUE_CREW_VERSION,
      canAdjust: isWorld ? (!transport.busy && !management.commands.clockBlocked && (atHome
        ? permissions.canManageShips && ship.status === "docked" && !bundle && !ownSale
        : permissions.isGM && ship.status === "away" && Boolean(inTransit || ship.location?.kind === "market")))
        : permissions.isGM && ship.status === "away",
      canRemitHome,
      remittanceChannels,
      remittanceForm,
      remittanceUnavailableReason,
      pendingRemittances,
      canDepart: Boolean(permissions.canManageShips && isLegacy && ship.status === "docked" && ship.condition === "ready" && quote && !ship.activeVoyage),
      canDepartOffer: Boolean(permissions.canManageShips && !transport.busy && !inTransit && !bundle && !ownSale && ship.condition === "ready" && (!isWorld || readiness.ready)),
      canDepartBundle: Boolean(permissions.canManageShips && isWorld && !transport.busy && !inTransit && !bundle && !ownSale
        && ship.condition === "ready" && readiness.ready && availableOffers.length >= 2),
      canGenerateWorld: Boolean(permissions.canManageShips && isWorld && !transport.busy && !management.commands.clockBlocked && !inTransit && !bundle && !ownSale && ship.condition === "ready" && !worldOffersGenerated),
      canRerollWorld: Boolean(permissions.isGM && isWorld && !transport.busy && !management.commands.clockBlocked && !inTransit && !bundle && !ownSale && ship.condition === "ready" && worldOffersGenerated),
      worldOffersGenerated,
      canReturnHome: Boolean(management?.commands.returnHome?.allowed),
      canRelocate: Boolean(permissions.canManageShips && isWorld && !transport.busy && !inTransit && !bundle && !ownSale
        && !management.commands.clockBlocked && ship.condition === "ready" && readiness.ready && relocationPorts.length),
      relocationPorts, hasRelocationRoute: relocationPorts.some((port) => !port.unreachable),
      needsHomeRouteSetup: Boolean(permissions.isGM && isWorld && atHome && !inTransit && !bundle && !ownSale
        && !availableOffers.length && !relocationPorts.some((port) => !port.unreachable)),
      canResolve: isWorld ? Boolean(management.commands.resolveWorld?.allowed) : Boolean(permissions.canManageShips && awaitingOutcome),
      awaitingOutcome, outcome, shortageCopper, attentionRecords: shipAttention(ship, worldContext.ports),
      offers: ownSale ? [] : availableOffers, quote, quoteError, returnOffer, returnError,
      worldOfferError: offerErrorsByShip.get(ship.id) ?? "",
      pendingPortBillCopper: Number(ship.pendingPortBillCopper ?? 0),
      durationDays: quote ? quote.durationQd / 4 : 0,
      remainingDays: Number(ship.activeVoyage?.remainingQd ?? 0) / 4
    };
  });

  return {
    revision, period, detailMode: true, profiles: SHIP_PROFILES, canCreateProfile: permissions.isGM,
    canGenerateOffers: permissions.isGM && rows.some((row) => row.isLegacy)
      && (ships.offerPeriod === null || ships.offerPeriod === undefined || ships.offerPeriod === "" || Number(ships.offerPeriod) < period),
    offersGenerated: String(ships.offerPeriod) === String(period), worldIssues: worldContext.issues ?? [], rows,
    history: (ships.history ?? []).filter((row) => String(row?.shipId ?? "") === String(shipId ?? "")).slice(-10).reverse().map((row) => ({
      ...row, destination: visibility.pointLabel({ ...row.to, label: row.destination || row.to?.label }, row.destination || "—"),
      outcome: row.outcome ? { ...row.outcome, delayDays: Number(row.outcome.delayQd ?? 0) / 4 } : null,
      historyTitle: row.contract
        ? `${resolveCargoLabel(row.contract, resourceLabels, "Заказ")}: ${visibility.pointLabel(row.contract.pickup ?? row.from, "Порт")} → ${visibility.pointLabel(row.to, row.destination || "—")}`
        : `${visibility.pointLabel(row.from, "Порт")} → ${visibility.pointLabel(row.to, row.destination || "—")}`,
      ledger: (row.ledger ?? []).map((entry) => ({ ...entry, label: visibility.routeHidden(row) ? "Операция по скрытому маршруту"
        : entry.reason || ({ depart: "Бортовой бюджет и подготовка", expense: "Снабжение", income: "Плата за рейс", return: "Возврат остатка" }[entry.kind] ?? "Операция") }))
    }))
  };
}
