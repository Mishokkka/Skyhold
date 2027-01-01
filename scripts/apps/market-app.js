import { escapeHtml } from "../utils/html.js";
import { transportOrders, transportOrderHasObligations } from "../data/transport/state.js";
import { dispatchDelegatedAction } from "./common/delegated-events.js";

import { MODULE_ID } from "../data/constants.js";
import { SkyholdData } from "../data/store.js";

import { canReadStorageRow, findReadableHoldingEntry, hiddenStorageRoomIds } from "../data/access-guard.js";
import { holdingPermissionContext } from "../data/holding-permissions.js";
import { normalizeMarketEconomy } from "../data/market/economy.js";
import { normalizeWorldResourceImage, STANDARD_ITEM_ICON } from "../data/resources/world-resource-bindings.js";
import { allResourceDefs, isLiveLivestockResource } from "../core/resources.js";
import { copperCurrencyParts, copperDenominations, formatCopperCurrencyCompact, formatCopperCurrencyCompact as formatCopperCurrency } from "../core/currency.js";

import { foundryDialogV2, resolveFoundryUuid } from "../integrations/foundry-runtime.js";
import { getSkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { RenderSchedulerMixin, rerenderOpenApplications } from "./common/render-scheduler.js";
import { bindImageFallbacks, capturePersistentImages, restorePersistentImages } from "./common/image-fallback.js";
import { bindFloatingTooltips, hideFloatingTooltip } from "./common/floating-tooltip.js";
import { restoreApplicationFocus } from "./common/window-focus-keeper.js";
import { focusMarketOutboundOrder } from "./market/outbound-focus.js";
import { DisclosureState } from "./common/disclosure-state.js";
import { groupMarketOffers, marketOfferGroupTotals, merchantAbbreviation, merchantTone } from "./market/offer-groups.js";

import { prepareMarketOutboundContext } from "./market/outbound-context.js";

import { availableAuthorityMarkets, authorityMarketQuote } from "./market/authority-context.js";
import { evaluateMarketTransportAvailability } from "./domains/transport-context.js";
import { editHoldingTreasury } from "./domains/finance/treasury-edit.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

function normalizedProviderLabel(value) {
  return String(value ?? "").trim() || "Продавец";
}

function prepareLine(line, quantity = 0) {
  const qty = Math.max(0, Math.min(Math.floor(Number(quantity) || 0), line.stock));
  const movementPercent = Number(line.movementPercent) || 0;
  const movementDirection = movementPercent > 0 ? "выше" : movementPercent < 0 ? "ниже" : "равна";
  const providerLabel = normalizedProviderLabel(line.providerLabel);
  return {
    ...line,
    providerLabel,
    qty,
    selected: qty > 0,
    priceText: formatCopperCurrencyCompact(line.unitPriceCopper),
    priceParts: copperCurrencyParts(line.unitPriceCopper),
    lineText: formatCopperCurrencyCompact(line.unitPriceCopper * qty),
    lineParts: copperCurrencyParts(line.unitPriceCopper * qty),
    movementText: movementPercent > 0 ? `+${movementPercent}%` : `${movementPercent}%`,
    movementTooltip: `Текущая цена ${movementDirection} базовой цены товара на ${Math.abs(movementPercent)}%. Котировка учитывает рынок, сезон и продавца.`,
    providerShareText: `${Math.round(Number(line.providerSharePct ?? 0))}%`,
    searchText: [line.name, line.kindLabel, line.resourceId, line.itemUuid, line.origin, providerLabel, ...(line.tags ?? [])].filter(Boolean).join(" ").toLocaleLowerCase("ru")
  };
}

export class SkyholdMarketApp extends RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2)) {
  static instances = new Map();

