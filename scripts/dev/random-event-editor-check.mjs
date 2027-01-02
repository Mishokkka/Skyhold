import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import { SkyholdData } from "../data/store.js";
import { rowSearchText } from "../apps/editors/random-event/context.js";

globalThis.foundry = { applications: { api: {
  ApplicationV2: class {
    async _prepareContext() { return {}; }
    async _onClose() {}
    async close() { await this._onClose(); }
  },
  HandlebarsApplicationMixin: (Base) => Base
} } };
globalThis.game = { user: { isGM: false } };
const { SkyholdRandomEventEditor } = await import("../apps/editors/random-event-editor.js");
const { SkyholdRandomEventRowEditor } = await import("../apps/editors/random-event/row-editor.js");
const { SkyholdRandomEventContextEditor } = await import("../apps/editors/random-event/context-editor.js");
const app = new SkyholdRandomEventEditor({ holdingId: "home" });
const row = new SkyholdRandomEventRowEditor({ owner: app, rowId: "one" });
const facts = new SkyholdRandomEventContextEditor({ owner: app, holdingId: "home" });
const event = (kind) => ({ preventDefault() {}, stopPropagation() {}, currentTarget: { dataset: { eventTableKind: kind } } });
const template = (name) => Handlebars.compile(readFileSync(new URL("../../templates/random-event-" + name + ".hbs", import.meta.url), "utf8"));
Handlebars.registerPartial("modules/fbl-skyhold/templates/parts/save-status.hbs", "");
SkyholdData.view = () => assert.fail("Player requested GM data");
for (const [editor, name] of [[app, "editor"], [row, "row-editor"], [facts, "context-editor"]]) {
  const context = await editor._prepareContext();
  assert.deepEqual(context, { canEdit: false });
  const denied = template(name)(context);
  assert.match(denied, /доступно только ГМу/);
  assert.doesNotMatch(denied, /<(button|input|select|article)\b/);
}
app._onSwitchTable(event("external"));
app._onOpenContextEditor();
app._openRowEditor("general", "one");
assert.equal(app.activeTable, "general");
assert.equal(app._contextEditor, null);
assert.equal(app._rowEditors.size, 0);

game.user.isGM = true;
const effects = ["resource", "money", "development", "modifier"].map((type) => ({ id: type, type, amount: 1 }));
SkyholdData.view = () => ({ holdings: [{ id: "home", gm: { eventTables: {
  general: { rows: [{
    id: "one",
    title: "Ярмарка",
    requirements: { logic: "all", rules: [{ id: "shared-id", type: "feature", operator: "has", value: "storage" }] },
    boosts: { logic: "any", rules: [{ id: "shared-id", type: "feature", operator: "has", value: "storage" }] },
    effects
  }] },
  external: { rows: [] }
} } }], catalog: {} });
const board = template("editor")(await app._prepareContext());
assert.match(board, /data-fbls-tablist="event-table"/);
assert.match(board, /data-fbls-tab-panel="event-table"/);
assert.match(board, /data-focus-key="event-table-general" aria-selected="true"/);
assert.match(board, /data-focus-key="event-table-external" aria-selected="false"/);
assert.match(board, /data-action="event-editor-context"[^>]*>[^]*?Факты и пороги/);
assert.match(board, /data-event-has-effects="true"/);
assert.match(board, /data-event-filter-empty hidden/);
assert.equal(board.match(/data-action="event-editor-clear-filters"/g)?.length, 2);
const dialog = template("row-editor")(await row._prepareContext());
assert.deepEqual([...dialog.matchAll(/fbls-event-effect-card (is-\w+)/g)].map((match) => match[1]),
  ["is-resource", "is-money", "is-metric", "is-metric"]);
const dialogFocusKeys = [...dialog.matchAll(/data-focus-key="([^"]+)"/g)].map((match) => match[1]);
assert.equal(new Set(dialogFocusKeys).size, dialogFocusKeys.length, "requirements and boosts with same rule id must have unique data-focus-key values");
assert.ok(dialogFocusKeys.includes("event-requirement-shared-id-type") && dialogFocusKeys.includes("event-boost-shared-id-type"));
const thresholds = template("context-editor")(await facts._prepareContext());
for (const label of ["Пороги признаков", "Низкий (≤)", "Высокий (≥)"]) assert.ok(thresholds.includes(label));

const cards = [["Ярмарка", true, true, false], ["Ярмарка", false, false, true], ["Поход", false, true, true]]
  .map(([title, eligible, rules, hasEffects]) => ({ dataset: {
    eventSearchText: rowSearchText({ title }), eventEligible: String(eligible),
    eventHasRules: String(rules), eventHasEffects: String(hasEffects)
  } }));
const list = { dataset: { eventListKind: "general" }, scrollTop: 140 };
const count = {}, empty = {}, clear = {}, search = { focus() { this.focused = true; } };
const nodes = { ".fbls-event-list": list, "[data-event-visible-count]": count,
  "[data-event-filter-empty]": empty, "[data-event-clear]": clear, "[data-event-search]": search };
