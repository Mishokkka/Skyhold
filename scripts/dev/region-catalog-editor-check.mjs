import Handlebars from "handlebars";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SkyholdData } from "../data/store.js";
import { normalizeEventRegionOptions } from "../data/random-events.js";
import { regionCatalogGroups, moveCatalogRegion, moveCatalogFolder, placeCatalogRegion } from "../apps/domains/region-catalog-order.js";
import { HeldActionRenderMixin } from "../apps/common/held-action-render.js";

globalThis.foundry = { applications: { api: {
  ApplicationV2: class { get state() { return 0; } async _prepareContext() { return {}; } async _onRender() {} async _preClose() {} async _onClose() {} }, HandlebarsApplicationMixin: (Base) => Base
} } };
const { SkyholdCountryHubApp } = await import("../apps/editors/country-hub-app.js");
const data = { catalog: { eventRegions: [{ value: "port", label: "Port", marketSpecialtyIds: [], marketLinks: [] }] } };
const originalView = SkyholdData.view;
const originalTransaction = SkyholdData.transaction;
const originalGame = globalThis.game;
SkyholdData.view = () => data;
let committedTransactions = 0;
SkyholdData.transaction = async (callback) => {
  let skipped = false;
  const result = await callback(data, { skip: (value) => { skipped = true; return value; } });
  if (!skipped) committedTransactions++;
  return result;
};
globalThis.game = { user: { isGM: true } };
let ownerRenders = 0;
try {
  const app = new SkyholdCountryHubApp({ owner: { requestRender: () => ownerRenders++ } });
  app.tab = "locations";
  app.allLocations = true;
  app.regionId = "port";
  const badge = { lastChild: { textContent: "" } };
  app.element = { querySelector: () => badge, querySelectorAll: () => [] };
  const field = { dataset: { regionId: "port", regionSpecialtyId: "coastal-fishery" }, checked: true };
  const highlights = [];
  field.closest = (selector) => selector === "label" && { classList: { toggle: (...args) => highlights.push(args) } };
  const requestRender = app.requestRender;
  app.requestRender = () => assert.fail("specialty saves must update the existing controls");
  await app._onSpecialtyChange({ preventDefault() {} }, field);
  assert.deepEqual(data.catalog.eventRegions[0].marketSpecialtyIds, ["coastal-fishery"]);
  assert.equal(ownerRenders, 0, "specialty changes must not rebuild the parent window during editing");
  assert.match(badge.lastChild.textContent, /1 выбрано/);
  field.checked = false;
  await app._onSpecialtyChange({ preventDefault() {} }, field);
  assert.deepEqual(highlights, [["is-selected", true], ["is-selected", false]]);
  assert.match(badge.lastChild.textContent, /0 выбрано/);
  app.requestRender = requestRender;
  await app._onClose({});
  assert.equal(ownerRenders, 1, "closing after edits refreshes the parent once");
  const template = readFileSync("templates/country-hub-app.hbs", "utf8");
  for (const key of ["region-list", "region-detail", "region-specialties"]) {
    assert.ok(template.includes('data-render-scroll-key="' + key + '"'), key + " scroll must survive renders");
  }
  {
    const editor = new SkyholdCountryHubApp();
    const row = { dataset: { regionId: "port", regionSearchText: "port порт страна город гавань" } };
    const title = { textContent: "Порт" }, subtitle = { textContent: "Страна · Город" }, hero = {};
    const card = {
      dataset: { regionId: "port", id: "port", fblsTooltip: "Порт · Страна" },
      matches: (selector) => selector === ".fbls-region-card",
      closest: (selector) => selector === "[data-region-search-text]" && row,
      querySelector: (selector) => ({ ".fbls-region-card-copy strong": title, ".fbls-region-card-copy small": subtitle })[selector]
    };
    const input = { dataset: { regionId: "port" } };
    const nodes = [row, card, input];
    editor.element = {
      querySelectorAll: (selector) => selector === "[data-region-id]" ? nodes : [],
      querySelector: (selector) => selector === ".fbls-region-detail-hero h3" ? hero : null
    };
    editor._syncEditedRegionUi({ key: "value", regionId: "port", nextRegionId: "bay" });
    assert.equal(subtitle.textContent, "Страна · Город");
    assert.ok(nodes.every((node) => node.dataset.regionId === "bay"));
    assert.equal(card.dataset.id, "bay");
    assert.equal(row.dataset.regionSearchText, "bay порт страна город гавань");
    editor._syncEditedRegionUi({ key: "label", regionId: "bay", nextRegionId: "bay", value: "Бухта" });
    assert.equal(title.textContent, "Бухта");
    assert.equal(hero.textContent, "Бухта");
    assert.equal(card.dataset.fblsTooltip, "Бухта · Страна");
    assert.equal(row.dataset.regionSearchText, "bay бухта страна город гавань");

    // Edge case: empty prior label and missing tooltip must not slice off next search token or throw.
    title.textContent = "";
    delete card.dataset.fblsTooltip;
    row.dataset.regionSearchText = "bay страна город";
    editor._syncEditedRegionUi({ key: "label", regionId: "bay", nextRegionId: "bay", value: "Гавань" });
    assert.equal(row.dataset.regionSearchText, "bay гавань страна город");
    assert.equal(card.dataset.fblsTooltip, "Гавань");

    const keys = ["region-list", "region-detail", "region-specialties"];
    const panes = keys.map(() => ({ scrollTop: 42 }));
    const page = { scrollTop: 80 };
    editor.element.querySelector = (selector) => selector === ".fbls-country-page" ? page
      : panes[keys.findIndex((key) => selector === `[data-render-scroll-key="${key}"]`)];
    const snapshots = [];
    const renderOptions = [];
    editor.requestRender = (opts) => {
      renderOptions.push(opts);
      snapshots.push(panes.map((pane) => pane.scrollTop));
    };
    const event = (dataset) => ({ currentTarget: { dataset }, preventDefault() {}, stopPropagation() {} });
    editor._onSelectRegion(event({ regionId: "port" }));
    panes[1].scrollTop = 90;
    panes[2].scrollTop = 75;
    editor._onSelectRegion(event({ regionId: "port" }));
    editor._onSelectSection(event({ section: "economy" }));
    assert.deepEqual(snapshots, [[42, 0, 0], [42, 90, 75], [42, 0, 0]]);
    await editor._countryAction(event({ action: "country-tab", tab: "population" }));
    assert.equal(page.scrollTop, 0);
    assert.equal(panes[0].scrollTop, 42, "switching tab within same country keeps region-list scroll state");
    page.scrollTop = 50;
    await editor._countryAction(event({ action: "country-select", countryId: "home" }));
    assert.equal(page.scrollTop, 0);
    assert.equal(panes[0].scrollTop, 0, "switching country resets region-list scroll to top");
    editor.rendered = true;
    editor._renderAndRaise();
    assert.deepEqual(renderOptions.at(-1), { focus: true }, "reopening rendered country hub must request focused render");
    editor.rendered = false;

    // Real RenderScheduler round-trip: leaving locations -> intermediate tabs -> returning to locations
    // preserves region-list scrollTop for the same country, while switching country resets it to 0.
    const originalWindow = globalThis.window;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const live = new SkyholdCountryHubApp();
    try {
      live.countryId = "home";
      live.tab = "locations";
      live.rendered = true;
      const makeDom = (tabName) => {
        const regionList = tabName === "locations" ? { dataset: { renderScrollKey: "region-list" }, scrollTop: 0, scrollLeft: 0 } : null;
        const countryPage = tabName !== "locations" ? { dataset: { renderScrollKey: `country-${live.countryId}` }, scrollTop: 0, scrollLeft: 0 } : null;
        const scrollNodes = [regionList, countryPage].filter(Boolean);
        return {
          regionList,
          countryPage,
          addEventListener() {},
          contains: () => false,
          querySelector: (selector) => {
            if (selector === '[data-render-scroll-key="region-list"]') return regionList;
            if (selector === ".fbls-country-page") return countryPage;
            return null;
          },
          querySelectorAll: (selector) => selector === "[data-render-scroll-key]" ? scrollNodes : []
        };
      };
      live.element = makeDom("locations");
      live.render = async () => {
        live.element = makeDom(live.tab);
        await live._onRender({}, {});
        return live;
      };
      live.element.regionList.scrollTop = 42;
      await live._countryAction(event({ action: "country-tab", tab: "population" }));
      await live._queuedRenderPromise;
      assert.equal(live.element.regionList, null, "population tab must not contain region-list");
      await live._countryAction(event({ action: "country-tab", tab: "economy" }));
      await live._queuedRenderPromise;
      await live._countryAction(event({ action: "country-tab", tab: "locations" }));
      await live._queuedRenderPromise;
      assert.equal(live.element.regionList.scrollTop, 42, "returning to locations tab of same country restores region-list scrollTop");
      await live._countryAction(event({ action: "country-tab", tab: "population" }));
      await live._queuedRenderPromise;
      await live._countryAction(event({ action: "country-select", countryId: "other" }));
      await live._queuedRenderPromise;
      await live._countryAction(event({ action: "country-tab", tab: "locations" }));
      await live._queuedRenderPromise;
      assert.equal(live.element.regionList.scrollTop, 0, "switching country via intermediate tab clears saved region-list scrollTop");
      live.element.regionList.scrollTop = 55;
      await live._countryAction(event({ action: "country-select", countryId: "home" }));
      await live._queuedRenderPromise;
      assert.equal(live.element.regionList.scrollTop, 0, "switching country directly on locations tab resets region-list scrollTop");
      await live._onClose({});
    } finally {
      globalThis.window = originalWindow;
    }

    editor.search = "no matches";
    await editor._onAddRegionOption(event({}));
    assert.equal(editor.search, "");
    assert.equal(editor.regionId, data.catalog.eventRegions.at(-1).value);

    // Concurrent label edit during async save must not overwrite the newer user draft in the input.
    const addedId = editor.regionId;
    const draftField = { dataset: { regionId: addedId, regionCatalogField: "label" }, type: "text", value: " Бухта " };
    const savedTx = SkyholdData.transaction;
    let releaseLabelSave;
    SkyholdData.transaction = (cb) => new Promise((resolve) => {
      releaseLabelSave = () => resolve(savedTx(cb));
    });
    try {
      const pendingLabel = editor._onRegionCatalogFieldChange({ preventDefault() {} }, draftField);
      draftField.value = "Новая бухта";
      releaseLabelSave();
      await pendingLabel;
      assert.equal(draftField.value, "Новая бухта", "completed label save must preserve newer user draft");

      const unchangedField = { dataset: { regionId: addedId, regionCatalogField: "label" }, type: "text", value: "  Тихая бухта  " };
      const pendingTrim = editor._onRegionCatalogFieldChange({ preventDefault() {} }, unchangedField);
      releaseLabelSave();
      await pendingTrim;
      assert.equal(unchangedField.value, "Тихая бухта", "completed label save normalizes field when user did not type again");
    } finally {
      SkyholdData.transaction = savedTx;
    }
  }
  const rows = normalizeEventRegionOptions([
    { value: "a", label: "A", catalogFolder: " Гавани ", marketLinks: [{ regionId: "b", modes: ["caravan"] }] },
    { value: "b", label: "B" }, { value: "c", label: "C", catalogFolder: "Гавани" }, { value: "d", label: "D", catalogFolder: "Острова" }
  ], { fallback: false });
  const links = structuredClone(rows[0].marketLinks);
  assert.deepEqual(regionCatalogGroups(rows).map((row) => row.name), ["Гавани", "", "Острова"]);
  assert.equal(moveCatalogRegion(rows, "c", -1), true);
  assert.deepEqual(regionCatalogGroups(rows)[0].rows.map((row) => row.value), ["c", "a"]);
  assert.equal(moveCatalogFolder(rows, "Острова", -1), true);
  assert.deepEqual(regionCatalogGroups(rows).map((row) => row.name), ["Гавани", "Острова", ""]);
  assert.equal(placeCatalogRegion(rows, "b", { beforeId: "a" }), true);
  assert.equal(rows.find((row) => row.value === "b").catalogFolder, "Гавани");
  assert.deepEqual(regionCatalogGroups(rows)[0].rows.map((row) => row.value), ["c", "b", "a"]);
  const beforeNoop = structuredClone(rows);
  assert.equal(placeCatalogRegion(rows, "a", { beforeId: "a" }), false);
  assert.equal(placeCatalogRegion(rows, "a", { beforeId: "deleted" }), false);
  assert.deepEqual(rows, beforeNoop, "stale targets cannot lose or move a location");
  const interleaved = () => normalizeEventRegionOptions([
    { value: "first", catalogFolder: "X" }, { value: "second", catalogFolder: "Y" }, { value: "third", catalogFolder: "X" }
  ], { fallback: false });
  for (const target of [{ folder: "Y" }, { beforeId: "second" }, { folder: "New" }, { folder: "" }]) {
    const moved = interleaved();
    assert.equal(placeCatalogRegion(moved, "first", target), true);
    assert.deepEqual(regionCatalogGroups(moved).slice(0, 2).map((group) => group.name), ["X", "Y"], "moving a first child retains the surviving folder order");
    assert.deepEqual([...moved.map((row) => row.value)].sort(), ["first", "second", "third"]);
  }
  data.catalog.eventRegions = interleaved(); app.requestRender = () => {};
  const beforeFolderNoop = structuredClone(data.catalog.eventRegions);
  const commitsBeforeFolderNoop = committedTransactions;
  await app._onRegionCatalogFieldChange({ preventDefault() {} }, { dataset: { regionId: "first", regionCatalogField: "catalogFolder" }, type: "text", value: " X " });
  assert.deepEqual(data.catalog.eventRegions, beforeFolderNoop, "an unchanged normalized folder name cannot reorder its locations");
  assert.equal(committedTransactions, commitsBeforeFolderNoop, "an unchanged folder must skip persistence and world revision changes");
  await app._onRegionCatalogFieldChange({ preventDefault() {} }, { dataset: { regionId: "first", regionCatalogField: "catalogFolder" }, type: "text", value: "Y" });
  assert.deepEqual(regionCatalogGroups(data.catalog.eventRegions).map((group) => group.name), ["X", "Y"], "editing a folder name uses the same ordering as drag/drop");
  assert.deepEqual(regionCatalogGroups(data.catalog.eventRegions)[1].rows.map((row) => row.value), ["second", "first"]);
  assert.equal(placeCatalogRegion(rows, "a", { folder: "" }), true);
  const restored = normalizeEventRegionOptions(JSON.parse(JSON.stringify(rows)), { fallback: false });
  assert.deepEqual(restored, rows, "folders and order survive save/load normalization");
  assert.deepEqual(restored.find((row) => row.value === "a").marketLinks, links, "organization must not rewrite route links");
  data.catalog.eventRegions = restored; app.regionId = "b"; app.requestRender = () => {};
  await app._onRegionCatalogFieldChange({ preventDefault() {} }, { dataset: { regionId: "b", regionCatalogField: "catalogFolder" }, type: "text", value: "Новая папка" });
  assert.equal(data.catalog.eventRegions.find((row) => row.value === "b").catalogFolder, "Новая папка");
  const context = await app._prepareContext({});
  assert.equal(context.selectedRegion.value, "b"); assert.equal(app.state, 0);
  assert.ok(context.selectedRegion.marketSpecialtyGroups.length > 1);
  assert.ok(context.selectedRegion.marketSpecialtyGroups.every((group) => group.rows.every((row) => row.category === group.label)));
  globalThis.game.user.isGM = false;
  const { SkyholdRacesEditorApp } = await import("../apps/editors/races-editor-app.js");
  const races = new SkyholdRacesEditorApp();
  assert.deepEqual(await app._prepareContext({}), {});
  assert.deepEqual(await races._prepareContext({}), {});
  const playerBefore = JSON.stringify(data);
  await races._save({ dataset: { raceField: "label" }, value: "Denied" });
  await app._saveCountry(() => assert.fail("player country write"));
  await app._saveOrder((current) => moveCatalogRegion(current, "b", -1));
  await app._onRegionCatalogFieldChange({ preventDefault() {} }, { dataset: { regionId: "b", regionCatalogField: "catalogFolder" }, type: "text", value: "Чужая папка" });
  assert.equal(JSON.stringify(data), playerBefore, "players cannot reorganize the world catalog");
  globalThis.game.user.isGM = true;
  const hub = new SkyholdCountryHubApp();
  const fixture = { catalog: { eventRegions: [{ value: "port", countryId: "home" }], marketEconomy: { baseOffers: [{ id: "local-good", resourceId: "wood", baseStock: 12, baseDemand: 5, forceAvailable: true }], countries: [
    { id: "home", tradeRegime: "regulated-open", population: { races: { human: 100 }, faiths: { Local: 1 } }, arrivals: { localSharePct: 60, neighborSharePct: 25 } },
    { id: "secret", visibility: "gm", population: { faiths: { Hidden: 1 } } }
  ] } } };
  const { collectFaithSuggestions, resolveRaceFaithDistribution } = await import("../engines/demographics/resolver.js");
  SkyholdData.view = () => fixture;
  hub.countryId = races.countryId = "home";
  const renderHub = Handlebars.compile(template);
  const tabMarkers = { general: 'data-economy-field="conditionId"', economy: 'data-view-field="previewId"', locations: 'data-region-catalog-field="countryId"', population: 'data-weight-group="races"', arrivals: 'data-arrival="localSharePct"' };
  for (const tab of ["general", "economy", "locations", "population", "arrivals"]) {
    hub.tab = tab;
    const model = await hub._prepareContext({});
    assert.ok(model.page[tab] && template.includes(`page.${tab}`));
    assert.equal(model.tabs.length, 5);
    assert.ok(renderHub(model).includes(tabMarkers[tab]), `missing ${tab} controls`);
    if (tab === "locations") {
      const markup = renderHub(model);
      for (const group of ["country", "region-section"]) {
        assert.ok(markup.includes(`data-fbls-tablist="${group}"`));
        assert.ok(markup.includes(`data-fbls-tab-panel="${group}"`));
      }
      const buttons = markup.match(/<button[^>]+data-fbls-tab-value="[^"]+"[^>]*>/g);
      assert.equal(buttons.length, 8);
      const focusKeys = buttons.map((button) => button.match(/data-focus-key="([^"]+)"/)[1]);
      assert.equal(new Set(focusKeys).size, 8);
      assert.match(buttons.find((button) => button.includes('data-tab="locations"')), /aria-selected="true"/);
      assert.match(markup, /data-region-search aria-label="Поиск локации или страны"/);
      assert.match(template, /data-region-specialty-search aria-label="Поиск специализации рынка"/);
      assert.ok(template.includes("data-region-specialty-count"));
    }
    if (tab === "general") {
      assert.ok(model.selectedCountry.conditionOptions.length);
      assert.equal(model.selectedCountry.tradeRegime, "regulated-open", "custom tradeRegime must be preserved verbatim");
      assert.ok(renderHub(model).includes('value="regulated-open"'), "general tab must render custom tradeRegime without resetting to default");
    }
    if (tab === "locations") assert.equal(model.selectedRegion.value, "port");
    if (tab === "population") assert.match(model.overallFaiths, /Local/);
    if (tab === "arrivals") assert.equal(model.arrivals.distantSharePct, 15);
    if (tab === "economy") {
      assert.equal(model.previewLocations[0].value, "port");
      assert.ok(model.previewRows.some((row) => row.stock > row.demand && row.demand > 0 && row.price > 0));
    }
  }
  const model = await races._prepareContext({});
  assert.equal(model.races.length, 9);
  assert.ok(model.exampleBars.length >= 1, "races editor must build proportional faith bars");
  const raceMarkup = Handlebars.compile(readFileSync("templates/races-editor-app.hbs", "utf8"))(model);
  assert.match(raceMarkup, /data-action="race-select"/);
  assert.match(raceMarkup, /data-race-field="countrySharePct"/);
  assert.match(raceMarkup, /data-weight-group="ownFaithWeights"/);
  assert.match(raceMarkup, /data-new-weight/);
  const example = resolveRaceFaithDistribution({ countryFaithWeights: { Local: 1 }, race: model.race });
  assert.ok(model.example.includes(`Local ${(example.Local * 100).toFixed(1)}%`));
  const hubOpen = new SkyholdCountryHubApp();
  hubOpen.render = () => {};
  assert.equal(hubOpen.openRegion("port"), true);
  assert.equal(hubOpen.countryId, "home", "openRegion must focus the owning country");
  assert.equal(hubOpen.allLocations, false, "openRegion for a country-owned location must stay scoped to that country");
  const { weightEdit, weightGroup } = await import("../apps/domains/demographic-fields.js");
  const cultureGroup = weightGroup("cultures", "Культуры", { "Нованд": 60, "Сангрен": 40 }, ["Нованд", "Сангрен", "Тиробор"], { draft: { name: "Тиробор", weight: "25" } });
  assert.deepEqual(cultureGroup.choices.map((row) => row.value), ["Тиробор"], "culture selector must exclude already-added cultures");
  assert.equal(cultureGroup.draftWeight, "25", "unsaved weight draft must survive rerenders");
  assert.equal(cultureGroup.entries[0].shareText, "60.0%");
  // M1, M2, m3 regressions: canonical collision check, capacity guard, and invalid weight rejection.
  const makeAddButton = (groupKey, nameValue, weightValue) => {
    const groupEl = {
      dataset: { weightGroup: groupKey },
      querySelector: (sel) => sel === "[data-new-name]" ? { value: nameValue } : sel === "[data-new-weight]" ? { value: weightValue } : null
    };
    return { dataset: { action: "weight-add" }, closest: () => groupEl };
  };
  const faithTarget = { faiths: { "Sun God": 90 } };
  assert.equal(weightEdit(makeAddButton("faiths", "Sun  God", "10"))(faithTarget), false, "whitespace-colliding faith must not overwrite existing weight");
  assert.equal(faithTarget.faiths["Sun God"], 90);
  assert.equal(weightEdit(makeAddButton("faiths", "New Faith", "0"))(faithTarget), false, "zero initial weight must be rejected instead of silently defaulting to 10");
  assert.equal(weightEdit(makeAddButton("faiths", "New Faith", ""))(faithTarget), false, "empty initial weight must be rejected instead of silently defaulting to 10");
  assert.equal(weightEdit(makeAddButton("faiths", "New Faith", "-5"))(faithTarget), false, "negative initial weight must be rejected");
  assert.equal(weightEdit(makeAddButton("faiths", "New Faith", "0.004"))(faithTarget), false, "sub-0.01 initial weight rounding to 0 must be rejected");
  assert.equal(Object.hasOwn(faithTarget.faiths, "New Faith"), false);
  // m2 regression: invalid input on existing weight must reject and preserve row instead of silently deleting it.
  const makeEditInput = (groupKey, weightName, value) => ({
    dataset: { weightName },
    value,
    closest: () => ({ dataset: { weightGroup: groupKey } })
  });
  const editTarget = { faiths: { X: 30 } };
  for (const badValue of ["", "-1", "abc", "0.004", "10001"]) {
    assert.equal(weightEdit(makeEditInput("faiths", "X", badValue))(editTarget), false, `invalid existing weight '${badValue}' must be rejected`);
    assert.equal(editTarget.faiths.X, 30, `invalid existing weight '${badValue}' must preserve existing entry`);
  }
  assert.equal(weightEdit(makeEditInput("faiths", "X", "12.345"))(editTarget), true);
  assert.equal(editTarget.faiths.X, 12.35, "valid existing weight rounds cleanly to hundredths");
  assert.equal(weightEdit(makeEditInput("faiths", "X", "0"))(editTarget), true, "explicit zero removes existing weight");
  assert.equal(Object.hasOwn(editTarget.faiths, "X"), false);

  // M3 regression: deleting a location clears incoming links and holding/event references without creating self-loops or phantom routes.
  const delData = {
    holdings: [{
      id: "h1",
      overview: { region: "b" },
      gm: { eventTables: { general: { rows: [{ requirements: { rules: [{ type: "region", value: "b" }] } }] } } }
    }],
    catalog: {
      eventRegions: [
        { value: "a", label: "A", countryId: "c1", marketLinks: [{ regionId: "b", modes: ["caravan"] }] },
        { value: "b", label: "B", countryId: "c2", marketLinks: [] },
        { value: "c", label: "C", countryId: "c3", marketLinks: [{ regionId: "b", modes: ["caravan"] }] }
      ]
    }
  };
  const delApp = new SkyholdCountryHubApp();
  delApp.regionId = "b";
  delApp.requestRender = () => {};
  const savedTx = SkyholdData.transaction;
  SkyholdData.view = () => delData;
  SkyholdData.transaction = async (cb) => cb(delData, { skip: (v) => v });
  try {
    await delApp._onDeleteRegionOption({ preventDefault() {}, stopPropagation() {}, currentTarget: { dataset: { regionId: "b" } } });
  } finally {
    SkyholdData.transaction = savedTx;
    SkyholdData.view = () => fixture;
  }
  assert.deepEqual(delData.catalog.eventRegions.map((row) => [row.value, row.marketLinks.map((l) => l.regionId)]), [["a", []], ["c", []]],
    "deleting location b must remove incoming routes without creating a->a self-loop or phantom c->a route");
  assert.equal(delData.holdings[0].overview.region, "", "deleting a holding's location must clear its region instead of teleporting it to another location");
  assert.deepEqual(delData.holdings[0].gm.eventTables.general.rows[0].requirements.rules, [], "deleting a location must remove event rules referencing it");
  const fullSubraces = { subraces: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`Sub ${i + 1}`, 1])) };
  assert.equal(weightEdit(makeAddButton("subraces", "Sub 31", "5"))(fullSubraces), false, "adding a 31st subrace above the 30-entry cap must fail cleanly");
  assert.equal(Object.keys(fullSubraces.subraces).length, 30);
  const roomForSubrace = { subraces: Object.fromEntries(Array.from({ length: 29 }, (_, i) => [`Sub ${i + 1}`, 1])) };
  assert.equal(weightEdit(makeAddButton("subraces", "Sub 30", "5"))(roomForSubrace), true, "adding the 30th subrace at exact boundary must succeed");
  assert.equal(roomForSubrace.subraces["Sub 30"], 5);
  races._weightDrafts[`${model.race.id}:ownFaithWeights`] = { name: "Новая вера", weight: "30" };
  const draftModel = await races._prepareContext({});
  const ownFaithGroup = draftModel.weightGroups.find((row) => row.key === "ownFaithWeights");
  assert.equal(ownFaithGroup.draftName, "Новая вера", "races editor must preserve unsaved faith draft across sibling window refreshes");
  assert.equal(ownFaithGroup.draftWeight, "30");
  const { rememberApplicationFocusReturn } = await import("../apps/common/window-focus-keeper.js");
  const focusApp = {};
  const descriptor = rememberApplicationFocusReturn(focusApp, {
    tagName: "BUTTON",
    getAttribute: (attr) => ({ "data-action": "race-select", "data-race-id": "elf" }[attr] ?? null)
  });
  assert.equal(descriptor.selector, 'button[data-action="race-select"][data-race-id="elf"]', "focus return selector must distinguish race buttons");
  const marketCss = readFileSync("styles/parts/market/market-catalog.css", "utf8");
  assert.match(marketCss, /\.fbls-economy-summary\s+\.fbls-chip\s*\{\s*display:\s*none;\s*\}/, "narrow market editor must hide summary chips without hiding the open-country-hub button");
  const market = readFileSync("templates/market-catalog-editor.hbs", "utf8");
  assert.doesNotMatch(market, /section.countries|selectedCountry/);
  assert.match(market, /open-country-hub/);
  for (const name of ["skyhold-tab-gm", "skyhold-resident-editor"]) {
    const markup = readFileSync(`templates/parts/${name}.hbs`, "utf8");
    assert.match(markup, /<input type="text" list="{{beliefListId}}" value="{{belief}}"/);
    assert.match(markup, /<datalist id="{{beliefListId}}">{{#each beliefSuggestions}}/);
  }
  const holding = { people: { list: [{ belief: "SecretResident", visibility: "gm" }, { belief: "VisibleResident" }] } };
  for (const isGM of [false, true]) {
    const suggestions = collectFaithSuggestions({ data: fixture, holding, isGM });
    assert.ok(suggestions.includes("Local") && suggestions.includes("VisibleResident"));
    for (const name of ["Hidden", "SecretResident"]) assert.equal(suggestions.includes(name), isGM);
  }
  SkyholdData.view = () => data;
  const regularTransaction = SkyholdData.transaction; let finishSave, closed = false;
  SkyholdData.transaction = (callback) => new Promise((resolve) => { finishSave = () => resolve(regularTransaction(callback)); });
  const savingOrder = app._saveOrder((current) => placeCatalogRegion(current, "b", { folder: "После закрытия" }));
  const closing = app._preClose({}).then(() => { closed = true; });
  await Promise.resolve(); assert.equal(closed, false, "close must wait for a pending drag/drop or arrow write");
  finishSave(); await Promise.all([savingOrder, closing]);
  assert.equal(closed, true); assert.equal(data.catalog.eventRegions.find((row) => row.value === "b").catalogFolder, "После закрытия");
  SkyholdData.transaction = regularTransaction;
  let vetoClose = true;
  const Guarded = HeldActionRenderMixin(class { async close() { if (vetoClose) throw new Error("pending save"); return this; } });
  const guarded = new Guarded(); guarded._actionClickController = new AbortController(); guarded._pressedAction = true;
  await assert.rejects(guarded.close(), /pending save/);
  assert.equal(guarded._actionClickController.signal.aborted, false, "a vetoed close must retain interaction listeners");
  assert.equal(guarded._pressedAction, true);
  vetoClose = false; await guarded.close(); assert.equal(guarded._actionClickController.signal.aborted, true);
  const folderRow = (text) => ({ dataset: { regionSearchText: text }, hidden: false });
  const a = folderRow("гавань"), b = folderRow("остров");
  const folder = (name, open, row) => ({ dataset: { fblsDisclosure: `region-folder:${name}` }, open, hidden: false, querySelectorAll: () => [row] });
  const originalFolders = [folder("Гавани", false, a), folder("Острова", true, b)];
  const rootFor = (folders) => ({ querySelectorAll: (selector) => selector === "[data-region-folder]" ? folders : selector === "[data-region-search-text]" ? [a, b] : [], querySelector: () => null });
  app._applySearch(rootFor(originalFolders), "гавань"); assert.equal(originalFolders[0].open, true);
  const renderedFolders = [folder("Гавани", true, a), folder("Острова", true, b)];
  app._applySearch(rootFor(renderedFolders), "гавань");
  app._applySearch(rootFor(renderedFolders), "");
  assert.equal(renderedFolders[0].open, false, "clearing a search restores the folder collapsed before search, including across a render");
  assert.equal(renderedFolders[1].open, true);
} finally {
  SkyholdData.view = originalView;
  SkyholdData.transaction = originalTransaction;
  globalThis.game = originalGame;
}
console.log("Region catalog: specialty save keeps its editor and scroll keys; owner refreshes on close.");