  static open({ holdingId, outboundOrderId = "", ownShipId = null } = {}) {
    const id = String(holdingId ?? "");
    const existing = this.instances.get(id);
    if (existing) {
      if (outboundOrderId) { existing._focusOutboundOrderId = String(outboundOrderId); existing._focusOutbound = false; }
      if (ownShipId !== null) {
        existing.ownShipId = String(ownShipId);
        existing._focusOutboundOrderId = String(outboundOrderId);
        existing._focusOutbound = true;
      }
      existing._marketCache = null;
      existing.render({ force: true, focus: true });
      return existing;
    }
    const app = new this({ holdingId: id });
    app._focusOutboundOrderId = String(outboundOrderId);
    if (ownShipId !== null) { app.ownShipId = String(ownShipId); app._focusOutbound = true; }
    this.instances.set(id, app);
    Promise.resolve(app.render({ force: true, focus: true })).catch((error) => {
      if (this.instances.get(id) === app) this.instances.delete(id);
      console.error("FBL Skyhold | Failed to open market window", error);
      globalThis.ui?.notifications?.error?.("Не удалось открыть рынок.");
    });
    return app;
  }

  static rerenderOpen({ skipFocused = false } = {}) {
    rerenderOpenApplications(this.instances.values(), { skipFocused });
  }

  constructor({ holdingId } = {}, options = {}) {
    super(options);
    this.holdingId = String(holdingId ?? "");
    this.quantities = {};
    this.targetRoomId = "";
    this.search = "";
    this.kind = "all";
    this.marketId = "";
    this.merchantSelections = {};
    this.outboundQuantities = {};
    this._quantityEditSeq = 0;
    this._outboundDisclosures = new DisclosureState();
    this.ownShipId = "";
  }

  render(options = {}) {
    this._outboundDisclosures.capture();
    if (this.rendered && this.element) this._pendingPersistentImages = capturePersistentImages(this.element);
    return super.render(options);
  }

  _marketSnapshot({ isGM = Boolean(game.user?.isGM) } = {}) {
    const data = SkyholdData.view();
    const userId = game.user?.id;
    // The store replaces the read-only view after a commit. Cart edits reuse
    // its catalog and quotes, separately for each user and visibility level.
    if (this._marketCache?.data !== data || this._marketCache?.userId !== userId || this._marketCache?.isGM !== isGM) {
      const { holding } = findReadableHoldingEntry(data, this.holdingId, { fallback: false });
      const locations = data?.catalog?.eventRegions ?? [];
      const economy = normalizeMarketEconomy(data?.catalog?.marketEconomy, { locations });
      const resources = allResourceDefs({ catalogRows: data?.catalog?.resources });
      const markets = availableAuthorityMarkets(data, { holding, isGM, economy, resources, offerLocationIds: [] });
      this._marketCache = { data, userId, isGM, holding, economy, resources, markets, quotes: new Map(), availability: new Map() };
    }
    const { holding, economy, resources, markets, quotes, availability } = this._marketCache;
    const previousMarketId = this.marketId;
    const market = markets.find((row) => row.id === previousMarketId) ?? markets[0] ?? null;
    if (previousMarketId && market?.id !== previousMarketId) {
      this.quantities = {};
      this.outboundQuantities = {};
      this.merchantSelections = {};
      this._quantityEditSeq += 1;
    }
    this.marketId = market?.id ?? "";
    if (!market) return { data, holding, markets, market, quote: null, outbound: null, transportAvailability: null };
    const canManageShips = Boolean(holding && holdingPermissionContext(holding).canManageShips);
    const availabilityKey = `${market.id}:${canManageShips ? 1 : 0}`;
    if (!quotes.has(market.id)) {
      const catalog = availableAuthorityMarkets(data, { holding, isGM, economy, resources, offerLocationIds: [market.id] });
      const selected = catalog.find((row) => row.id === market.id);
      quotes.set(market.id, authorityMarketQuote({
        data, holding, market: selected, isGM, economy, resources, discoverTransport: true
      }));
      availability.set(availabilityKey, evaluateMarketTransportAvailability({
        data, holding, market: selected, economy, isGM, canManageShips
      }));
    } else if (!availability.has(availabilityKey)) {
      availability.set(availabilityKey, evaluateMarketTransportAvailability({
        data, holding, market, economy, isGM, canManageShips
      }));
    }
    const quote = quotes.get(market.id);
    const transportAvailability = availability.get(availabilityKey);
    // This list shows stock, demand and gross proceeds. Transport V2 builds
    // and validates the actual shipment when the user opens checkout.
    const outbound = prepareMarketOutboundContext({
      holding, quote, resourceDefinitions: resources, quantities: this.outboundQuantities, isGM
    });
    return { data, holding, markets, market, quote, outbound, transportAvailability };
  }

