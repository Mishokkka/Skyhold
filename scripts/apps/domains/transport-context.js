import { prepareTransportCommerce } from "../market/transport-commerce.js";
import { transportServicesFromRoutes, validateTransportConfiguration } from "../../engines/transport/services.js";
import { isTransportServiceAllowed, resolveTransportSelections } from "../../engines/transport/service-identity.js";
import { ageTransportCargo } from "../../engines/transport/cargo-flow.js";
import { planTransportChain } from "../../engines/transport/planner.js";
import { diagnoseHiredRouteFailure, findCandidateHiredRoutes, findOptimalOwnShipServices, resolveSettlementAccessLevel, routeLegBlockKey, scaleHiredServiceForCargo } from "../../engines/transport/router.js";
import { cargoLoad, cargoValue, shipTransportFunding, transportLoad, transportMoney } from "../../engines/transport/quantities.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { findHoldingRegion, holdingMarketAccessLevel } from "../../engines/market/logistics.js";
import { normalizeMarketEconomy } from "../../data/market/economy.js";
import { effectiveMarketLocations, marketLocationFactors } from "../../engines/market/composition.js";
import { cargoShelfLife } from "../../engines/market/cargo-aging.js";
import { buildShipWorldContext } from "../../engines/ships/world-market.js";
import { transportClockOffsetQd, transportHoldingQd } from "../../data/transport/clock.js";
import { transportRelevantHolding } from "../../data/transport/state.js";
import { transportInsuranceCopper } from "../../engines/transport/economics.js";
import { transportSeasonalCalendar } from "../../engines/transport/seasonal.js";
import { addCalendariaQd, formatCalendariaDateTime, getCalendariaSeasonSnapshot } from "../../integrations/calendaria-bridge.js";
import { buildingOperationalState } from "../../core/building-state.js";
import { isLiveLivestockResource } from "../../core/resources.js";
import { normalizeStorageRoomId } from "../../engines/storage/capacity.js";
import { storageEffectiveShelfLifeQd, storageProfileEffectFactor } from "../../engines/storage/specialization.js";

function transportClockWarning(data, startQd) {
  return startQd < Number(data?.meta?.transportV2?.clockQd ?? 0)
    ? "Дата поселения отстаёт от общей даты перевозок. Проведите недостающие периоды перед новым заказом."
    : "";
}

