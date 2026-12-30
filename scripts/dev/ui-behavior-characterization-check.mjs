import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ShipOrderPlanner } from "../apps/ship-order-planner.js";
import { selectionSummary, syncSelectionSummary } from "../apps/common/selection-summary.js";
import { DisclosureState } from "../apps/common/disclosure-state.js";
import { residentTraitTooltip, residentTraitVisibleCount } from "../apps/common/resident-trait-chips.js";

assert.equal(residentTraitTooltip({ name: " Лидер ", description: " Ведёт за собой. " }), "Лидер\nВедёт за собой.");
assert.equal(residentTraitTooltip({ name: "<Пользовательская черта>" }), "<Пользовательская черта>", "custom names remain text, including names without a description");
assert.equal(residentTraitTooltip(), "");
const traitWidths = [19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19];
const counterWidth = count => String(count).length * 7 + 20;
assert.equal(residentTraitVisibleCount(traitWidths, 250, 2, counterWidth), 12, "all fitting traits remain visible without a counter");
assert.equal(residentTraitVisibleCount(traitWidths, 100, 2, counterWidth), 3, "the counter must reserve its own width and the intervening gap");
assert.equal(residentTraitVisibleCount(traitWidths, 34, 2, counterWidth), 0, "an indicator alone must still expose all hidden traits");
assert.equal(residentTraitVisibleCount(traitWidths, 48, 2, counterWidth), 0, "a two-digit hidden count cannot overlap the last visible chip");
assert.equal(residentTraitVisibleCount(traitWidths, 90, 2, counterWidth), 3, "crossing from ten hidden traits to nine must use the actual counter width");
assert.equal(residentTraitVisibleCount([19], 19, 2, counterWidth), 1);
assert.equal(residentTraitVisibleCount([19], 10, 2, counterWidth), 0);
assert.equal(residentTraitVisibleCount([], 0, 2, counterWidth), 0);
assert.deepEqual(traitWidths, Array(12).fill(19), "fitting must not change source trait order or values");

const selectedNames = ["Лидер", "Прирождённый строитель", "<Нестандартная черта>"];
assert.deepEqual(selectionSummary(selectedNames), { first: "Лидер", additional: 2, label: "Лидер +2", tooltip: selectedNames.join(", ") });
assert.equal(selectedNames.length, 3, "compact presentation must retain the complete list");
const summaryText = {};
const summaryCount = {};
const summaryNode = { dataset: {}, querySelector: selector => selector.includes("count") ? summaryCount : summaryText, setAttribute(key, value) { this[key] = value; } };
const summaryRoot = { querySelector: () => summaryNode };
syncSelectionSummary(summaryRoot, selectedNames.slice(1), "Черт нет");
assert.equal(summaryText.textContent, "Прирождённый строитель");
assert.equal(summaryCount.textContent, "+1", "the count stays separate so truncation cannot hide it");
assert.equal(summaryCount.hidden, false);
assert.match(summaryNode.dataset.fblsTooltip, /<Нестандартная черта>/);
assert.match(summaryNode["aria-label"], /Прирождённый строитель/);
syncSelectionSummary(summaryRoot, [], "Черт нет");
assert.equal(summaryText.textContent, "Черт нет", "removing the last chip must update the closed field too");
assert.equal(summaryCount.hidden, true);
syncSelectionSummary(null, selectedNames);
class SelectedDisclosure extends globalThis.EventTarget {
  constructor(key) { super(); this.dataset = { fblsDisclosure: key }; this.open = false; }
}
const selectionDisclosures = new DisclosureState();
const oldSelectedField = new SelectedDisclosure("resident-traits-person-1");
selectionDisclosures.bind({ querySelectorAll: () => [oldSelectedField] });
oldSelectedField.open = true;
const newSelectedField = new SelectedDisclosure("resident-traits-person-1");
const differentPersonField = new SelectedDisclosure("resident-traits-person-2");
selectionDisclosures.bind({ querySelectorAll: () => [newSelectedField, differentPersonField] });
assert.equal(newSelectedField.open, true, "rerender retains expansion even before the native toggle event");
assert.equal(differentPersonField.open, false, "expansion must not leak between residents");
oldSelectedField.open = false;
oldSelectedField.dispatchEvent(new Event("toggle"));
assert.equal(selectionDisclosures.states.get("resident-traits-person-1"), true, "stale render listeners are removed");
selectionDisclosures.close();