  async _enrichMarketQuoteItems(quote) {
    if (!quote?.offers?.some((offer) => offer.sourceType === "item")) return quote;
    if (!(this._itemMetadataCache instanceof Map)) this._itemMetadataCache = new Map();
    const offers = await Promise.all(quote.offers.map(async (offer) => {
      if (offer.sourceType !== "item" || (offer.configuredName && offer.configuredImg)) return offer;
      const uuid = String(offer.itemUuid ?? "");
      if (!uuid) return offer;
      let metadata = this._itemMetadataCache.get(uuid);
      if (!metadata) {
        try {
          const document = await resolveFoundryUuid(uuid);
          metadata = document ? {
            name: String(document.name ?? ""),
            img: normalizeWorldResourceImage(document.img, { fallback: STANDARD_ITEM_ICON }),
            type: String(document.type ?? "")
          } : {};
        } catch (_error) { metadata = {}; }
        this._itemMetadataCache.set(uuid, metadata);
      }
      return {
        ...offer,
        name: offer.configuredName || metadata.name || offer.name,
        img: offer.configuredImg || metadata.img || offer.img,
        itemType: metadata.type || offer.itemType || ""
      };
    }));
    return { ...quote, offers };
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    let snapshot = this._marketSnapshot();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const marketId = this.marketId;
      const editSeq = this._quantityEditSeq;
      const enriched = await this._enrichMarketQuoteItems(snapshot.quote);
      if (marketId !== this.marketId || snapshot.data !== SkyholdData.view()) {
        snapshot = this._marketSnapshot();
        continue;
      }
      if (editSeq !== this._quantityEditSeq) snapshot.outbound = this._marketSnapshot().outbound;
      snapshot.quote = enriched;
      break;
    }
    const { holding, markets, market, quote, outbound, transportAvailability } = snapshot;
    const permissions = holdingPermissionContext(holding);
    const workflow = getSkyholdWorkflowService();
    const hiddenRooms = hiddenStorageRoomIds(holding, permissions.isGM);
    const rooms = holding ? workflow._storageRooms(holding, { includeUnavailable: false }).filter((room) => !hiddenRooms.has(room.id)) : [];
    const availableRoomIds = new Set(rooms.map((room) => String(room.id ?? "")));
    if (!availableRoomIds.has(this.targetRoomId)) {
      const preferred = String(holding?.special?.market?.preferredRoomId ?? "outdoors") || "outdoors";
      this.targetRoomId = availableRoomIds.has(preferred) ? preferred : (availableRoomIds.has("outdoors") ? "outdoors" : String(rooms[0]?.id ?? "outdoors"));
    }
    // Submit exactly the quantities displayed after stock/demand changes.
    this.quantities = Object.fromEntries((quote?.offers ?? []).map((offer) => [offer.id,
      Math.max(0, Math.min(Math.floor(Number(this.quantities[offer.id]) || 0), Number(offer.stock) || 0))]).filter(([, qty]) => qty > 0));
    const selectionHints = { ...this.merchantSelections };
    for (const offer of quote?.offers ?? []) {
      if ((Number(this.quantities[offer.id]) || 0) <= 0) continue;
      const sourceOfferId = String(offer.sourceOfferId ?? offer.id ?? "");
      if (sourceOfferId && !selectionHints[sourceOfferId]) selectionHints[sourceOfferId] = String(offer.providerId ?? "");
    }
    const offerGroups = groupMarketOffers(quote?.offers ?? [], selectionHints);
    for (const group of offerGroups) {
      const selectedOffer = group.selectedOffer;
      if (!selectedOffer) continue;
      this.merchantSelections[group.sourceOfferId] = String(selectedOffer.providerId ?? "");
    }

    const cartLines = (quote?.offers ?? []).filter((offer) => this.quantities[offer.id] > 0)
      .map((offer) => prepareLine(offer, this.quantities[offer.id]));
    const selectedCount = cartLines.reduce((sum, line) => sum + line.qty, 0);
    const goodsCopper = cartLines.reduce((sum, line) => sum + line.qty * Math.max(0, Math.floor(Number(line.unitPriceCopper) || 0)), 0);
    const livestockSelection = this._selectedInboundLivestockState(quote?.offers);
    const outdoorsRoomLabel = rooms.find((room) => room.id === "outdoors")?.label || "Под открытым небом";

