import { FloatingTooltipsMixin } from "../common/floating-tooltip.js";
import { PendingFieldSavesMixin } from "../common/pending-field-saves.js";
import { MODULE_ID } from "../../data/constants.js";
import { SkyholdData } from "../../data/store.js";
import { assertAvailableEntityId } from "../../data/entity-identity.js";
import { normalizeEventRegionOptions } from "../../data/random-events.js";
import { normalizeMarketEconomy, normalizeMarketCountry, COUNTRY_ARRIVAL_KEYS } from "../../data/market/economy.js";
import { removedCatalogDependencies } from "../../data/catalog-dependencies.js";
import { makeId } from "../../data/utils.js";
import { weightEdit } from "../domains/demographic-fields.js";
import { countryHubContext, MARKET_TRANSPORT_MODES, presets } from "../domains/country-hub-context.js";
import { defaultOffer, defaultRule, setOfferResource, textList } from "../domains/market-editor-fields.js";
import { SkyholdResourceCatalogEditor } from "./resource-catalog-editor.js";
import { SkyholdMarketApp } from "../market-app.js";
import { refreshCatalogWindows, watchCatalog, unwatchCatalog } from "./catalog-windows.js";
import { fieldValue } from "../../core/helpers.js";
import { dispatchDelegatedAction } from "../common/delegated-events.js";
import { RenderSchedulerMixin } from "../common/render-scheduler.js";
import { bindGlobalInputGuard, bindInputGuards, unbindGlobalInputGuard } from "../../utils/input-guards.js";
import { openRouteGraphApp, openMarketCatalogEditor, openRacesEditorApp } from "../lazy-apps.js";
import { HeldActionRenderMixin } from "../common/held-action-render.js";
import { bindTabNavigation } from "../common/tab-navigation.js";
import { forgetProtectedSkyholdWindow, raiseApplicationWindow, rememberApplicationFocusReturn, restoreApplicationFocus } from "../common/window-focus-keeper.js";
import { DisclosureState } from "../common/disclosure-state.js";
import { regionFolderName, moveCatalogRegion, moveCatalogFolder, placeCatalogRegion } from "../domains/region-catalog-order.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const REGION_FIELDS = new Set(["value", "label", "catalogFolder", "aliases", "countryId", "marketSizeId", "marketSpecialtyIds", "marketConditionId", "marketTags", "marketPriceFactor", "marketAvailabilityFactor", "marketDeliveryFactor", "marketTimeFactor", "marketRiskFactor", "marketExportFactor", "marketImportFactor", "marketTaxRate", "marketEnabled", "marketLandmassId", "marketAirshipOnly", "marketTransportModes", "marketLinks", "marketMapX", "marketMapY", "marketNotes"]);
const MARKET_FACTOR_FIELDS = new Set(["marketPriceFactor", "marketAvailabilityFactor", "marketDeliveryFactor", "marketTimeFactor", "marketRiskFactor", "marketExportFactor", "marketImportFactor", "marketTaxRate"]);
const MARKET_ARRAY_FIELDS = new Set(["aliases", "marketSpecialtyIds", "marketTags", "marketTransportModes", "marketLinks"]);

function rewriteRegionReferences(data, fromValue = "", toValue = "") {
  const from = String(fromValue ?? "");
  const to = String(toValue ?? "");
  if (!from || from === to) return;
  for (const holding of data?.holdings ?? []) {
    if (!holding.overview || typeof holding.overview !== "object") holding.overview = {};
    if (String(holding?.overview?.region ?? "") === from) holding.overview.region = to;
    const tables = holding?.gm?.eventTables;
    for (const kind of ["general", "external"]) {
      for (const row of tables?.[kind]?.rows ?? []) {
        for (const dependencyKind of ["requirements", "boosts"]) {
          const rules = row?.[dependencyKind]?.rules;
          if (!Array.isArray(rules)) continue;
          if (to) {
            for (const rule of rules) {
              if (rule?.type === "region" && String(rule.value ?? "") === from) rule.value = to;
            }
          } else {
            row[dependencyKind].rules = rules.filter((rule) => !(rule?.type === "region" && String(rule.value ?? "") === from));
          }
        }
      }
    }
  }
  for (const region of data?.catalog?.eventRegions ?? []) {
    if (!Array.isArray(region.marketLinks)) continue;
    if (to) {
      const seen = new Set();
      region.marketLinks = region.marketLinks.reduce((next, link) => {
        const targetId = String(link?.regionId ?? "") === from ? to : String(link?.regionId ?? "");
        if (!targetId || targetId === String(region.value ?? "") || seen.has(targetId)) return next;
        seen.add(targetId);
        next.push(targetId === link?.regionId ? link : { ...link, regionId: targetId });
        return next;
      }, []);
    } else region.marketLinks = region.marketLinks.filter((link) => String(link?.regionId ?? "") !== from);
  }
}