const buildingsTemplate = readFileSync(new URL("../../templates/parts/skyhold-tab-buildings.hbs", import.meta.url), "utf8");
assert.match(buildingsTemplate, /buildings\/tab-cards\.hbs/);

const previous = { foundry: globalThis.foundry, game: globalThis.game, Handlebars: globalThis.Handlebars, ui: globalThis.ui };
try {
  globalThis.game = { user: { isGM: false } };
  class Base { async _prepareContext() { return {}; } }
  globalThis.Handlebars = { partials: {}, registerHelper() {} };
  globalThis.foundry = { applications: { api: { ApplicationV2: Base, HandlebarsApplicationMixin: Parent => Parent } } };
  const { SkyholdResourceCatalogEditor } = await import("../apps/editors/resource-catalog-editor.js");
  const resourceEditor = new SkyholdResourceCatalogEditor();
  const resourceListeners = new Map();
  const resourceErrors = [], resourceLogs = [];
  const originalConsoleError = console.error;
  globalThis.ui = { notifications: { error: (message) => resourceErrors.push(message) } };
  try {
    console.error = (...args) => resourceLogs.push(args);
    resourceEditor._bindEvents({
      addEventListener(type, listener) { resourceListeners.set(type, listener); },
      contains: () => true
    });
    for (const [action, method] of [["resource-add", "_onAdd"], ["resource-edit", "_onEdit"], ["resource-select", "_onSelect"]]) {
      const element = { dataset: { action, resourceId: "wood" } };
      const failure = new Error(`${action} failed`);
      const rejected = Promise.reject(failure);
      // Keep the fixture rejection observed even when an old listener drops it.
      rejected.catch(() => {});
      resourceEditor[method] = (event, target) => {
        assert.equal(event.currentTarget, element, "resource actions must receive the clicked control");
        if (method !== "_onAdd") assert.equal(target, element);
        return rejected;
      };
      await resourceListeners.get("click")({ type: "click", target: { closest: () => element } });
      assert.equal(resourceLogs.at(-1)?.[1], failure, "catalog action failures must be logged through the shared dispatcher");
    }
    assert.equal(resourceErrors.length, 3, "add, edit and picker failures must each notify the user once");
  } finally {
    console.error = originalConsoleError;
    globalThis.ui = previous.ui;
    resourceEditor._resourceAbortController?.abort();
  }

  const output = { querySelectorAll: () => [], contains: () => false };
  const root = { querySelector: selector => selector === "[data-ship-planner-preview]" ? output : null, querySelectorAll: () => [] };
  const template = "modules/fbl-skyhold/templates/parts/ship-window/order-preview.hbs";
  globalThis.Handlebars = { partials: { [template]: () => '<button title="Новый план">План</button>' } };
  let rebound = 0;
  const planner = new ShipOrderPlanner({ holdingId: "missing", shipId: "missing", getData: () => ({ holdings: [] }),
    onPreviewRendered: updatedRoot => { assert.equal(updatedRoot, root); assert.match(output.innerHTML, /Новый план/); rebound++; } });
  planner.root = root;
  planner.update();
  planner.update();
  assert.equal(rebound, 2, "each dynamic preview replacement must rebind through the window owner");
  assert.equal(planner.selected.size, 0, "rebinding must not alter order selections");
  const mapPanel = { hidden: true };
  const mapButton = { setAttribute(key, value) { this[key] = value; } };
  root.querySelector = selector => ({ "[data-ship-planner-preview]": output, "[data-ship-planner-map]": mapPanel, "[data-ship-planner-map-toggle]": mapButton })[selector] ?? null;
  let renderedMapOpen = null;
  globalThis.Handlebars.partials[template] = context => { renderedMapOpen = context.mapOpen; return '<button title="Новый план">План</button>'; };
  planner.toggleMap();
  assert.equal(mapPanel.hidden, false);
  assert.equal(mapButton["aria-expanded"], "true");
  planner.update();
  assert.equal(renderedMapOpen, true, "quote refreshes preserve the expanded map independently of order selections");
  planner.clear();
  planner.update();
  assert.equal(renderedMapOpen, true, "clearing orders keeps the map open for the route overview");
  planner.toggleMap();
  assert.equal(mapPanel.hidden, true);
  assert.equal(mapButton["aria-expanded"], "false");
  planner.close();
  console.log("UI behavior: resident traits, selection/disclosure lifecycle, catalog errors and dynamic ship previews passed.");
} finally {
  Object.assign(globalThis, previous);
}