    const outboundPlan = outbound?.plan ?? null;
    const outboundOffers = (outbound?.offers ?? []).map((offer) => ({
      ...offer,
      canSelect: Boolean(permissions.canUseStorage && offer.available > 0),
      priceText: formatCopperCurrency(offer.unitPriceCopper),
      lineText: formatCopperCurrency(offer.unitPriceCopper * offer.qty),
      availabilityText: `${offer.availableStock} на складе · спрос ${offer.availableDemand}`
    }));
    this.outboundQuantities = Object.fromEntries(outboundOffers.filter((offer) => offer.qty > 0).map((offer) => [offer.resourceId, offer.qty]));

    const merchantTones = new Map((quote?.merchantProviders ?? []).map((provider, index) => [String(provider.id ?? ""), index % 6]));
    return {
      ...context,
      holding,
      hasHolding: Boolean(holding),
      hasMarket: Boolean(market),
      openTransportCount: transportOrders(holding).filter(transportOrderHasObligations).length,
      marketId: market?.id ?? this.marketId,
      marketLabel: market?.label ?? "—",
      marketDescription: market?.description ?? "",
      marketCountryLabel: market?.countryLabel ?? "—",
      marketSizeLabel: market?.sizeLabel ?? "—",
      marketConditionLabel: market?.conditionLabel ?? "Стабильно",
      marketOptions: markets.map((row) => ({ value: row.id, label: `${row.label} · ${row.routeAccessCost ? `УРС ${row.routeAccessCost}` : "локально"}`, selected: row.id === market?.id })),
      canPurchase: Boolean(holding && permissions.canUseStorage),
      canOrder: Boolean(holding && permissions.canUseStorage),
      canEditTreasury: Boolean(holding && permissions.isGM),
      isGM: Boolean(permissions.isGM),
      readOnlyReason: permissions.isGM ? "" : "Сделки на внешнем рынке подтверждает GM.",
      logisticsOk: transportAvailability?.ok !== false,
      logisticsReason: String(transportAvailability?.reason ?? ""),
      treasuryText: formatCopperCurrencyCompact(holding?.storage?.moneyCopper ?? 0),
      treasuryParts: copperCurrencyParts(holding?.storage?.moneyCopper ?? 0),
      offers: offerGroups.map((group) => {
        const line = prepareLine(group.selectedOffer, this.quantities[group.selectedOffer.id]);
        const totals = marketOfferGroupTotals(group.offers, this.quantities);
        return {
          ...line,
          selected: totals.totalQty > 0,
          selectedProviderCount: totals.providerCount,
          totalQty: totals.totalQty,
          lineText: formatCopperCurrencyCompact(totals.totalCopper),
          lineParts: copperCurrencyParts(totals.totalCopper),
          sourceOfferId: group.sourceOfferId,
          groupStock: group.groupStock,
          providerChips: group.offers.map((offer) => {
            const quantity = Math.max(0, Math.min(Math.max(0, Number(offer.stock) || 0), Math.floor(Number(this.quantities[offer.id]) || 0)));
            const providerLabel = normalizedProviderLabel(offer.providerLabel);
            return {
              providerId: String(offer.providerId ?? ""),
              providerLabel,
              abbreviation: merchantAbbreviation(providerLabel),
              tone: merchantTones.get(String(offer.providerId ?? "")) ?? merchantTone(offer.providerId),
              active: offer.id === group.selectedOffer.id,
              hasQuantity: quantity > 0,
              quantity,
              tooltip: `${providerLabel} · ${formatCopperCurrency(offer.unitPriceCopper)} · доступно ${Math.max(0, Number(offer.stock) || 0)} ${String(offer.unit ?? "ед.")}${quantity > 0 ? ` · в заказе ${quantity}` : ""}`,
              offerId: String(offer.id ?? ""),
              stock: Math.max(0, Number(offer.stock) || 0)
            };
          }),
          searchText: `${line.searchText} ${group.offers.map((offer) => offer.providerLabel).filter(Boolean).join(" ")}`.toLocaleLowerCase("ru")
        };
      }),
      hiddenOfferCount: Math.max(0, Number(quote?.hiddenOfferCount) || 0),
      rooms: rooms.map((room) => ({ ...room, selected: room.id === this.targetRoomId })),
      onlyLivestockSelected: livestockSelection.onlyLivestock,
      mixedLivestockSelected: livestockSelection.mixedLivestock,
      outdoorsRoomLabel,
      roomFieldLabel: livestockSelection.mixedLivestock ? "Помещение для остальных товаров" : "Помещение для прибытия",
      search: this.search,
      kind: this.kind,
      kindAll: this.kind === "all",
      kindMaterial: this.kind === "material",
      kindResource: this.kind === "resource",
      kindConsumable: this.kind === "consumable",
      selectedCount,
      cartLines,
      goodsTotal: formatCopperCurrencyCompact(goodsCopper),
      canConfirm: Boolean(permissions.canUseStorage && selectedCount > 0),
      outboundOffers,
      outboundHasOffers: outboundOffers.length > 0,
      outboundHasForSaleStock: Boolean(outbound?.hasForSaleStock),
      outboundShowSection: Boolean(outbound?.hasForSaleStock),
      outboundNeedsForSaleHint: Boolean(!outbound?.hasForSaleStock && permissions.canUseStorage && (() => {
        const workflow = getSkyholdWorkflowService();
        return (holding?.storage?.resources ?? []).some((row) => {
          const qty = Math.max(0, Number(row?.qty ?? row?.quantity) || 0);
          if (qty <= 0 || row?.resourceId === "money" || row?.isMoney) return false;
          if (!canReadStorageRow(holding, row, game.user)) return false;
          if (row?.forSale) return false;
          return workflow._resourcePriceCopper(row) > 0;
        });
      })()),
      outboundStockCount: Math.max(0, Number(outbound?.forSaleResourceCount) || 0),
      outboundUnavailableForSaleCount: Math.max(0, Number(outbound?.unavailableForSaleCount) || 0),
      outboundSelectedUnits: Math.max(0, Number(outbound?.selectedUnits) || 0),
      outboundHasSelection: Math.max(0, Number(outbound?.selectedUnits) || 0) > 0,
      outboundCanBook: Boolean(permissions.canUseStorage && Object.values(this.outboundQuantities).some((qty) => qty > 0)),
      outboundRevenueText: formatCopperCurrency(outboundPlan?.revenueCopper ?? 0)
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    restorePersistentImages(root, this._pendingPersistentImages);
    this._pendingPersistentImages = null;
    bindImageFallbacks(root);
    bindFloatingTooltips(this, root);
    this._marketAbortController?.abort?.();
    const controller = new AbortController();
    this._marketAbortController = controller;
    this._outboundDisclosures.bind(root);
    const listenerOptions = { signal: controller.signal };
    root.addEventListener("click", (event) => dispatchDelegatedAction(this, event, event.target, () => this._onClick(event, root)), listenerOptions);
    root.addEventListener("contextmenu", (event) => this._onContextMenu(event, root), listenerOptions);
    root.addEventListener("change", (event) => this._onChange(event, root), listenerOptions);
    root.addEventListener("input", (event) => this._onInput(event, root), listenerOptions);
    this._applyFilters(root);
    if (this._focusOutboundOrderId || this._focusOutbound) {
      const orderId = this._focusOutboundOrderId;
      this._focusOutboundOrderId = "";
      this._focusOutbound = false;
      if (!focusMarketOutboundOrder(root, orderId)) globalThis.ui?.notifications?.warn?.(orderId
        ? "Продажа уже недоступна в списке. Обновите окно корабля."
        : context.hasMarket
          ? "Отметьте товары «к продаже» в хранилище, чтобы подготовить продажу."
          : "Нет доступного рынка для продажи. Проверьте УРС поселения и связи с рынками.");
    }
  }