export function evaluateMarketTransportAvailability({
  data, holding, market, economy: preparedEconomy = null, isGM = false, canManageShips = false, direction = "inbound"
} = {}) {
  if (!holding || !market) return { ok: true, reason: "" };
  const clockQd = transportHoldingQd(data, holding);
  const clockWarning = transportClockWarning(data, clockQd);
  if (clockWarning) return { ok: false, reason: clockWarning };
  const regions = data?.catalog?.eventRegions ?? [];
  const economy = preparedEconomy ?? normalizeMarketEconomy(data?.catalog?.marketEconomy, { locations: regions });
  const home = findHoldingRegion(holding, regions);
  if (!home?.value) return { ok: false, reason: "Регион поселения не найден в каталоге логистики." };
  const origin = regions.find((row) => String(row?.value ?? "") === String(market.regionId ?? "")) ?? null;
  const regionFactors = (region) => marketLocationFactors(region, economy, regions, { normalizedEconomy: true });
  if (origin && regionFactors(origin).enabled === false) {
    return { ok: false, reason: "Торговля в регионе поставщика отключена." };
  }
  const sameRegion = Boolean(origin && String(origin.value) === String(home.value));
  const homeCountry = (economy.countries ?? []).find((row) => String(row?.id ?? "") === String(home.countryId ?? home.value));
  if ((sameRegion && regionFactors(home).enabled === false) || (!sameRegion && homeCountry?.active === false)) {
    return { ok: false, reason: "Регион поселения закрыт для торговли." };
  }

  const configuration = validateTransportConfiguration(data?.catalog?.transportV2);
  const seasonId = getCalendariaSeasonSnapshot(holding?.gm?.calendaria?.lastDateTime, holding?.gm?.calendaria?.lastDateText)?.season?.key ?? "";
  const access = holdingMarketAccessLevel(holding);
  const homeEndpoint = ["sky-island", "ship"].includes(holding.type) || sameRegion ? `${home.value}:holding` : home.value;
  const calendar = transportSeasonalCalendar(holding, clockQd);
  const hasOverrides = Object.keys(configuration.overrides ?? {}).length > 0;
  const from = direction === "inbound" ? market.regionId : homeEndpoint;
  const to = direction === "inbound" ? homeEndpoint : market.regionId;
  const serviceEndpoints = { markets: [], resources: [], holdingId: holding.id, homeRegionId: home.value, homeEndpoint, calendar };
  const isConnectedChain = (chain) => Boolean(
    chain.length
    && chain[0].from === from
    && chain.at(-1).to === to
    && chain.every((service, index) => index === 0 || chain[index - 1].to === service.from)
  );
  const hiredKinds = hasOverrides ? ["regular", "charter"] : ["regular"];
  for (const kind of hiredKinds) {
    const { routes } = findCandidateHiredRoutes({
      holding, market, regions,
      organizations: economy.organizations ?? [],
      countries: economy.countries ?? [],
      seasonId, direction, accessLimit: access.level, cargoLoad: 4000,
      kind, metric: kind === "charter" ? "time" : "cost", regionFactors, isGM,
      charterVehicles: configuration.charterVehicles
    }, {
      maxRoutes: 1,
      maxAttempts: hasOverrides ? 32 : 1,
      evaluate: hasOverrides ? (route) => {
        const legs = route.transportPlan?.legs ?? [];
        const allowed = transportServicesFromRoutes([route], configuration, regions, serviceEndpoints)
          .filter((service) => service.kind === kind && isTransportServiceAllowed(service, { isGM }));
        return isConnectedChain(allowed)
          ? { ok: true, value: route }
          : { ok: false, blockedLegKeys: legs.map(routeLegBlockKey) };
      } : null
    });
    if (routes.length) return { ok: true, reason: "" };
  }

  if (isGM || canManageShips) {
    const readyShips = (holding?.special?.ships?.list ?? []).filter((ship) =>
      ship?.navigationMode === "world" && ship.condition === "ready"
      && !ship.activeVoyage && !ship.orderBundle && !ship.transportOrderId);
    if (readyShips.length) {
      const world = buildShipWorldContext(data, holding, {
        isGM,
        offerLocationIds: [
          market.id, market.regionId,
          ...readyShips.flatMap((ship) => [ship.location?.id, ship.location?.regionId])
        ].filter(Boolean)
      });
      const localClockQd = clockQd - transportClockOffsetQd(data, holding);
      for (const ship of readyShips) {
        const own = findOptimalOwnShipServices({
          data, holding, ship, world, market, regions,
          organizations: economy.organizations ?? [],
          countries: economy.countries ?? [],
          seasonId, direction, accessLimit: access.level, difficulty: 0,
          cargoLoad: 4000, startQd: clockQd, runs: data?.meta?.transportV2?.runs ?? [],
          configuration, clockQd: localClockQd, regionFactors, isGM, homeEndpoint,
          homeRegionId: home.value, returnHome: true, calendar, serviceEndpoints
        });
        if (own?.ok) return { ok: true, reason: "" };
      }
    }
  }

  if (direction === "inbound" && hasOverrides && evaluateMarketTransportAvailability({
    data, holding, market, economy, isGM, canManageShips, direction: "outbound"
  }).ok) {
    return { ok: false, reason: "Доставка покупок в поселение недоступна. Продажа со склада доступна." };
  }
  const reason = diagnoseHiredRouteFailure({
    holding, market, regions,
    organizations: economy.organizations ?? [],
    countries: economy.countries ?? [],
    direction, accessLimit: access.level, regionFactors, isGM
  });
  return { ok: false, reason };
}

export function transportSourceToken(data, holding) {
  return stableDataHash({
    holding: transportRelevantHolding(holding),
    markets: data?.meta?.sharedMarkets,
    transport: data?.meta?.transportV2,
    catalog: data?.catalog
  });
}