export class SkyholdCountryHubApp extends FloatingTooltipsMixin(PendingFieldSavesMixin(HeldActionRenderMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))))) {
  constructor({ owner = null } = {}, options = {}) {
    super(options);
    this.owner = owner;
    this.tab = "general";
    this.countrySearch = "";
    this.previewSearch = "";
    this.regionId = "";
    this.activeSection = "overview";
    this.search = "";
    this.specialtySearch = "";
    this._weightDrafts = {};
    this._pendingRegionListScrollTop = null;
    this._disclosures = new DisclosureState();
  }

  static open({ owner, regionId, countryId, tab } = {}) {
    if (!game.user?.isGM) return;
    const app = foundry.applications?.instances?.get?.(this.DEFAULT_OPTIONS.id) ?? new this({ owner });
    if (owner) app.owner = owner;
    if (countryId) app.countryId = countryId;
    if (tab) app.tab = tab;
    if (!regionId || !app.openRegion(regionId)) app._renderAndRaise();
    return app;
  }

  _renderAndRaise() {
    const rendering = this.rendered ? this.requestRender({ focus: true }) : this.render({ force: true, focus: true });
    Promise.resolve(rendering)
      .then(() => this.rendered && raiseApplicationWindow(this))
      .catch((error) => console.error("FBL Skyhold | Страны и локации", error));
  }

  _selectDetail(regionId, section) {
    if (this.regionId === regionId && this.activeSection === section) return;
    this.regionId = regionId;
    this.activeSection = section;
    for (const key of ["region-detail", "region-specialties"]) {
      const pane = this.element?.querySelector?.(`[data-render-scroll-key="${key}"]`);
      if (pane) pane.scrollTop = 0;
    }
    const shell = this.element?.querySelector?.(".fbls-country-hub-shell");
    const detail = this.element?.querySelector?.(".fbls-region-detail");
    if (shell?.scrollTop && detail?.getBoundingClientRect) {
      shell.scrollTop += Math.min(0, detail.getBoundingClientRect().top - shell.getBoundingClientRect().top);
    }
  }

  openRegion(regionId = "") {
    if (!game.user?.isGM) return false;
    this.tab = "locations";
    this.search = "";
    const id = String(regionId ?? "");
    const match = normalizeEventRegionOptions(SkyholdData.view()?.catalog?.eventRegions, { fallback: false })
      .find((row) => String(row.value) === id);
    if (!match) return false;
    const nextCountryId = match.countryId ? match.countryId : this.countryId;
    const nextAllLocations = !match.countryId;
    if (nextCountryId !== this.countryId || nextAllLocations !== this.allLocations) {
      this._pendingRegionListScrollTop = null;
      const list = this.element?.querySelector?.('[data-render-scroll-key="region-list"]');
      if (list) list.scrollTop = 0;
    }
    this.countryId = nextCountryId;
    this.allLocations = nextAllLocations;
    this._selectDetail(id, "overview");
    this._renderAndRaise();
    return true;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    if (!game.user?.isGM) return context;
    const model = countryHubContext(SkyholdData.view(), this);
    this.countryId = model.countryId;
    if (model.page.locations) this.regionId = model.regionId;
    return { ...context, ...model };
  }

  async _saveCountry(change, id = this.countryId) {
    if (!game.user?.isGM) return;
    const saved = await SkyholdData.transaction((data, { skip }) => {
      const economy = normalizeMarketEconomy(data.catalog.marketEconomy, { locations: data.catalog.eventRegions });
      const country = economy.countries.find((row) => row.id === id);
      if (!country || change(country, economy, data) === false) return skip(false);
      data.catalog.marketEconomy = normalizeMarketEconomy(economy, { locations: data.catalog.eventRegions });
      return true;
    }, { reason: "country-catalog", scope: "catalog" });
    if (saved) {
      this._refreshOwner();
      this.requestRender({ focus: false });
    }
    return Boolean(saved);
  }