  _isStaleMarketEvent(event) {
    const marketId = event.target?.closest?.("[data-market-id]")?.dataset?.marketId;
    return marketId != null && marketId !== this.marketId;
  }

  _onContextMenu(event, root) {
    if (this._isStaleMarketEvent(event)) return;
    const element = event.target?.closest?.('[data-action="market-quantity-step"], [data-action="market-outbound-quantity-step"]');
    if (!element || !root.contains(element) || element.disabled) return;
    event.preventDefault();
    if (element.dataset.action === "market-outbound-quantity-step") {
      const resourceId = String(element.dataset.resourceId ?? "");
      const available = Math.max(0, Number(element.dataset.available) || 0);
      const step = Number(element.dataset.step) || 0;
      this._setOutboundQuantity(resourceId, step > 0 ? available : 0, available);
      return;
    }
    const offerId = String(element.dataset.offerId ?? "");
    const stock = Math.max(0, Number(element.dataset.stock) || 0);
    const step = Number(element.dataset.step) || 0;
    this._setMarketQuantity(offerId, step > 0 ? stock : 0, stock);
  }

  _onClick(event, root) {
    if (this._isStaleMarketEvent(event)) return;
    const element = event.target?.closest?.("[data-action]");
    if (!element || !root.contains(element)) return;
    const action = String(element.dataset.action ?? "");
    if (action === "market-select-merchant") {
      event.preventDefault();
      const sourceOfferId = String(element.dataset.sourceOfferId ?? "");
      if (sourceOfferId) this.merchantSelections[sourceOfferId] = String(element.dataset.providerId ?? "");
      this._requestOfferRender();
    } else if (action === "market-quantity-step") {
      event.preventDefault();
      const offerId = String(element.dataset.offerId ?? "");
      const step = Number(element.dataset.step) || 0;
      const stock = Math.max(0, Number(element.dataset.stock) || 0);
      this._setMarketQuantity(offerId, Math.floor(Number(this.quantities[offerId]) || 0) + step, stock);
    } else if (action === "market-clear") {
      event.preventDefault();
      this.quantities = {};
      this._quantityEditSeq += 1;
      this.requestRender({ focus: false });
    } else if (action === "market-transport-orders") {
      event.preventDefault();
      return import("./lazy-apps.js").then(({ openTransportApp }) => openTransportApp({ holdingId: this.holdingId }));
    } else if (action === "market-edit-treasury") {
      event.preventDefault();
      return this._onEditTreasury();
    } else if (action === "market-buy") {
      event.preventDefault();
      return this._onBuy();
    } else if (action === "market-outbound-quantity-step") {
      event.preventDefault();
      const resourceId = String(element.dataset.resourceId ?? "");
      const step = Number(element.dataset.step) || 0;
      const available = Math.max(0, Number(element.dataset.available) || 0);
      this._setOutboundQuantity(resourceId, Math.floor(Number(this.outboundQuantities[resourceId]) || 0) + step, available);
    } else if (action === "market-outbound-clear") {
      event.preventDefault();
      this.outboundQuantities = {};
      this._quantityEditSeq += 1;
      this.requestRender({ focus: false });
    } else if (action === "market-outbound-book") {
      event.preventDefault();
      return this._onBookOutbound();
    }
  }

