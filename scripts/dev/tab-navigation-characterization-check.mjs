import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import { bindTabNavigation, tabKeyTarget } from "../apps/common/tab-navigation.js";

const gmTabs = ["management", "settlement", "world", "maintenance"];

function fixture(groups = ["manager", "storage", "tenday"], doc = { body: {}, activeElement: null }) {
  const listeners = [];
  const root = {
    ownerDocument: doc,
    contains: (element) => lists.includes(element),
    querySelectorAll: (selector) => selector === "[data-fbls-tablist]" ? lists : panels.filter((panel) => selector.includes(`"${panel.group}"`)),
    addEventListener: (type, callback, options) => { if (type === "keydown") listeners.push({ callback, signal: options.signal }); }
  };
  const panels = groups.map((group) => ({ group, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } }));
  const lists = groups.map((group) => {
    const list = { dataset: { fblsTablist: group }, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }, querySelectorAll: () => list.tabs };
    list.tabs = (group === "gm" ? gmTabs : ["resources", "items", "log"]).map((value, index) => ({
      dataset: { fblsTabValue: value }, attributes: {}, isConnected: true, clicks: 0,
      classList: { contains: (name) => name === "active" && index === 0 },
      getAttribute(name) { return this.attributes[name] ?? null; },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      closest: (selector) => selector === "[data-fbls-tablist]" ? list : null,
      focus() { doc.activeElement = this; },
      click() { this.clicks++; }
    }));
    return list;
  });
  return { root, doc, lists, panels, key(tab, key, modifiers = {}) {
    const event = { key, target: { closest: () => tab }, prevented: false, preventDefault() { this.prevented = true; }, ...modifiers };
    for (const { callback, signal } of listeners) if (!signal?.aborted) callback(event);
    return event;
  } };
}

export function checkTabNavigation() {
  assert.equal(tabKeyTarget("ArrowLeft", 0, 3), 2);
  assert.equal(tabKeyTarget("ArrowRight", 2, 3), 0);
  assert.equal(tabKeyTarget("Home", 2, 3), 0);
  assert.equal(tabKeyTarget("End", 0, 3), 2);
  assert.equal(tabKeyTarget("Enter", 0, 3), null);
  assert.equal(tabKeyTarget("ArrowRight", -1, 0), null);

  for (const user of ["gm", "player"]) {
    const app = { id: `${user}-skyhold` };
    const view = fixture();
    const controller = new AbortController();
    bindTabNavigation(app, view.root, { signal: controller.signal });
    for (const [index, list] of view.lists.entries()) {
      assert.equal(list.attributes.role, "tablist");
      assert.deepEqual(list.tabs.map((tab) => tab.tabIndex), [0, -1, -1]);
      assert.equal(view.panels[index].attributes["aria-labelledby"], list.tabs[0].id);
      assert.ok(list.tabs.every((tab) => tab.attributes["aria-controls"] === view.panels[index].id));
    }
    const [list, storage] = view.lists;
    view.key(list.tabs[0], "Home");
    assert.equal(list.tabs[0].clicks, 0, "The current tab keeps focus without an unnecessary render");
    assert.equal(app._tabNavigationFocus, null);
    list.tabs[1].disabled = true;
    assert.equal(view.key(list.tabs[0], "ArrowRight").prevented, true);
    assert.equal(list.tabs[2].clicks, 1, "Activation stays on the existing click/permission path");
    assert.ok(storage.tabs.every((tab) => tab.clicks === 0), "Nested storage is isolated from main navigation");
    assert.equal(view.key(list.tabs[2], "Home", { ctrlKey: true }).prevented, false);
    const oldTab = list.tabs[2];
    oldTab.isConnected = false;
    const next = fixture(["manager"], view.doc);
    bindTabNavigation(app, next.root);
    assert.equal(view.doc.activeElement, next.lists[0].tabs[2], "Keyboard focus returns after DOM replacement");
    assert.equal(app._tabNavigationFocus, null);

    view.key(list.tabs[0], "End");
    view.doc.activeElement = { isConnected: true, otherWindow: true };
    const external = view.doc.activeElement;
    bindTabNavigation(app, fixture(["manager"], view.doc).root);
    assert.equal(view.doc.activeElement, external, "A newly focused window must not lose focus");
    controller.abort();
    assert.equal(view.key(list.tabs[0], "ArrowRight").prevented, false, "Render/close removes the old listener");
  }
  console.log("Tab navigation: GM/player roles, nested groups, disabled tabs, wrapping, modifiers, render focus and abort passed.");
}

