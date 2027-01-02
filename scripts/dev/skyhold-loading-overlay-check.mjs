import assert from "node:assert/strict";

// Run in its own Node process: the real application is imported against a
// minimal Foundry base, while DOM nodes and animation clocks are deterministic.
const timers = new Map();
const frames = [];
let timerId = 0;
globalThis.window = {
  setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
  clearTimeout: (id) => timers.delete(id)
};
globalThis.requestAnimationFrame = (callback) => frames.push(callback);

function node() {
  const classes = new Set();
  const attributes = new Map();
  return {
    children: [], parentElement: null, removed: false,
    classList: {
      add: (...values) => values.forEach((value) => classes.add(value)),
      remove: (...values) => values.forEach((value) => classes.delete(value)),
      contains: (value) => classes.has(value)
    },
    set className(value) { classes.clear(); String(value).split(/\s+/).forEach((item) => classes.add(item)); },
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: (name) => attributes.get(name),
    appendChild(child) { this.children.push(child); child.parentElement = this; },
    remove() {
      this.removed = true;
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null
  };
}

globalThis.document = { createElement: node };
globalThis.foundry = {
  applications: { api: {
    ApplicationV2: class {
      render(options) { return this.baseRender(options); }
      bringToFront() { this.raises++; return this; }
      setPosition(position) {
        this.bringToFront();
        Object.assign(this.position, position, { zIndex: 125 });
        this.element.style.zIndex = "125";
      }
    },
    HandlebarsApplicationMixin: (Base) => Base
  } },
  utils: { deepClone: (value) => structuredClone(value), getProperty() {}, setProperty() {} }
};
globalThis.game = { user: { id: "gm", isGM: true }, settings: { get: () => null } };

const { SkyholdApp } = await import("../apps/skyhold-app.js");

function fixture() {
  const root = node();
  const shell = node();
  const host = node();
  const inner = node();
  root.parentElement = host;
  root.querySelector = (selector) => selector === ".fbls-shell" ? shell : null;
  shell.querySelector = (selector) => selector === "[data-loading-overlay]" ? inner : null;
  host.querySelector = (selector) => selector === ".fbls-loading-window-overlay"
    ? host.children.find((child) => child.classList.contains("fbls-loading-window-overlay")) ?? null : null;
  const app = Object.create(SkyholdApp.prototype);
  Object.defineProperties(app, { rendered: { value: true }, element: { value: root } });
  app._syncWindowFrameState = () => {};
  app._captureScrollState = () => null;
  app._captureWindowFrame = () => null;
  return { app, shell, inner, host };
}

function flushTimers() {
  const pending = [...timers.values()];
  timers.clear();
  pending.forEach((callback) => callback());
}
function flushFrames() { frames.splice(0).forEach((callback) => callback()); }
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function assertClear({ shell, inner, host }) {
  assert.equal(shell.classList.contains("fbls-loading-active"), false, "the embedded spinner must stop intercepting input");
  assert.equal(inner.getAttribute("aria-busy"), "false");
  assert.equal(host.classList.contains("fbls-loading-host"), false);
  assert.ok(host.children.every((child) => !child.classList.contains("active")));
}

// A slow successful render and an asynchronous failure both release the UI.
for (const fail of [false, true]) {
  const f = fixture();
  const pending = deferred();
  f.app.baseRender = () => pending.promise;
  const rendering = f.app.render();
  flushTimers();
  flushFrames();
  assert.equal(f.shell.classList.contains("fbls-loading-active"), true);
  assert.equal(f.inner.getAttribute("aria-busy"), "true");
  if (fail) {
    pending.reject(new Error("context failed"));
    await assert.rejects(rendering, /context failed/);
  } else { pending.resolve(f.app); await rendering; }
  assertClear(f);
  flushTimers();
  assert.equal(f.host.children.length, 0);
}

// Clearing before the delayed animation frame must not reactivate the overlay.
const lateFrame = fixture();
lateFrame.app._showLoadingOverlay();
lateFrame.app._clearLoadingOverlay();
flushFrames();
assertClear(lateFrame);
lateFrame.app._clearLoadingOverlay();
flushTimers();
assert.equal(lateFrame.host.children.length, 0);

// An absent external overlay must not prevent cleanup of the embedded one.
const embedded = fixture();
embedded.shell.classList.add("fbls-loading-active");
embedded.inner.setAttribute("aria-busy", "true");
embedded.app._clearLoadingOverlay();
assertClear(embedded);

// Completion of an older render must not cancel the newer render's timer.
const overlap = fixture();
const first = deferred(), second = deferred();
overlap.app.baseRender = () => first.promise;
const renderingFirst = overlap.app.render();
overlap.app.baseRender = () => second.promise;
const renderingSecond = overlap.app.render();
first.resolve();
await renderingFirst;
assert.ok(overlap.app._loadingOverlayTimer);
flushTimers();
flushFrames();
assert.equal(overlap.shell.classList.contains("fbls-loading-active"), true);
second.resolve();
await renderingSecond;
assertClear(overlap);
flushTimers();

const fast = fixture();
fast.app.baseRender = () => Promise.resolve();
await fast.app.render();
flushTimers();
assertClear(fast);
assert.equal(fast.host.children.length, 0, "fast renders never create a delayed overlay");

const syncFailure = fixture();
syncFailure.app.baseRender = () => { throw new Error("render failed"); };
assert.throws(() => syncFailure.app.render(), /render failed/);
assertClear(syncFailure);
assert.equal(timers.size, 0);
const { requestApplicationRender, RenderSchedulerMixin } = await import("../apps/common/render-scheduler.js");
const { focusApplicationContent, raiseApplicationWindow } = await import("../apps/common/window-focus-keeper.js");
const { requestSkyholdAppRender } = await import("../apps/registry.js");
const { app } = fixture();
SkyholdApp.instance = app;
const frame = app.element;
const events = new globalThis.EventTarget();
Object.assign(frame, {
  style: { zIndex: "101" }, isConnected: true,
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events)
});
const foreground = { style: { zIndex: "118" }, isConnected: true };
document.activeElement = { closest: () => foreground, isConnected: true };
document.querySelectorAll = () => [frame, foreground];
app.position = { zIndex: 101 };
app.raises = 0;
function simulateRaise(options) {
  assert.equal(options.force, false);
  assert.equal(options.focus, false);
  app.bringToFront();
  app.position.zIndex = 119;
  frame.style.zIndex = "119";
  return app;
}
function assertBehind() {
  assert.equal(app.raises, 0);
  assert.equal(frame.style.zIndex, "101");
  assert.equal(app.position.zIndex, 101);
  assert.equal(foreground.style.zIndex, "118");
  assert.equal(app._suppressBackgroundBringToFrontDepth, 0);
}
app.baseRender = simulateRaise;
assert.equal(app.render({ force: true, focus: false }), app);
assertBehind();
app._restoreWindowFrame({ width: 800 });
assert.equal(app.position.width, 800);
assertBehind();
app.baseRender = async (options) => simulateRaise(options);
const queued = requestApplicationRender(app, { focus: true });
assert.equal(requestApplicationRender(app, { focus: false, force: true }), queued);
flushFrames();
assert.equal(await queued, app);
assertBehind();
const registered = requestSkyholdAppRender({ deferForActiveWindow: false });
flushFrames();
assert.equal(await registered, app);
assertBehind();
const pendingClick = deferred();
app.baseRender = (options) => { simulateRaise(options); return pendingClick.promise; };
const clicked = requestApplicationRender(app);
flushFrames();
events.dispatchEvent(new Event("pointerdown"));
app.bringToFront();
pendingClick.resolve();
await clicked;
assert.equal(app.raises, 1);
assert.equal(frame.style.zIndex, "119");
assert.equal(app.position.zIndex, 119);
assert.equal(foreground.style.zIndex, "118");
events.dispatchEvent(new Event("pointerdown"));
assert.equal(app._backgroundUserActivated, false, "temporary pointer listener was removed");
const docEvents = new globalThis.EventTarget();
const insideButton = {};
const calendariaButton = {};
const bodyElement = { closest: () => null };
let bankFocusRestored = 0;
const bankButton = {
  closest: () => foreground,
  isConnected: true,
  focus() { bankFocusRestored += 1; }
};
frame.ownerDocument = {
  addEventListener: docEvents.addEventListener.bind(docEvents),
  removeEventListener: docEvents.removeEventListener.bind(docEvents)
};
frame.contains = (target) => target === insideButton || target === frame;
document.body = bodyElement;
document.documentElement = bodyElement;
document.activeElement = bankButton;
const externalClick = deferred();
app.raises = 0;
app.position.zIndex = 101;
frame.style.zIndex = "101";
app.baseRender = (options) => { simulateRaise(options); return externalClick.promise; };
const duringExternal = requestApplicationRender(app);
flushFrames();
const externalEvent = new Event("pointerdown");
Object.defineProperty(externalEvent, "target", { value: calendariaButton });
document.activeElement = bodyElement;
docEvents.dispatchEvent(externalEvent);
externalClick.resolve();
await duringExternal;
assertBehind();
assert.equal(bankFocusRestored, 0, "external click during background render must not restore prior Bank focus");
document.activeElement = { closest: () => foreground, isConnected: true };
const insideClick = deferred();
app.baseRender = (options) => { simulateRaise(options); return insideClick.promise; };
const duringInside = requestApplicationRender(app);
flushFrames();
const insideEvent = new Event("pointerdown");
Object.defineProperty(insideEvent, "target", { value: insideButton });
docEvents.dispatchEvent(insideEvent);
app.bringToFront();
insideClick.resolve();
await duringInside;
assert.equal(app.raises, 1);
assert.equal(frame.style.zIndex, "119");
assert.equal(app.position.zIndex, 119);
delete frame.ownerDocument;
delete frame.contains;