  async _countryAction(event) {
    if (!game.user?.isGM) return;
    const element = event.currentTarget;
    const { action, countryId, tab, kind, rowId, ownerId, preset, organizationId } = element.dataset;
    if (action === "open-races-editor") return openRacesEditorApp({ countryId: this.countryId });
    if (action === "open-market-catalog") return openMarketCatalogEditor({ organizationId });
    if (action === "country-tab" || action === "country-select") {
      rememberApplicationFocusReturn(this, element);
      if (action === "country-tab" ? this.tab !== tab : this.countryId !== countryId || this.allLocations) {
        if (action === "country-tab" && this.tab === "locations") {
          const list = this.element?.querySelector?.('[data-render-scroll-key="region-list"]');
          if (list) this._pendingRegionListScrollTop = Number(list.scrollTop) || 0;
        }
        if (action === "country-select") this._pendingRegionListScrollTop = null;
        const selectors = action === "country-select"
          ? [".fbls-country-page", ".fbls-country-hub-shell", '[data-render-scroll-key="region-list"]']
          : [".fbls-country-page", ".fbls-country-hub-shell"];
        for (const selector of selectors) {
          const pane = this.element?.querySelector?.(selector);
          if (pane) pane.scrollTop = 0;
        }
        if (action === "country-select") this._selectDetail("", this.activeSection);
      }
    }
    if (action === "country-tab") this.tab = tab;
    if (action === "country-select") {
      this.countryId = countryId;
      this.allLocations = false;
      this.search = this.previewSearch = "";
    }
    if (action === "country-add") {
      const id = makeId("country", 12);
      await SkyholdData.transaction((data) => {
        const economy = normalizeMarketEconomy(data.catalog.marketEconomy, { locations: data.catalog.eventRegions });
        economy.countries.push(normalizeMarketCountry({ id, label: "Новое государство" }));
        data.catalog.marketEconomy = economy;
      }, { reason: "country-catalog:add", scope: "catalog" });
      this.countryId = id;
      this.tab = "general";
      this.countrySearch = "";
      this._pendingRegionListScrollTop = null;
      this._refreshOwner();
    }
    if (action === "weight-add" || action === "weight-remove") {
      const targetCountryId = this.countryId;
      const groupKey = element.closest("[data-weight-group]")?.dataset?.weightGroup;
      const draftKey = groupKey && targetCountryId ? `${targetCountryId}:${groupKey}` : "";
      const draftSnapshot = draftKey ? this._weightDrafts[draftKey] : undefined;
      const edit = weightEdit(element);
      const saved = await this._saveCountry((country) => edit(country.population), targetCountryId);
      if (saved && action === "weight-add" && draftKey && this._weightDrafts[draftKey] === draftSnapshot) {
        delete this._weightDrafts[draftKey];
      }
      return saved;
    }
    if (action === "arrival-preset") return this._saveCountry(({ arrivals }) => {
      arrivals.arrivalWeights = Object.fromEntries(COUNTRY_ARRIVAL_KEYS.map((key, index) => [key, presets[preset].weights[index]]));
    });
    if (action === "market-economy-pick-resource") return SkyholdResourceCatalogEditor.pick({
      selectedId: element.dataset.resourceId,
      onSelect: (resource) => this._saveCountry(({ offers }) => {
        const offer = offers.find((row) => row.id === rowId);
        return Boolean(offer) && setOfferResource(offer, resource);
      }, ownerId)
    });
    if (action === "market-economy-add") return this._saveCountry((country) => {
      if (kind === "country-rule") country.rules.push(defaultRule());
      else country.offers.push({ ...defaultOffer(), forceAvailable: true, ubiquity: "specialized" });
    });
    if (action === "market-economy-delete") {
      if (kind === "country") {
        const rawLabel = element.dataset.label || rowId;
        const safeLabel = foundry.utils?.escapeHTML?.(rawLabel) ?? String(rawLabel).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        if (!await foundry.applications.api.DialogV2.confirm({ classes: ["fbl-skyhold"], window: { title: "Удаление государства" }, content: `<p>Удалить государство «${safeLabel}»? Связи организаций с этим государством будут сняты. Если у государства остались локации, удаление будет отменено.</p>` })) return;
        const deleted = await this._saveCountry((country, economy, data) => {
          const hasLocations = (data.catalog?.eventRegions ?? []).some((loc) => String(loc?.countryId ?? "") === country.id);
          if (hasLocations) {
            ui.notifications.warn("Сначала переназначьте или удалите локации этого государства.");
            return false;
          }
          economy.countries = economy.countries.filter((row) => row !== country);
          for (const org of economy.organizations ?? []) {
            for (const roleKey of ["merchant", "buyer", "carrier"]) {
              if (Array.isArray(org?.[roleKey]?.countryShares)) {
                org[roleKey].countryShares = org[roleKey].countryShares.filter((share) => String(share?.countryId ?? "") !== country.id);
              }
            }
          }
          const next = { ...data, catalog: { ...data.catalog, marketEconomy: economy } };
          if (removedCatalogDependencies(data, next).length) {
            ui.notifications.warn("Сначала переназначьте оставшиеся ссылки на это государство.");
            return false;
          }
        }, rowId);
        if (deleted && this.countryId === rowId) {
          this.countryId = "";
          this._pendingRegionListScrollTop = null;
          this.requestRender({ focus: false });
        }
        return;
      }
      return this._saveCountry((country) => {
        const key = kind === "country-rule" ? "rules" : "offers";
        country[key] = country[key].filter((row) => row.id !== rowId);
      }, ownerId);
    }
    this.requestRender({ focus: false });
  }