  _saveQuantity(draft, id, value, max) {
    if (!id) return;
    draft[id] = Math.max(0, Math.floor(Math.min(Number(max) || 0, Number(value) || 0)));
    this._quantityEditSeq += 1;
  }

  _setMarketQuantity(offerId, value, stock) {
    this._saveQuantity(this.quantities, offerId, value, stock);
    this._requestOfferRender();
  }

  _setOutboundQuantity(resourceId, value, available) {
    this._saveQuantity(this.outboundQuantities, resourceId, value, available);
    this.requestRender({ focus: false });
  }

  _requestOfferRender() {
    this.requestRender({ focus: false });
  }

  _onChange(event, root) {
    const provider = event.target?.closest?.("[data-market-provider]");
    if (provider && root.contains(provider)) {
      this.marketId = String(provider.value ?? "");
      this.quantities = {};
      this.outboundQuantities = {};
      this._quantityEditSeq += 1;
      this.merchantSelections = {};
      this.requestRender({ focus: false });
      return;
    }
    if (this._isStaleMarketEvent(event)) return;
    const outboundQuantity = event.target?.closest?.("[data-market-outbound-quantity]");
    if (outboundQuantity && root.contains(outboundQuantity)) {
      if (this._invalidQuantity(outboundQuantity, root)) return;
      const resourceId = String(outboundQuantity.dataset.resourceId ?? "");
      const available = Math.max(0, Number(outboundQuantity.max) || 0);
      this._setOutboundQuantity(resourceId, outboundQuantity.value, available);
      return;
    }
    const quantity = event.target?.closest?.("[data-market-quantity]");
    if (quantity && root.contains(quantity)) {
      if (this._invalidQuantity(quantity, root)) return;
      const offerId = String(quantity.dataset.offerId ?? "");
      const stock = Math.max(0, Number(quantity.max) || 0);
      this._setMarketQuantity(offerId, quantity.value, stock);
      return;
    }
    const room = event.target?.closest?.("[data-market-room]");
    if (room && root.contains(room)) {
      this.targetRoomId = String(room.value || "outdoors");
      this.requestRender({ focus: false });
      return;
    }
    const kind = event.target?.closest?.("[data-market-kind]");
    if (kind && root.contains(kind)) {
      this.kind = String(kind.value || "all");
      this._applyFilters(root);
    }
  }