const Secondary = RenderSchedulerMixin(foundry.applications.api.ApplicationV2);
const secondary = new Secondary();
const secondaryFrame = {
  style: { zIndex: "101" },
  isConnected: true,
  closest: () => secondaryFrame,
  querySelector: () => ({ focus() {} })
};
document.querySelectorAll = () => [secondaryFrame, foreground];
Object.assign(secondary, {
  rendered: true,
  element: secondaryFrame,
  position: { zIndex: 101 },
  raises: 0,
  baseRender() { return this.bringToFront(); }
});
const refresh = secondary.requestRender();
flushFrames();
await refresh;
assert.equal(secondary.raises, 0);
secondary.bringToFront();
assert.equal(secondary.raises, 1);

// Explicit focusApplicationContent during an in-flight background render must not be reverted on finish.
secondary.raises = 0;
secondaryFrame.style.zIndex = "101";
secondary.position.zIndex = 101;
const pendingFocus = deferred();
secondary.baseRender = () => pendingFocus.promise;
const bgFocus = secondary.requestRender({ focus: false });
flushFrames();
assert.equal(focusApplicationContent(secondary, { root: secondaryFrame, options: { focus: true } }), true);
assert.equal(secondaryFrame.style.zIndex, "119");
secondary.bringToFront();
assert.equal(secondary.raises, 1);
pendingFocus.resolve();
await bgFocus;
assert.equal(secondaryFrame.style.zIndex, "119", "finishing background render must preserve explicit focusApplicationContent raise");

// Explicit raiseApplicationWindow and focus:true render during an in-flight background render must also stick.
secondary.raises = 0;
secondaryFrame.style.zIndex = "101";
secondary.position.zIndex = 101;
const pendingRaise = deferred();
secondary.baseRender = () => pendingRaise.promise;
const bgRaise = secondary.requestRender({ focus: false });
flushFrames();
await raiseApplicationWindow(secondary);
assert.equal(secondary.raises, 1);
assert.equal(secondaryFrame.style.zIndex, "119");
pendingRaise.resolve();
await bgRaise;
assert.equal(secondaryFrame.style.zIndex, "119", "finishing background render must preserve explicit raiseApplicationWindow raise");

console.log("Skyhold loading overlay passed: success, failures, embedded cleanup, late frames and overlapping renders.");