  _countryChange(field) {
    if (!game.user?.isGM) return;
    const { viewField, economyField, scope, ownerId, rowId, arrival, archetype } = field.dataset;
    if (viewField) {
      this[viewField] = fieldValue(field);
      if (viewField === "allLocations") {
        this._pendingRegionListScrollTop = null;
        const list = this.element?.querySelector?.('[data-render-scroll-key="region-list"]');
        if (list) list.scrollTop = 0;
      }
      return this.requestRender({ focus: false });
    }
    if (field.hasAttribute("data-weight-name")) {
      const edit = weightEdit(field);
      return this._saveCountry((country) => edit(country.population)).then((saved) => {
        if (!saved) this.requestRender({ focus: false });
        return saved;
      });
    }
    const value = field.hasAttribute("data-list") ? textList(field.value) : fieldValue(field);
    return this._saveCountry((country) => {
      if (arrival) country.arrivals[arrival] = Number(value);
      else if (archetype) country.arrivals.arrivalWeights[archetype] = Number(value);
      else {
        const target = scope === "country" ? country : country[scope === "country-rule" ? "rules" : "offers"].find((row) => row.id === rowId);
        if (!target || !economyField) return false;
        target[economyField] = economyField === "priceOverrideCopper" && !field.value ? null : value;
      }
    }, ownerId);
  }

  _filterHub(root, key) {
    const query = this[key].trim().toLocaleLowerCase("ru");
    for (const row of root.querySelectorAll(`[data-filter="${key}"]`)) {
      row.hidden = !row.dataset.searchText.toLocaleLowerCase("ru").includes(query);
    }
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    watchCatalog(this);
    this._bindEvents(root);
    bindInputGuards(root);
    bindGlobalInputGuard(this, root);
    if (this._pendingRegionListScrollTop !== null) {
      const regionList = root.querySelector?.('[data-render-scroll-key="region-list"]');
      if (regionList) {
        regionList.scrollTop = this._pendingRegionListScrollTop;
        this._pendingRegionListScrollTop = null;
      }
    }
    restoreApplicationFocus(this, { root });
  }