function selectedCargo(context, request) {
  const outbound = request.direction === "outbound";
  const lines = outbound ? context.outbound?.plan?.lines ?? [] : context.plan?.lines ?? [];
  const quantities = request.quantities ?? {};
  for (const [id, qty] of Object.entries(quantities)) {
    if (!Number.isSafeInteger(qty) || qty < 0 || qty > 1000000) throw new Error("Количество должно быть целым неотрицательным числом.");
    if (qty && !lines.some((line) => (outbound ? line.resourceId === id : line.id === id) && line.qty === qty)) {
      throw new Error("Выбранное количество больше доступного предложения или запаса.");
    }
  }
  const definitions = new Map(context.resources.map((row) => [row.id, row]));
  const source = outbound ? context.outbound?.plan?.cargoReservations ?? [] : lines;
  const offers = new Map((context.outbound?.offers ?? []).map((row) => [row.resourceId, row]));
  const cargo = source.map((line, index) => {
    const resource = definitions.get(line.resourceId), offer = outbound ? offers.get(line.resourceId) : line;
    return {
      ...line,
      lotId: `${outbound ? `${line.rowId}:${line.batchId}` : line.id}:${index}`,
      qty: line.qty,
      unitLoad: transportLoad(offer?.load ?? (resource?.loadPoints ?? 4) / 4),
      unitCopper: line.unitPriceCopper,
      ageQd: line.ageQd ?? line.reservedAgeQd ?? 0,
      shelfLifeQd: cargoShelfLife(line),
      sourceType: line.sourceType ?? "resource"
    };
  });
  if (!cargo.length) throw new Error("Не выбраны товары для перевозки.");
  return { cargo, lines };
}

function resolveMode(request = {}) {
  if (request.mode === "owned" || request.mode === "charter" || request.mode === "regular") return request.mode;
  if (request.ownShipId) return "owned";
  return request.priority === "time" ? "charter" : "regular";
}

function quoteExpirationRoom(holding, targetRoomId, resourceId) {
  const roomId = isLiveLivestockResource(resourceId) ? "outdoors" : normalizeStorageRoomId(targetRoomId);
  if (roomId === "outdoors") return undefined;
  const building = (holding?.buildings?.list ?? []).find((candidate) => String(candidate?.id ?? "") === roomId);
  if (!building || building.functions?.storage === false || !buildingOperationalState(building).operational) return undefined;
  return { ...building.storage, profileEffectFactor: storageProfileEffectFactor(holding, building) };
}

function quoteExpiryWarnings(plan, { direction = "inbound", holding = null, clockOffsetQd = 0, targetRoomId = "outdoors" } = {}) {
  const expiredQuantities = new Map();
  const tendayRemainderQuantities = new Map();
  const localLastQd = Math.max(0, Number(holding?.gm?.calendaria?.lastQd) || 0);
  const nextPeriodEndQd = localLastQd + 40 + (Number(clockOffsetQd) || 0);
  for (const run of plan.stages.at(-1).runs) {
    for (const lot of run.cargo) {
      if (!(lot.shelfLifeQd > 0)) continue;
      const arrivalAge = ageTransportCargo(lot, run.arrivalQd, plan.startQd).ageQd;
      if (arrivalAge >= lot.shelfLifeQd) {
        expiredQuantities.set(lot.lotId, (expiredQuantities.get(lot.lotId) ?? 0) + lot.qty);
      } else if (direction === "inbound" && run.arrivalQd <= nextPeriodEndQd) {
        const room = quoteExpirationRoom(holding, targetRoomId, lot.resourceId);
        const effectiveShelfLifeQd = storageEffectiveShelfLifeQd(room, { resourceId: lot.resourceId }, lot.shelfLifeQd);
        if (effectiveShelfLifeQd > 0 && arrivalAge + (nextPeriodEndQd - run.arrivalQd) >= effectiveShelfLifeQd) {
          tendayRemainderQuantities.set(lot.lotId, (tendayRemainderQuantities.get(lot.lotId) ?? 0) + lot.qty);
        }
      }
    }
  }
  const warnings = plan.cargo.filter((lot) => expiredQuantities.has(lot.lotId)).map((lot) =>
    `${lot.name || lot.resourceId} ×${expiredQuantities.get(lot.lotId)} — срок хранения истечёт к прибытию. Порча не покрывается страховкой.`);
  for (const lot of plan.cargo) {
    if (!tendayRemainderQuantities.has(lot.lotId)) continue;
    warnings.push(`${lot.name || lot.resourceId} ×${tendayRemainderQuantities.get(lot.lotId)} — прибудет свежим на этот десятник, но несъеденный остаток испортится к концу десятника.`);
  }
  return warnings;
}