  _selectedInboundLivestockState(offers = []) {
    const selectedOffers = (offers ?? []).filter((offer) => (Number(this.quantities[offer.id]) || 0) > 0);
    const hasLivestock = selectedOffers.some((offer) => offer?.sourceType !== "item" && isLiveLivestockResource(offer?.resourceId));
    const hasNonLivestock = selectedOffers.some((offer) => offer?.sourceType === "item" || !isLiveLivestockResource(offer?.resourceId));
    return {
      hasLivestock,
      onlyLivestock: hasLivestock && !hasNonLivestock,
      mixedLivestock: hasLivestock && hasNonLivestock
    };
  }

  _isFieldQuantityInvalid(field) {
    const raw = String(field.value ?? "").trim();
    return Boolean(field.validity?.badInput || (raw !== "" && (!Number.isFinite(Number(raw)) || !Number.isInteger(Number(raw)))));
  }

  _syncSubmitDisabled(root, direction) {
    const isOutbound = direction === "outbound";
    const button = root?.querySelector?.(isOutbound ? "[data-action='market-outbound-book']" : "[data-action='market-buy']");
    if (!button) return;
    const selector = isOutbound ? "[data-market-outbound-quantity]" : "[data-market-quantity]";
    const hasInvalid = [...(root.querySelectorAll?.(selector) ?? [])].some((field) => this._isFieldQuantityInvalid(field));
    const draft = isOutbound ? this.outboundQuantities : this.quantities;
    const baseCanConfirm = button.dataset?.marketCanOrder == null
      ? button.dataset?.marketCanConfirm === "true"
      : button.dataset.marketCanOrder === "true" && Object.values(draft).some((qty) => qty > 0);
    button.disabled = hasInvalid || !baseCanConfirm;
  }

  _invalidQuantity(field, root = this.element) {
    const invalid = this._isFieldQuantityInvalid(field);
    const hint = field.closest(".fbls-market-quantity")?.querySelector?.("[data-market-integer-hint]");
    if (hint) hint.hidden = !invalid;
    field.setAttribute?.("aria-invalid", String(invalid));
    if (root) {
      this._syncSubmitDisabled(root, field.matches?.("[data-market-outbound-quantity]") ? "outbound" : "inbound");
    }
    return invalid;
  }

  _onInput(event, root) {
    if (this._isStaleMarketEvent(event)) return;
    const field = event.target;
    if (field?.matches?.("[data-market-quantity], [data-market-outbound-quantity]")) {
      const outbound = field.matches("[data-market-outbound-quantity]");
      if (!field.disabled && !this._invalidQuantity(field, null)) {
        const draft = outbound ? this.outboundQuantities : this.quantities;
        this._saveQuantity(draft, outbound ? field.dataset.resourceId : field.dataset.offerId, field.value, field.max);
      }
      this._syncSubmitDisabled(root, outbound ? "outbound" : "inbound");
      return;
    }
    const search = event.target?.closest?.("[data-market-search]");
    if (!search || !root.contains(search)) return;
    this.search = String(search.value ?? "");
    this._applyFilters(root);
  }