  _bindEvents(root) {
    this._delegatedAbortController?.abort?.();
    const controller = new AbortController();
    this._delegatedAbortController = controller;
    bindTabNavigation(this, root, { signal: controller.signal });
    const actions = {
      "region-catalog-add": "_onAddRegionOption",
      "region-catalog-delete": "_onDeleteRegionOption",
      "region-graph-open": "_onOpenRouteGraph",
      "region-catalog-select": "_onSelectRegion",
      "region-editor-section": "_onSelectSection",
      "region-catalog-move": "_onMoveRegion", "region-folder-move": "_onMoveFolder"
    };

    root.addEventListener("click", (event) => {
      const element = event.target?.closest?.("[data-action]");
      if (!element || !root.contains(element)) return;
      dispatchDelegatedAction(this, event, element, actions[element.dataset.action] ?? "_countryAction");
    }, { signal: controller.signal });

    root.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.matches("[data-view-field], [data-weight-name], [data-arrival], [data-archetype], [data-economy-field]")) {
        dispatchDelegatedAction(this, event, target, () => this._countryChange(target));
        return;
      }
      const transport = target.closest?.("[data-region-transport-mode]");
      if (transport && root.contains(transport)) {
        dispatchDelegatedAction(this, event, transport, (e) => this._onTransportModeChange(e, transport));
        return;
      }
      const specialty = target.closest?.("[data-region-specialty-id]");
      if (specialty && root.contains(specialty)) {
        dispatchDelegatedAction(this, event, specialty, (e) => this._onSpecialtyChange(e, specialty));
        return;
      }
      const field = target.closest?.("[data-region-catalog-field]");
      if (field && root.contains(field)) dispatchDelegatedAction(this, event, field, (e) => this._onRegionCatalogFieldChange(e, field));
    }, { signal: controller.signal });
    globalThis.window?.addEventListener?.("keydown", (event) => {
      if (event.key !== "Enter") return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !root.contains(target) || !target.matches("[data-new-name], [data-new-weight]")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const addBtn = target.closest("[data-weight-group]")?.querySelector('button[data-action="weight-add"]');
      if (addBtn) addBtn.click();
    }, { capture: true, signal: controller.signal });
    const trackDraft = (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches("[data-new-name], [data-new-weight]")) return;
      const group = target.closest("[data-weight-group]");
      const groupKey = group?.dataset?.weightGroup;
      if (!groupKey || !this.countryId) return;
      this._weightDrafts[`${this.countryId}:${groupKey}`] = {
        name: String(group.querySelector("[data-new-name]")?.value ?? ""),
        weight: String(group.querySelector("[data-new-weight]")?.value ?? "10")
      };
    };
    root.addEventListener("change", trackDraft, { signal: controller.signal });
    root.addEventListener("input", (event) => {
      trackDraft(event);
      const key = event.target.getAttribute("data-hub-search");
      if (key) {
        this[key] = event.target.value;
        return this._filterHub(root, key);
      }
      const specialtyField = event.target?.closest?.("[data-region-specialty-search]");
      if (specialtyField && root.contains(specialtyField)) {
        this.specialtySearch = String(specialtyField.value ?? "");
        this._applySpecialtySearch(root, this.specialtySearch);
        return;
      }
      const field = event.target?.closest?.("[data-region-search]");
      if (!field || !root.contains(field)) return;
      this.search = String(field.value ?? "");
      this._applySearch(root, this.search);
    }, { signal: controller.signal });
    root.addEventListener("dragstart", (event) => {
      const row = event.target.closest?.("[draggable][data-region-id]");
      if (!game.user?.isGM || !row || !root.contains(row) || !event.dataTransfer) return;
      event.dataTransfer.setData("application/x-fbl-skyhold-region", row.dataset.regionId);
      event.dataTransfer.effectAllowed = "move";
    }, { signal: controller.signal });
    root.addEventListener("dragover", (event) => {
      if (game.user?.isGM && event.target.closest?.("[data-region-folder]") && [...(event.dataTransfer?.types ?? [])].includes("application/x-fbl-skyhold-region")) event.preventDefault();
    }, { signal: controller.signal });
    root.addEventListener("drop", (event) => {
      const folder = event.target.closest?.("[data-region-folder]"), id = event.dataTransfer?.getData("application/x-fbl-skyhold-region");
      if (!game.user?.isGM || !folder || !root.contains(folder) || !id) return;
      event.preventDefault();
      const target = event.target.closest?.("[draggable][data-region-id]");
      dispatchDelegatedAction(this, event, folder, () => this._saveOrder((rows) => placeCatalogRegion(rows, id, { beforeId: target?.dataset.regionId, folder: folder.dataset.regionFolder })));
    }, { signal: controller.signal });
    this._filterHub(root, "countrySearch");
    this._filterHub(root, "previewSearch");
    this._disclosures.bind(root);
    this._applySearch(root, this.search);
    this._applySpecialtySearch(root, this.specialtySearch);
  }

  _applySpecialtySearch(root, value = "") {
    const query = String(value ?? "").trim().toLocaleLowerCase("ru");
    let visible = 0;
    for (const card of root?.querySelectorAll?.("[data-region-specialty-search-text]") ?? []) {
      const haystack = String(card.dataset.regionSpecialtySearchText ?? "").toLocaleLowerCase("ru");
      const show = !query || haystack.includes(query);
      card.hidden = !show;
      if (show) visible += 1;
    }
    for (const group of root?.querySelectorAll?.("[data-region-specialty-group]") ?? []) group.hidden = ![...group.querySelectorAll("[data-region-specialty-search-text]")].some((row) => !row.hidden);
    const count = root?.querySelector?.("[data-region-specialty-visible-count]");
    if (count) count.textContent = String(visible);
  }

  _applySearch(root, value = "") {
    const query = String(value ?? "").trim().toLocaleLowerCase("ru");
    const folders = [...(root?.querySelectorAll?.("[data-region-folder]") ?? [])];
    if (query) {
      this._folderSearchState ??= new Map();
      for (const folder of folders) {
        const key = folder.dataset.fblsDisclosure;
        if (!this._folderSearchState.has(key)) this._folderSearchState.set(key, folder.open);
      }
    }
    let visible = 0;
    for (const card of root?.querySelectorAll?.("[data-region-search-text]") ?? []) {
      const show = !query || String(card.dataset.regionSearchText ?? "").includes(query);
      card.hidden = !show;
      if (show) visible += 1;
    }
    const count = root?.querySelector?.("[data-region-visible-count]");
    if (count) count.textContent = String(visible);
    for (const folder of folders) {
      folder.hidden = ![...folder.querySelectorAll("[data-region-search-text]")].some((row) => !row.hidden);
      if (query && !folder.hidden) folder.open = true;
      else if (!query && this._folderSearchState?.has(folder.dataset.fblsDisclosure)) {
        folder.open = this._folderSearchState.get(folder.dataset.fblsDisclosure);
        this._disclosures.states.set(folder.dataset.fblsDisclosure, folder.open);
      }
    }
    if (!query) this._folderSearchState = null;
  }

  async _saveOrder(change) {
    if (!game.user?.isGM) return;
    const saved = await this._trackFieldSave(SkyholdData.transaction((data, { skip }) => {
      const rows = normalizeEventRegionOptions(data.catalog?.eventRegions, { fallback: false });
      if (!change(rows)) return skip(false);
      data.catalog.eventRegions = rows;
      return true;
    }, { reason: "region-catalog:order", scope: "catalog" }));
    if (saved) { this._refreshOwner(); this.requestRender({ focus: false }); }
  }

  async _onMoveRegion(event) {
    event.preventDefault(); const target = event.target.closest("[data-action]");
    rememberApplicationFocusReturn(this, target.closest(".fbls-region-list-row")?.querySelector('[data-action="region-catalog-select"]'));
    return this._saveOrder((rows) => moveCatalogRegion(rows, target.dataset.regionId, Number(target.dataset.delta)));
  }

  async _onMoveFolder(event) {
    event.preventDefault(); const target = event.target.closest("[data-action]");
    rememberApplicationFocusReturn(this, target.closest("[data-region-folder]")?.querySelector("summary"));
    return this._saveOrder((rows) => moveCatalogFolder(rows, target.dataset.folder, Number(target.dataset.delta)));
  }

  _onSelectRegion(event) {
    event.preventDefault();
    rememberApplicationFocusReturn(this, event.currentTarget);
    this._selectDetail(String(event.currentTarget?.dataset?.regionId ?? ""), this.activeSection);
    this.requestRender({ focus: false });
  }

  _onSelectSection(event) {
    event.preventDefault();
    rememberApplicationFocusReturn(this, event.currentTarget);
    const section = String(event.currentTarget?.dataset?.section ?? "overview");
    this._selectDetail(this.regionId, ["overview", "economy", "logistics"].includes(section) ? section : "overview");
    this.requestRender({ focus: false });
  }

  async _onOpenRouteGraph(event) {
    event.preventDefault();
    if (game.user?.isGM) await openRouteGraphApp({ owner: this });
  }

  _refreshOwner() {
    this._ownerNeedsRefresh = true;
    refreshCatalogWindows(this);
    SkyholdMarketApp.rerenderOpen();
  }

  async _onAddRegionOption(event) {
    event.preventDefault();
    event.stopPropagation();
    if (!game.user?.isGM) return;
    const targetCountryId = String(this.countryId ?? "");
    const saved = await SkyholdData.transaction((data) => {
      if (!data.catalog || typeof data.catalog !== "object") data.catalog = {};
      const rows = normalizeEventRegionOptions(data.catalog.eventRegions, { fallback: false });
      let index = rows.length + 1;
      let value = `region-${index}`;
      const existing = new Set(rows.map((row) => String(row.value ?? "")));
      while (existing.has(value)) {
        index += 1;
        value = `region-${index}`;
      }
      const economy = normalizeMarketEconomy(data.catalog.marketEconomy, { locations: rows });
      const resolvedCountryId = economy.countries.some((row) => row.id === targetCountryId)
        ? targetCountryId
        : (economy.countries[0]?.id || value);
      rows.push({ value, label: "Новая рыночная локация", aliases: [], countryId: resolvedCountryId, marketSizeId: "town", marketSpecialtyIds: [], marketConditionId: "" });
      data.catalog.eventRegions = normalizeEventRegionOptions(rows, { fallback: false });
      return value;
    }, { reason: "region-catalog:add", scope: "catalog" });
    if (!saved) return;
    this.search = "";
    this._selectDetail(String(saved), "overview");
    this._refreshOwner();
    this.requestRender({ focus: false });
  }

  async _onDeleteRegionOption(event) {
    event.preventDefault();
    event.stopPropagation();
    if (!game.user?.isGM) return;
    const regionId = String(event.currentTarget?.dataset?.regionId ?? this.regionId);
    if (!regionId) return;
    const currentRegion = (SkyholdData.view()?.catalog?.eventRegions ?? []).find((row) => String(row?.value ?? "") === regionId);
    if (currentRegion && foundry.applications?.api?.DialogV2?.confirm) {
      const rawLabel = currentRegion.label || currentRegion.value;
      const safeLabel = foundry.utils?.escapeHTML?.(rawLabel) ?? String(rawLabel).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        classes: ["fbl-skyhold"],
        window: { title: "Удаление локации" },
        content: `<p>Удалить локацию «${safeLabel}»? Входящие маршруты и привязки к ней будут очищены (новые маршруты не создаются).</p>`
      });
      if (!confirmed) return;
    }
    const saved = await SkyholdData.transaction((data, { skip }) => {
      if (!data.catalog || typeof data.catalog !== "object") data.catalog = {};
      const rows = normalizeEventRegionOptions(data.catalog.eventRegions, { fallback: false });
      const index = rows.findIndex((row) => String(row.value) === regionId);
      const removed = rows[index];
      if (!removed) return skip(false);
      rows.splice(index, 1);
      const nextRows = normalizeEventRegionOptions(rows, { fallback: false });
      data.catalog.eventRegions = nextRows;
      rewriteRegionReferences(data, removed.value, "");
      const sameCountry = removed.countryId ? nextRows.find((row) => row.countryId === removed.countryId) : null;
      return sameCountry?.value ?? nextRows[0]?.value ?? "";
    }, { reason: "region-catalog:delete", scope: "both" });
    if (saved === false) return;
    this._selectDetail(String(saved ?? ""), this.activeSection);
    this._refreshOwner();
    this.requestRender({ focus: false });
  }

  async _onRegionCatalogFieldChange(event, field) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const regionId = String(field.dataset.regionId ?? this.regionId);
    const key = String(field.dataset.regionCatalogField ?? "");
    if (!regionId || !REGION_FIELDS.has(key)) return;
    const rawFieldValue = field.value;
    const value = MARKET_FACTOR_FIELDS.has(key) && String(rawFieldValue ?? "").trim() === "" ? "" : fieldValue(field);
    const saved = await SkyholdData.transaction((data, { skip }) => {
      if (!data.catalog || typeof data.catalog !== "object") data.catalog = {};
      const rows = normalizeEventRegionOptions(data.catalog.eventRegions, { fallback: false });
      const index = rows.findIndex((row) => String(row.value) === regionId);
      const row = rows[index];
      if (!row) return skip(false);
      const previousValue = String(row.value ?? "");
      if (key === "value") assertAvailableEntityId(rows, value, { key: "value", current: row });
      if (key === "catalogFolder") {
        if (regionFolderName(value) === regionFolderName(row.catalogFolder)) return skip(false);
        placeCatalogRegion(rows, regionId, { folder: value });
      } else row[key] = MARKET_ARRAY_FIELDS.has(key) || MARKET_FACTOR_FIELDS.has(key) || ["marketEnabled", "marketAirshipOnly"].includes(key) ? value : String(value ?? "").trim();
      const nextRows = normalizeEventRegionOptions(rows, { fallback: false });
      data.catalog.eventRegions = nextRows;
      if (key === "value") rewriteRegionReferences(data, previousValue, nextRows[index]?.value ?? "");
      if (key === "value") return nextRows[index]?.value ?? previousValue;
      if (key === "label") return nextRows[index]?.label ?? previousValue;
      return true;
    }, { reason: `region-catalog:${key}`, scope: key === "value" ? "both" : "catalog" }).catch((error) => {
      if (error.code !== "conflict") throw error;
      if (key === "value" && field.value === rawFieldValue) field.value = regionId;
      ui.notifications.warn(error.message);
      return false;
    });
    if (!saved) return;
    const nextRegionId = key === "value" ? String(saved) : regionId;
    const nextValue = key === "label" ? String(saved) : value;
    if (key === "label" && "value" in field && field.value === rawFieldValue && field.value !== nextValue) field.value = nextValue;
    this._syncEditedRegionUi({ key, value: nextValue, regionId, nextRegionId });
    if (key === "value") this.regionId = nextRegionId;
    this._refreshOwner();
    if (["catalogFolder", "countryId", "marketSizeId", "marketConditionId"].includes(key)) this.requestRender({ focus: false });
  }

  _syncEditedRegionUi({ key, value, regionId, nextRegionId }) {
    const root = this.element;
    if (!root) return;
    const card = Array.from(root.querySelectorAll("[data-region-id]")).find((row) => row.matches?.(".fbls-region-card") && String(row.dataset.regionId) === regionId);
    if (key === "label" || key === "value") {
      const row = card?.closest?.("[data-region-search-text]");
      const cardLabel = card?.querySelector?.(".fbls-region-card-copy strong");
      const oldLabel = cardLabel?.textContent ?? "";
      const label = key === "label" ? String(value ?? "") : oldLabel;
      if (row) {
        // The catalogue index starts with ID and label. Keep folder, aliases and market terms intact.
        const currentSearch = String(row.dataset.regionSearchText ?? "");
        const oldPrefix = [regionId, oldLabel].filter(Boolean).join(" ").toLocaleLowerCase("ru");
        const nextPrefix = [nextRegionId, label].filter(Boolean).join(" ").toLocaleLowerCase("ru");
        const hasPrefix = oldPrefix && (currentSearch === oldPrefix || currentSearch.startsWith(`${oldPrefix} `));
        const suffix = hasPrefix ? currentSearch.slice(oldPrefix.length) : (currentSearch ? ` ${currentSearch}` : "");
        row.dataset.regionSearchText = nextPrefix + suffix;
      }
      if (key === "label") {
        const heroLabel = root.querySelector(".fbls-region-detail-hero h3");
        if (cardLabel) cardLabel.textContent = label;
        if (heroLabel) heroLabel.textContent = label;
        if (card) {
          const currentTip = String(card.dataset.fblsTooltip ?? "");
          card.dataset.fblsTooltip = oldLabel && currentTip.startsWith(oldLabel)
            ? label + currentTip.slice(oldLabel.length)
            : label;
        }
      } else {
        for (const element of root.querySelectorAll("[data-region-id]")) {
          if (String(element.dataset.regionId) === regionId) element.dataset.regionId = nextRegionId;
        }
        if (card) card.dataset.id = nextRegionId;
      }
      if (this.search) this._applySearch(root, this.search);
    } else if (key === "marketEnabled" && card) {
      card.classList.toggle("is-disabled", !Boolean(value));
      const icon = card.querySelector(".fbls-region-card-state i");
      icon?.classList.toggle("fa-check", Boolean(value));
      icon?.classList.toggle("fa-pause", !Boolean(value));
    }
  }

  async _onTransportModeChange(event, field) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const regionId = String(field.dataset.regionId ?? this.regionId);
    const mode = String(field.dataset.regionTransportMode ?? "");
    if (!regionId || !MARKET_TRANSPORT_MODES.some((row) => row.value === mode)) return;
    const saved = await SkyholdData.transaction((data, { skip }) => {
      const rows = normalizeEventRegionOptions(data?.catalog?.eventRegions, { fallback: false });
      const row = rows.find((item) => String(item.value) === regionId);
      if (!row) return skip(false);
      const modes = new Set(row.marketTransportModes ?? []);
      if (field.checked) modes.add(mode);
      else modes.delete(mode);
      row.marketTransportModes = [...modes];
      data.catalog.eventRegions = normalizeEventRegionOptions(rows, { fallback: false });
      return true;
    }, { reason: `region-catalog:transport:${mode}`, scope: "catalog" });
    if (saved) this._refreshOwner();
  }

  async _onSpecialtyChange(event, field) {
    event.preventDefault();
    if (!game.user?.isGM) return;
    const regionId = String(field.dataset.regionId ?? this.regionId);
    const specialtyId = String(field.dataset.regionSpecialtyId ?? "");
    if (!regionId || !specialtyId) return;
    const checked = Boolean(field.checked);
    const saved = await SkyholdData.transaction((data, { skip }) => {
      const rows = normalizeEventRegionOptions(data?.catalog?.eventRegions, { fallback: false });
      const row = rows.find((item) => String(item.value) === regionId);
      if (!row) return skip(false);
      const specialtyIds = new Set(row.marketSpecialtyIds ?? []);
      if (checked) specialtyIds.add(specialtyId);
      else specialtyIds.delete(specialtyId);
      row.marketSpecialtyIds = [...specialtyIds];
      data.catalog.eventRegions = normalizeEventRegionOptions(rows, { fallback: false });
      return { count: data.catalog.eventRegions.find((item) => item.value === regionId)?.marketSpecialtyIds?.length ?? 0 };
    }, { reason: `region-catalog:specialty:${specialtyId}`, scope: "catalog" });
    if (saved) {
      this._refreshOwner();
      field.closest?.("label")?.classList?.toggle?.("is-selected", checked);
      const badge = this.element?.querySelector?.("[data-region-specialty-count], .fbls-region-link-badge");
      if (badge?.lastChild) badge.lastChild.textContent = ` ${saved.count} выбрано`;
    }
  }

  async _onClose(options) {
    forgetProtectedSkyholdWindow(this.element);
    this._pendingRegionListScrollTop = null;
    unwatchCatalog(this);
    await super._onClose(options);
    this._delegatedAbortController?.abort?.();
    this._disclosures.close();
    this._delegatedAbortController = null;
    unbindGlobalInputGuard(this);
    if (this._ownerNeedsRefresh) this.owner?.requestRender?.({ focus: false });
  }
}

SkyholdCountryHubApp.DEFAULT_OPTIONS = {
  id: "fbl-skyhold-country-hub",
  classes: ["fbl-skyhold", "fbl-skyhold-country-hub"],
  tag: "section",
  window: {
    title: "Страны и локации",
    icon: "fa-solid fa-map-location-dot",
    resizable: true
  },
  position: {
    width: 1240,
    height: 700
  }
};

SkyholdCountryHubApp.PARTS = {
  body: {
    template: `modules/${MODULE_ID}/templates/country-hub-app.hbs`
  }
};