const buttons = [...board.matchAll(/data-event-filter="(\w+)" data-event-filter-value="(\w+)"/g)]
  .map(([, eventFilter, eventFilterValue]) => ({ dataset: { eventFilter, eventFilterValue }, isConnected: true,
    focus() { this.focused = true; }, setAttribute(key, value) { this[key] = value; } }));
app.element = {
  querySelector: (key) => nodes[key],
  querySelectorAll: (key) => ({ "[data-event-search-text]": cards, "[data-event-filter]": buttons }[key] ?? [])
};
function press(value) {
  const button = buttons.find((item) => item.dataset.eventFilterValue === value);
  app._onFilter({ currentTarget: button });
  assert.equal(button["aria-pressed"], "true");
  assert.ok(button.focused);
}
app._filterRows();
assert.equal(count.textContent, "3 событий");
assert.ok(clear.hidden && empty.hidden);
app.search = search.value = "  ЯРМАРКА ";
press("eligible");
press("rules");
assert.deepEqual(cards.map((card) => card.hidden), [false, true, true]);
assert.equal(count.textContent, "Показано 1 из 3");
press("blocked");
assert.equal(count.textContent, "Показано 0 из 3");
assert.ok(!empty.hidden && !clear.hidden);
press("effects");
assert.deepEqual(cards.map((card) => card.hidden), [true, false, true]);
app._onClearFilters();
assert.ok(search.focused && !search.value && clear.hidden && empty.hidden);
assert.equal(count.textContent, "3 событий");
app.requestRender = () => {};
for (const [kind, expected] of [["external", 0], ["general", 140], ["external", 61]]) {
  app._onSwitchTable(event(kind));
  list.dataset.eventListKind = kind;
  app._restoreListScroll();
  assert.equal(list.scrollTop, expected);
  list.scrollTop = 61;
}
app.search = "лишнее";
press("blocked");
press("rules");
app._openRowEditor = () => {};
app._onAddRow(event("external"));
assert.deepEqual([app.search, app.statusFilter, app.featureFilter], ["", "all", "all"]);
assert.ok(app._draftTables.external.rows.length);
list.scrollHeight = 900;
app._restoreListScroll();
assert.equal(list.scrollTop, 900);

app.rendered = true;
let renders = 0;
app._requestRenderPreservingPosition = () => { renders++; };
row.requestRender = () => {};
app._saveDraftTables = async (options) => { assert.equal(options.render, false); return true; };
await row._onSave(event("general"));
assert.equal(renders, 1);
app._saveDraftTables = async () => false;
await row._onSave(event("general"));
assert.equal(renders, 1);
app._confirm = async () => true;
app._rowEditors.set("general:one", row);
app._rowEditors.set("external:two", new SkyholdRandomEventRowEditor({ owner: app, tableKind: "external", rowId: "two" }));
list.dataset.eventListKind = "general";
list.scrollTop = 320;
app._listScrollByTable.general = 320;
await app._onResetTable(event("general"));
assert.equal(list.scrollTop, 0, "resetting current table must reset DOM list scrollTop before rerender capture");
assert.equal(app._listScrollByTable.general, 0);
assert.ok(row._renderSchedulerClosed);
assert.deepEqual([...app._rowEditors.keys()], ["external:two"]);

// Narrow layout (<= 760px): shell is the scroll container while .fbls-event-list has overflow: visible.
const shell = { scrollTop: 215, scrollHeight: 1120 };
nodes[".fbls-random-event-editor-shell"] = shell;
const originalComputedStyle = globalThis.getComputedStyle;
globalThis.getComputedStyle = (el) => {
  if (el === list) return { overflowY: "visible" };
  if (el === shell) return { overflowY: "auto" };
  return { overflowY: "visible" };
};
try {
  app.activeTable = "general";
  list.dataset.eventListKind = "general";
  list.scrollTop = 0;
  app._captureListScroll();
  assert.equal(app._listScrollByTable.general, 215, "narrow layout must capture shell scrollTop");
  shell.scrollTop = 0;
  app._restoreListScroll();
  assert.equal(shell.scrollTop, 215, "narrow layout must restore shell scrollTop after rerender");
  app._onSwitchTable(event("external"));
  list.dataset.eventListKind = "external";
  app._restoreListScroll();
  assert.equal(shell.scrollTop, 61, "switching table in narrow layout restores external table saved scroll");
  shell.scrollTop = 95;
  app._onSwitchTable(event("general"));
  list.dataset.eventListKind = "general";
  app._restoreListScroll();
  assert.equal(shell.scrollTop, 215, "returning to table in narrow layout restores saved shell scroll");
  app._onAddRow(event("general"));
  app._restoreListScroll();
  assert.equal(shell.scrollTop, 1120, "adding row in narrow layout scrolls shell to reveal added card");
  await app._onResetTable(event("general"));
  assert.equal(shell.scrollTop, 0, "resetting table in narrow layout resets shell scrollTop to 0");
} finally {
  globalThis.getComputedStyle = originalComputedStyle;
  delete nodes[".fbls-random-event-editor-shell"];
}

const beforeClose = renders;
await app._onClose();
assert.ok(app._closing);
assert.equal(renders, beforeClose);
console.log("Random event editor checks passed.");
