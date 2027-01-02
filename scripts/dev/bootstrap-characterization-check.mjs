import assert from "node:assert/strict";

const hooks = new Map();
const errors = [];
const module = {};
globalThis.Hooks = {
  on(name, callback) { hooks.set(name, callback); },
  once(name, callback) { hooks.set(name, callback); }
};
globalThis.foundry = {
  applications: {
    api: { ApplicationV2: class {}, HandlebarsApplicationMixin: cls => cls },
    handlebars: { loadTemplates: async paths => paths }
  },
  utils: { deepClone: structuredClone }
};
globalThis.game = {
  user: { id: "gm", isGM: true },
  modules: { get: () => module },
  settings: { register() {}, get: () => false }
};
globalThis.ui = { notifications: { error: text => errors.push(text) } };
const { SkyholdApp } = await import("../apps/skyhold-app.js");
const { assertSupportedWorldData } = await import("../data/storage-format.js");
await import("../main.js");
await hooks.get("init")();
hooks.get("ready")();
assert.equal(module.api, game.fblSkyhold, "both public API entrypoints share the same opener");
assert.equal(typeof hooks.get("fblSkyholdDataChanged"), "function", "ready must finish installing the module hooks");
{
  const handlers = {}, renders = [];
  const root = { addEventListener(name, fn) { handlers[name] = fn; }, contains: target => target?.inside };
  const app = SkyholdApp.instance = Object.assign(Object.create(SkyholdApp.prototype), {
    rendered: true, element: root, requestRender: options => renders.push(options)
  });
  app._bindDelegatedEvents(root);
  const { rememberProtectedSkyholdWindow, hasActiveProtectedSkyholdWindow } = await import("../apps/common/window-focus-keeper.js");
  const child = { isConnected: true, closest: selector => selector.includes(":not(.fbl-skyhold-app)") || selector.includes(".application") ? child : null };
  const external = { tagName: "BUTTON", closest: () => null };
  const body = {};
  globalThis.document = { body, documentElement: {}, activeElement: child };
  rememberProtectedSkyholdWindow(child);
  document.activeElement = body;
  assert.equal(hasActiveProtectedSkyholdWindow(), true);
  document.activeElement = external;
  const changed = hooks.get("fblSkyholdCalendariaChanged");
  changed();
  assert.deepEqual(renders, [{ focus: false }]);
  assert.equal(document.activeElement, external);
  document.activeElement = body;
  assert.equal(hasActiveProtectedSkyholdWindow(), false);
  const field = { inside: true, closest: selector => selector === ".fbl-skyhold-app" ? root : null,
    matches: selector => selector.includes("input") };
  document.activeElement = field;
  changed();
  assert.equal(app._pendingExternalRerender, true);
  handlers.focusout({ target: field, relatedTarget: { ...field } });
  assert.equal(renders.length, 1);
  document.activeElement = external;
  handlers.focusout({ target: field, relatedTarget: external });
  assert.equal(app._pendingExternalRerender, false);
  assert.deepEqual(renders, [{ focus: false }, { focus: false }]);
  app._pendingExternalRerender = true;
  handlers.focusin({ target: field });
  assert.equal(renders.length, 2);
  handlers.focusin({ target: root });
  assert.deepEqual(renders[2], { focus: false });
  delete SkyholdApp.instance;
  delete globalThis.document;
}
for (const hook of ["dropCanvasData", "activateNote", "drawNote", "destroyNote", "hoverNote"]) {
  assert.equal(hooks.has(hook), false, "Skyhold must leave canvas drops and Note interactions to Foundry");
}

const originalOpen = SkyholdApp.open;
const originalError = console.error;
const logged = [];
console.error = (...args) => logged.push(args);
try {
  SkyholdApp.open = () => null;
  assert.equal(game.fblSkyhold.open(), null, "denied opening keeps its synchronous null result");
  const rendered = { rendered: true };
  SkyholdApp.open = () => Promise.resolve(rendered);
  assert.equal(await game.fblSkyhold.open(), rendered);
  SkyholdApp.open = () => { throw new Error("Synchronous opening failure"); };
  assert.equal(game.fblSkyhold.open(), null);
  SkyholdApp.open = () => Promise.reject(new Error("Rejected ApplicationV2 render"));
  assert.equal(await game.fblSkyhold.open(), null, "async render errors must reach the same notification path");
  const controls = { notes: { tools: {} } };
  hooks.get("getSceneControlButtons")(controls);
  hooks.get("getSceneControlButtons")(controls);
  assert.equal(Object.keys(controls.notes.tools).length, 1, "repeated hook calls must not duplicate the scene control");
  controls.notes.tools["fbl-skyhold-open"].onChange(null, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 3, "API and scene controls notify on synchronous and asynchronous failures");
  assert.equal(logged.length, 3);
  SkyholdApp.open = () => assertSupportedWorldData({ meta: { schemaVersion: 71, templateCatalogVersion: 18 } });
  assert.equal(game.fblSkyhold.open(), null);
  assert.match(errors.at(-1), /схема 71, каталог 18.*830a292/, "A GM receives concrete recovery guidance");
  game.user.isGM = false;
  assert.equal(game.fblSkyhold.open(), null);
  assert.match(errors.at(-1), /требует внимания ГМа/, "Players receive a concise world status");
} finally {
  SkyholdApp.open = originalOpen;
  console.error = originalError;
}
console.log("Bootstrap: init API, scene control deduplication, successful render, denied access and sync/async opening failures passed (mock Foundry).");