function finalizeQuote({ plan, services, ship, transferPortId = "", transferPortLabel = "", limited = false, env, request }) {
  const { holding, context, direction, clockOffsetQd, configuration, access, cargo, lines, from, to, sourceToken } = env;
  const valueCopper = cargoValue(cargo);
  const taxCopper = Math.ceil(valueCopper * (access.importTaxRate + access.exportTaxRate));
  const insuranceCopper = request.insurance === false ? 0 : transportInsuranceCopper(plan, configuration);
  const funding = shipTransportFunding({
    expensesCopper: plan.ownExpensesCopper,
    reserveCopper: ship ? Math.max(0, Math.floor(Number(request.reserveCopper ?? 0) || 0)) : 0,
    onboardCopper: ship?.onboardCopper ?? 0
  });
  const totalCopper = transportMoney([plan.totalCopper, taxCopper, insuranceCopper]);
  const treasuryCopper = transportMoney([
    direction === "inbound" ? valueCopper : 0,
    taxCopper,
    insuranceCopper,
    plan.totalCopper - plan.ownExpensesCopper,
    funding.treasuryCopper
  ]);
  const commercial = {
    marketId: context.market.id,
    marketRegionId: context.market.regionId,
    marketLabel: context.quote.marketLabel ?? context.market.label ?? context.market.name,
    targetRoomId: request.targetRoomId ?? "outdoors",
    lines, taxCopper, insuranceCopper,
    insuranceCoverageBps: insuranceCopper ? configuration.insuranceCoverageBps : 0,
    reserveCopper: funding.reserveCopper,
    revenueOnBoard: direction === "outbound" && plan.stages.at(-1).service.kind === "owned"
  };
  return {
    ok: true,
    plan, services, commercial, ship, lines, transferPortId, transferPortLabel,
    search: { plans: [plan], limited: Boolean(limited), limits: { ports: false, routes: Boolean(limited), plans: false }, failures: [] },
    treasuryCopper, valueCopper, totalCopper, clockOffsetQd,
    warnings: quoteExpiryWarnings(plan, { direction, holding, clockOffsetQd, targetRoomId: commercial.targetRoomId }),
    affordable: treasuryCopper <= (holding.storage.moneyCopper ?? 0),
    sourceToken,
    planToken: stableDataHash({ plan, commercial, treasuryCopper }),
    from, to
  };
}

function prepareEnvironment({ data, holding, request = {}, isGM = false }) {
  const direction = request.direction === "outbound" ? "outbound" : "inbound";
  const context = prepareTransportCommerce({ data, holding, request: { ...request, direction }, isGM });
  const { cargo, lines } = selectedCargo(context, { ...request, direction });
  const configuration = validateTransportConfiguration(data.catalog?.transportV2);
  const regions = data.catalog?.eventRegions ?? [];
  const home = findHoldingRegion(holding, regions)?.value;
  if (!home) throw new Error("У поселения не определена локация.");
  const endpoint = ["sky-island", "ship"].includes(holding.type) || context.market.regionId === home ? `${home}:holding` : home;
  const from = direction === "inbound" ? context.market.regionId : endpoint;
  const to = direction === "inbound" ? endpoint : context.market.regionId;
  const state = data.meta?.transportV2;
  const clockOffsetQd = transportClockOffsetQd(data, holding);
  const startQd = transportHoldingQd(data, holding);
  const clockWarning = transportClockWarning(data, startQd);
  if (clockWarning) throw new Error(clockWarning);
  const difficulty = Math.max(0, ...lines.map((line) => Number(
    line.accessDifficulty ?? context.outbound?.offers?.find((offer) => offer.resourceId === line.resourceId)?.accessDifficulty ?? 0
  )));
  const seasonId = getCalendariaSeasonSnapshot(holding.gm?.calendaria?.lastDateTime, holding.gm?.calendaria?.lastDateText)?.season?.key ?? "";
  const regionFactors = (region) => marketLocationFactors(region, context.economy, regions, { normalizedEconomy: true });
  const access = resolveSettlementAccessLevel(holding, regions, context.market, {
    direction, seasonId, dependencies: { regionFactors }
  });
  const calendar = transportSeasonalCalendar(holding, startQd);
  // Lazily hydrate local food offers only for intermediate regions that actually appear on a candidate route
  // so transportRationPrice matches full market composition without loading offers for all 69 regions upfront.
  const hydratedOfferRegions = new Set([context.market.regionId, home].filter(Boolean));
  const marketsByRegion = new Map(context.markets.map((row) => [row.regionId, row]));
  const regionById = new Map(regions.map((row) => [String(row?.value ?? ""), row]));
  const ensureRouteMarkets = (route) => {
    const missing = [];
    for (const leg of route?.transportPlan?.legs ?? []) {
      for (const id of [leg.fromRegionId, leg.toRegionId]) {
        if (!id || hydratedOfferRegions.has(id)) continue;
        hydratedOfferRegions.add(id);
        const loc = regionById.get(id);
        if (loc) missing.push(loc);
      }
    }
    if (missing.length) {
      const hydrated = effectiveMarketLocations({
        economy: context.economy,
        locations: missing,
        resources: context.resources,
        isGM,
        normalizedEconomy: true,
        offerLocationIds: missing.map((row) => row.value)
      });
      for (const row of hydrated) {
        const existing = marketsByRegion.get(row.regionId);
        marketsByRegion.set(row.regionId, existing ? { ...existing, offers: row.offers } : row);
      }
    }
    return [...marketsByRegion.values()];
  };
  const serviceEndpoints = {
    markets: context.markets, resources: context.resources,
    holdingId: holding.id, homeRegionId: home, homeEndpoint: endpoint, calendar
  };
  return {
    data, holding, context, direction, cargo, lines, totalLoad: cargoLoad(cargo),
    configuration, regions, home, endpoint, from, to, state, clockOffsetQd, startQd,
    difficulty, seasonId, regionFactors, access, calendar, serviceEndpoints, ensureRouteMarkets, isGM,
    sourceToken: transportSourceToken(data, holding)
  };
}