checkTabNavigation();

const previous = { game: globalThis.game, foundry: globalThis.foundry };
try {
  globalThis.game = { user: { isGM: true } };
  globalThis.foundry = { applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } } };
  const { SkyholdApp } = await import("../apps/skyhold-app.js");
  const { NavigationEventActions } = await import("../apps/domains/events/navigation-events.js");
  const app = new SkyholdApp();
  const renders = [];
  app.requestRender = options => renders.push(options);
  const switchTab = gmTab => app._onSwitchGmTab({ currentTarget: { dataset: { gmTab } } });
  assert.equal(NavigationEventActions.click["gm-subtab"], "_onSwitchGmTab");
  assert.ok(!NavigationEventActions.publicClick.includes("gm-subtab"));
  assert.equal(app.activeGmTab, "management");
  const render = Handlebars.compile(readFileSync(new URL("../../templates/parts/skyhold-tab-gm.hbs", import.meta.url), "utf8"));
  const controls = {
    management: ["roll-event-table", "open-random-event-editor", "generate-residents", "transfer-resident"],
    settlement: ["marketConnectionsLevel", "daysOffPerTenday", "victorySound", "drawSound", "defeatSound"],
    world: ["open-country-hub", "open-races-editor", "open-resource-catalog-editor", "open-market-catalog-editor",
      "open-building-template-browser", "open-random-event-editor", "open-politics-balance", "open-mass-combat-tag-editor"],
    maintenance: ["open-content-pack-importer", "gm-operations-timeline", "open-tenday-history", "loadingImage", "reset-data"]
  };
  for (const key of gmTabs) {
    switchTab(key);
    assert.equal(app.activeGmTab, key);
    const html = render({ active: { gm: true }, activeGm: { [key]: true }, holding: { name: "A", gm: {} },
      residentTransfer: { hasTargets: true }, operationsTimeline: [{ canOpenTenday: true }],
      generator: { hasPreview: true, preview: [{ editing: true, beliefListId: "belief-42" }] } });
    assert.deepEqual([...html.matchAll(/data-gm-section="(\w+)" data-fbls-tab-panel="gm"/g)].map(match => match[1]), [key]);
    assert.deepEqual([...html.matchAll(/data-action="gm-subtab" data-gm-tab="(\w+)" data-fbls-tab-value="\1" data-focus-key="gm-\1"/g)].map(match => match[1]), gmTabs);
    for (const control of controls[key]) assert.ok(html.includes(control), key + " must include " + control);
    assert.equal(html.includes('data-action="reset-data"'), key === "maintenance");
    if (key === "world") {
      assert.match(html, /Таблицы событий и баланс Политики настраиваются отдельно для «A»/);
      assert.match(html, /собственные политические решения для «A»/);
    }
    if (key === "management") {
      assert.match(html, /list="belief-42"/);
      assert.match(html, /<datalist id="belief-42">/);
      assert.equal(html.match(/min="1" max="6" step="1"[^>]+data-generator-person-field="attributes\./g)?.length, 4);
      assert.equal(html.match(/\.gm\.playersCan/g)?.length, 11);
    }
  }
  switchTab("unknown");
  assert.equal(app.activeGmTab, "management");
  assert.deepEqual(renders, Array.from({ length: 5 }, () => ({ focus: false })));

  const view = fixture(["gm"]);
  bindTabNavigation(app, view.root);
  const [list] = view.lists;
  assert.equal(list.attributes.role, "tablist");
  assert.equal(view.panels[0].attributes.role, "tabpanel");
  assert.ok(list.tabs.every(tab => tab.attributes.role === "tab"));
  for (const [from, key, to] of [[0, "ArrowRight", 1], [0, "ArrowLeft", 3], [2, "Home", 0], [1, "End", 3]]) {
    assert.ok(view.key(list.tabs[from], key).prevented);
    assert.equal(view.doc.activeElement, list.tabs[to]);
  }
  globalThis.game.user.isGM = false;
  switchTab("maintenance");
  assert.equal(app.activeGmTab, "management");
  assert.equal(renders.length, 5);
  assert.equal(render({ active: { gm: false }, activeGm: { maintenance: true } }).trim(), "");
} finally {
  Object.assign(globalThis, previous);
}