  _applyFilters(root) {
    const search = String(this.search ?? "").trim().toLocaleLowerCase("ru");
    let visible = 0;
    for (const row of root.querySelectorAll?.("[data-market-offer]") ?? []) {
      const matchesKind = this.kind === "all" || row.dataset.marketKind === this.kind;
      const matchesSearch = !search || String(row.dataset.marketSearchText ?? "").includes(search);
      row.hidden = !(matchesKind && matchesSearch);
      if (!row.hidden) visible += 1;
    }
    const count = root.querySelector?.("[data-market-visible-count]");
    if (count) count.textContent = String(visible);
  }

  async _onBuy() { return this._openTransport("inbound"); }

  async _onBookOutbound() { return this._openTransport("outbound"); }

  async _onEditTreasury() {
    if (!game.user?.isGM || this._treasuryDialogOpen) return;
    const holdingId = this.holdingId;
    const { holding } = findReadableHoldingEntry(SkyholdData.view(), holdingId, { fallback: false });
    if (!holding) return ui.notifications.warn("Владение недоступно.");
    const expectedCopper = copperDenominations(holding.storage?.moneyCopper).totalCopper;
    this._treasuryDialogOpen = true;
    try {
      const amount = await foundryDialogV2().prompt({
        classes: ["fbl-skyhold"],
        window: { title: "Казна" },
        content: `<p>Поселение «${escapeHtml(holding.name)}». Новая сумма заменит весь остаток казны.</p>
          <label class="fbls-field"><span>Новая сумма в медных монетах (ММ)</span>
          <input class="fbls-control" type="number" name="treasury" min="0" max="${Number.MAX_SAFE_INTEGER}" step="1" value="${expectedCopper}" required autofocus></label>`,
        ok: { label: "Установить сумму", callback: (_event, button) => button.form.elements.treasury.valueAsNumber },
        rejectClose: false
      });
      if (amount === null) return;
      const result = await editHoldingTreasury(holdingId, { amount, expectedCopper });
      if (!result?.ok) ui.notifications.warn(result?.message ?? "Владение недоступно.");
      this.requestRender({ focus: false });
    } finally {
      this._treasuryDialogOpen = false;
    }
  }

  async _openTransport(direction) {
    if (this._buyOperationPending) return;
    const selector = direction === "inbound" ? "[data-market-quantity]" : "[data-market-outbound-quantity]";
    const fields = [...(this.element?.querySelectorAll?.(selector) ?? [])];
    if (fields.some((field) => this._invalidQuantity(field))) {
      ui.notifications?.warn?.("Введите целое число единиц товара перед расчётом перевозки.");
      return;
    }
    this._buyOperationPending = true;
    try {
      const requestedMarketId = this.marketId;
      const snapshot = this._marketSnapshot();
      if (requestedMarketId && snapshot.market?.id !== requestedMarketId) {
        ui.notifications?.warn?.("Выбранный рынок больше недоступен. Обновите выбор товаров.");
        this.requestRender({ focus: false });
        return;
      }
      if (!holdingPermissionContext(snapshot.holding).canUseStorage) return;
      const effectiveRoomId = direction === "inbound" && this._selectedInboundLivestockState(snapshot.quote?.offers).onlyLivestock
        ? "outdoors"
        : this.targetRoomId;
      return await this._showTransport({ holdingId: this.holdingId, request: { direction, marketId: snapshot.market?.id,
        quantities: structuredClone(direction === "inbound" ? this.quantities : this.outboundQuantities), targetRoomId: effectiveRoomId,
        ownShipId: this.ownShipId || "" } });
    } finally { this._buyOperationPending = false; }
  }

  async _showTransport(options) {
    const { openTransportApp } = await import("./lazy-apps.js");
    return openTransportApp(options);
  }

  async _onClose(options) {
    await super._onClose(options);
    this._marketAbortController?.abort?.();
    this._outboundDisclosures.close();
    hideFloatingTooltip(this);
    SkyholdMarketApp.instances.delete(this.holdingId);
    restoreApplicationFocus(this);
  }
}

SkyholdMarketApp.DEFAULT_OPTIONS = {
  id: "fbl-skyhold-market",
  classes: ["fbl-skyhold", "fbl-skyhold-market"],
  tag: "section",
  window: { title: "Внешний рынок", icon: "fa-solid fa-store", resizable: true },
  position: { width: 1260, height: 760 }
};

SkyholdMarketApp.PARTS = {
  body: { template: `modules/${MODULE_ID}/templates/market-app.hbs` }
};