function compareHiredQuotes(kind, a, b) {
  if (kind === "charter") {
    return (a.plan.arrivalQd - b.plan.arrivalQd)
      || (a.totalCopper - b.totalCopper)
      || (a.plan.stages.length - b.plan.stages.length);
  }
  return (a.totalCopper - b.totalCopper)
    || (a.plan.arrivalQd - b.plan.arrivalQd)
    || (a.plan.stages.length - b.plan.stages.length);
}

function buildHiredOption(env, kind, request) {
  const { holding, context, regions, direction, access, difficulty, totalLoad, seasonId, regionFactors, isGM, configuration, serviceEndpoints, ensureRouteMarkets, cargo, startQd, state } = env;
  const cargoAccessLimit = access.accessLevel - difficulty;
  if (cargoAccessLimit < 0) return { ok: false, error: `Для этого товара требуется УРС ${difficulty}, у поселения УРС ${access.accessLevel}.` };

  let lastPlanError = "";
  let ambiguousError = "";
  const requestedServiceIds = request.serviceIds || [];
  const allDiscoveredServices = new Map();
  const { routes: candidates, limited } = findCandidateHiredRoutes({
    holding, market: context.market, regions,
    organizations: context.economy?.organizations ?? [],
    countries: context.economy?.countries ?? [],
    seasonId, direction, accessLimit: cargoAccessLimit, cargoLoad: totalLoad,
    kind, metric: kind === "charter" ? "time" : "cost", regionFactors, isGM,
    charterVehicles: configuration.charterVehicles
  }, {
    maxRoutes: 5,
    maxAttempts: 32,
    evaluate: (route) => {
      const legs = route.transportPlan?.legs ?? [];
      const endpoints = { ...serviceEndpoints, markets: ensureRouteMarkets(route) };
      const allRouteServices = transportServicesFromRoutes([route], configuration, regions, endpoints)
        .map((service) => scaleHiredServiceForCargo(service, totalLoad, configuration.overrides));
      const allowedServices = allRouteServices.filter((service) => isTransportServiceAllowed(service, { isGM, excluded: request.excluded }));
      for (const service of allowedServices) allDiscoveredServices.set(service.id, service);
      const { serviceIds, ambiguous } = resolveTransportSelections(allowedServices, requestedServiceIds);
      if (ambiguous.length) {
        ambiguousError = "Выбранная служба неоднозначна. Выберите вариант доставки заново.";
        return { ok: false, blockedLegKeys: [] };
      }
      const selected = serviceIds.length
        ? serviceIds.map((id) => allowedServices.find((row) => row.id === id))
        : allowedServices.filter((service) => service.kind === kind);
      if (!selected.length || selected.some((row) => !row) || selected[0].from !== env.from || selected.at(-1).to !== env.to) {
        // Route had a disabled, GM-hidden, or excluded service -> block its legs and explore open detours.
        return { ok: false, blockedLegKeys: legs.map(routeLegBlockKey) };
      }
      try {
        const plan = planTransportChain({ cargo, services: selected, startQd, runs: state?.runs ?? [] });
        const quote = finalizeQuote({ plan, services: allowedServices, ship: null, env, request });
        return { ok: true, value: quote, expandLegKeys: legs.map(routeLegBlockKey) };
      } catch (error) {
        lastPlanError = error.message;
        return { ok: false, blockedLegKeys: legs.map(routeLegBlockKey) };
      }
    }
  });

  if (ambiguousError) return { ok: false, error: ambiguousError };
  // Detect legacy serviceIds that match services across multiple distinct physical routes.
  if (requestedServiceIds.length && resolveTransportSelections([...allDiscoveredServices.values()], requestedServiceIds).ambiguous.length) {
    return { ok: false, error: "Выбранная служба неоднозначна. Выберите вариант доставки заново." };
  }
  if (!candidates.length) {
    if (limited) {
      return {
        ok: false,
        limited: true,
        error: "Превышен предел поиска маршрутов среди отключённых или занятых альтернатив. Уточните настройки перевозчиков."
      };
    }
    return {
      ok: false,
      error: lastPlanError || diagnoseHiredRouteFailure({
        holding, market: context.market, regions,
        organizations: context.economy?.organizations ?? [],
        countries: context.economy?.countries ?? [],
        direction, accessLimit: cargoAccessLimit, regionFactors, isGM
      })
    };
  }
  candidates.sort((a, b) => compareHiredQuotes(kind, a, b));
  if (limited) {
    candidates[0].search.limited = true;
    candidates[0].search.limits.routes = true;
  }
  return candidates[0];
}

function buildOwnedOption(env, ship, request) {
  const { data, holding, context, regions, direction, access, difficulty, totalLoad, seasonId, regionFactors, isGM, configuration, serviceEndpoints, ensureRouteMarkets, home, endpoint, cargo, startQd, clockOffsetQd, state, calendar } = env;
  if (!ship) return { ok: false, error: "У поселения нет корабля, доступного для мировых рейсов." };
  const world = buildShipWorldContext(data, holding, {
    offerLocationIds: [context.market.id, context.market.regionId, ship.location?.id, ship.location?.regionId].filter(Boolean)
  });
  const found = findOptimalOwnShipServices({
    data, holding, ship, world, market: context.market, regions,
    organizations: context.economy?.organizations ?? [],
    countries: context.economy?.countries ?? [],
    seasonId, direction, accessLimit: access.accessLevel, difficulty, cargoLoad: totalLoad,
    cargo, startQd, runs: state?.runs ?? [],
    configuration, clockQd: startQd - clockOffsetQd, regionFactors, isGM,
    homeEndpoint: endpoint, homeRegionId: home, returnHome: request.returnHome === true,
    calendar, serviceEndpoints, excluded: request.excluded, ensureRouteMarkets
  });
  if (found.needsTimeSync) {
    const anchor = holding.gm?.calendaria;
    const dateAt = (qd) => {
      const delta = qd - (anchor?.lastQd ?? 0);
      const date = delta ? addCalendariaQd(anchor?.lastDateTime, delta) : anchor?.lastDateTime;
      return (date && formatCalendariaDateTime(date)) || (!delta && anchor?.lastDateText) || `день ${Math.floor(qd / 4) + 1}, ${qd % 4 + 1}-я четверть (${qd} QD)`;
    };
    const instruction = found.shipAhead
      ? (isGM ? "Синхронизируйте часы в настройках корабля: время корабля опережает поселение." : "Попросите ГМа синхронизировать время корабля.")
      : (isGM ? "Синхронизируйте время корабля и оплатите содержание." : "Попросите ГМа синхронизировать время корабля (или провести следующий десятник).");
    return {
      ok: false,
      needsTimeSync: true,
      shipAhead: Boolean(found.shipAhead),
      needsPortPayment: false,
      error: `Корабль: ${dateAt(found.shipQd)}. Поселение: ${dateAt(found.clockQd)}. ${instruction}`
    };
  }
  if (!found.ok) {
    return {
      ok: false,
      error: found.reason,
      needsTimeSync: false,
      shipAhead: false,
      needsPortPayment: Boolean(found.needsPortPayment),
      portDebtCopper: found.portDebtCopper ?? 0
    };
  }
  if (!found.services?.length
    || found.services[0].from !== env.from
    || found.services.at(-1).to !== env.to
    || !found.services.every((row) => isTransportServiceAllowed(row, { isGM, excluded: request.excluded }))) {
    return { ok: false, error: "Нет доступного воздушного маршрута для своего корабля (проверьте УРС и воздушные порты)." };
  }
  try {
    const plan = planTransportChain({ cargo, services: found.services, startQd, runs: state?.runs ?? [] });
    return finalizeQuote({
      plan, services: found.services, ship,
      transferPortId: found.transferPortId, transferPortLabel: found.transferPortLabel, env, request
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Compute all three clean checkout options (regular, charter, own ship) in one fast pass. */
export function prepareTransportOptions({ data, holding, request = {}, isGM = false, canManageShips = true } = {}) {
  const env = prepareEnvironment({ data, holding, request, isGM });
  const worldShips = canManageShips
    ? (holding.special?.ships?.list ?? []).filter((ship) => ship.navigationMode === "world")
    : [];
  const chosenShip = (request.ownShipId ? worldShips.find((row) => row.id === request.ownShipId) : null)
    ?? worldShips.find((ship) => ship.condition === "ready" && !ship.activeVoyage && !ship.orderBundle && !ship.transportOrderId)
    ?? worldShips[0]
    ?? null;
  const regular = buildHiredOption(env, "regular", { ...request, mode: "regular", ownShipId: "" });
  const charter = buildHiredOption(env, "charter", { ...request, mode: "charter", ownShipId: "" });
  const owned = chosenShip ? buildOwnedOption(env, chosenShip, { ...request, mode: "owned", ownShipId: chosenShip.id }) : null;
  const explicitMode = request.mode === "owned" || request.mode === "charter" || request.mode === "regular" ? request.mode : "";
  const options = { regular, charter, owned };
  let activeMode;
  if (explicitMode) {
    activeMode = explicitMode === "owned" && owned ? "owned" : explicitMode === "charter" ? "charter" : "regular";
  } else if (request.ownShipId && owned) {
    activeMode = "owned";
  } else if (request.priority === "time") {
    activeMode = charter.ok ? "charter" : "regular";
  } else if (regular.ok && charter.ok) {
    activeMode = charter.totalCopper < regular.totalCopper ? "charter" : "regular";
  } else {
    activeMode = regular.ok ? "regular" : charter.ok ? "charter" : owned?.ok ? "owned" : "regular";
  }
  return {
    env,
    options,
    activeMode,
    active: options[activeMode],
    chosenShip,
    worldShips,
    sourceToken: env.sourceToken
  };
}

/** Authoritative single-plan builder used by checkout confirmation and the operation executor. */
export function prepareTransportContext({ data, holding, request = {}, isGM = false, allowIncomplete = false } = {}) {
  const env = prepareEnvironment({ data, holding, request, isGM });
  const mode = resolveMode(request);
  let result;
  if (mode === "owned") {
    const ship = holding.special?.ships?.list?.find((row) => row.id === request.ownShipId) ?? null;
    if (!ship) {
      if (allowIncomplete) return { plan: null, services: [], search: { plans: [], limited: false, limits: { ports: false, routes: false, plans: false }, failures: [] }, from: env.from, to: env.to, ship: null, lines: env.lines, error: "Выбранный корабль не найден.", affordable: false, sourceToken: env.sourceToken };
      throw new Error("Выбранный корабль не найден.");
    }
    result = buildOwnedOption(env, ship, request);
  } else {
    result = buildHiredOption(env, mode, request);
    if (!result.ok && !request.mode) {
      const fallback = buildHiredOption(env, mode === "regular" ? "charter" : "regular", request);
      if (fallback.ok) result = fallback;
    }
  }
  if (!result.ok) {
    if (allowIncomplete) {
      return {
        plan: null, services: [], from: env.from, to: env.to, ship: null, lines: env.lines,
        search: { plans: [], limited: false, limits: { ports: false, routes: false, plans: false }, failures: [result.error] },
        error: result.error,
        needsTimeSync: Boolean(result.needsTimeSync),
        shipAhead: Boolean(result.shipAhead),
        needsPortPayment: Boolean(result.needsPortPayment),
        affordable: false, sourceToken: env.sourceToken
      };
    }
    throw new Error(result.error);
  }
  return result;
}
