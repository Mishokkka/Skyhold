import {
  bringWindowFrameToFront,
  focusReturnSelector,
  markApplicationLayerActivated,
  windowFrameForElement
} from "./window-focus-keeper.js";

function frameZIndex(frame) {
  if (!frame) return 0;
  return Number(globalThis.getComputedStyle?.(frame)?.zIndex ?? frame.style?.zIndex) || 0;
}

// Foundry may raise a window during render or subsequent position restoration.
// Preserve synchronous return values for setPosition and synchronous renderers.
export function withBackgroundLayerGuard(app, fn, hooks = null) {
  const onActivate = typeof hooks === "function" ? hooks : hooks?.onActivate;
  const onExternalPointer = typeof hooks === "function" ? null : hooks?.onExternalPointer;
  const frame = app._getWindowFrameElement?.() ?? windowFrameForElement(app.element);
  const styleZ = frame?.style?.zIndex ?? "";
  const computedZ = frameZIndex(frame);
  const positionZ = app.position?.zIndex;
  const pointerTarget = frame?.ownerDocument?.addEventListener
    ? frame.ownerDocument
    : (globalThis.document?.addEventListener ? globalThis.document : frame);
  app._suppressBackgroundBringToFrontDepth = (app._suppressBackgroundBringToFrontDepth ?? 0) + 1;
  if (typeof onActivate === "function") {
    app._backgroundLayerActivationCallbacks ??= new Set();
    app._backgroundLayerActivationCallbacks.add(onActivate);
  }
  const activate = (event) => {
    if (pointerTarget !== frame && !frame?.contains?.(event?.target)) {
      onExternalPointer?.(event);
      return;
    }
    markApplicationLayerActivated(app);
  };
  pointerTarget?.addEventListener?.("pointerdown", activate, { capture: true });
  const finish = () => {
    pointerTarget?.removeEventListener?.("pointerdown", activate, { capture: true });
    if (typeof onActivate === "function") app._backgroundLayerActivationCallbacks?.delete?.(onActivate);
    const activated = app._backgroundUserActivated;
    app._suppressBackgroundBringToFrontDepth = Math.max(0, app._suppressBackgroundBringToFrontDepth - 1);
    if (!app._suppressBackgroundBringToFrontDepth) app._backgroundUserActivated = false;
    if (activated || app._renderSchedulerClosed || !frame?.isConnected) return;
    if (styleZ !== "" ? frame.style.zIndex !== styleZ : frameZIndex(frame) > computedZ) {
      frame.style.zIndex = styleZ;
    }
    if (positionZ !== undefined && app.position && app.position.zIndex !== positionZ) app.position.zIndex = positionZ;
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    finish();
    throw error;
  }
  if (result?.then) return Promise.resolve(result).finally(finish);
  finish();
  return result;
}

function renderOptionsFor(app, options, previous) {
  const focus = Object.hasOwn(options ?? {}, "focus") ? options.focus : false;
  return { ...previous, ...options, focus, force: focus !== false || !app.rendered };
}

function captureFocusState(app = null, options = {}) {
  if (options?.focus !== false) return null;
  const doc = globalThis.document;
  const activeElement = doc?.activeElement;
  if (!activeElement || activeElement === doc.body || activeElement === doc.documentElement) return null;

  const activeFrame = windowFrameForElement(activeElement);
  const appFrame = app?._getWindowFrameElement?.() ?? windowFrameForElement(app?.element);
  const selection = Number.isFinite(activeElement.selectionStart) && Number.isFinite(activeElement.selectionEnd)
    ? { start: activeElement.selectionStart, end: activeElement.selectionEnd, direction: activeElement.selectionDirection }
    : null;

  const selector = app?.element?.contains?.(activeElement)
    ? focusReturnSelector(activeElement, ["data-ship-window-tab", "data-ship-profile", "data-ship-name", "data-tab", "data-field", "name"]) : "";
  return { activeElement, activeFrame, appFrame, selection, selector };
}

function uniqueFocusTarget(root, selector) {
  if (!selector) return null;
  if (!root?.querySelectorAll) return root?.querySelector?.(selector);
  const matches = root.querySelectorAll(selector);
  return matches.length === 1 ? matches[0] : null;
}

function restoreFocusState(state, app) {
  if (!state) return;
  const doc = globalThis.document;
  const { activeElement, activeFrame, appFrame, selection, selector } = state;
  const current = doc?.activeElement;
  if (current && current !== activeElement && current !== doc.body && current !== doc.documentElement) return;

  if (activeFrame?.isConnected && activeFrame !== appFrame && frameZIndex(appFrame) >= frameZIndex(activeFrame)) {
    bringWindowFrameToFront(activeFrame);
  }

  try {
    const target = activeElement.isConnected ? activeElement : uniqueFocusTarget(app?.element, selector);
    if (!target?.focus || target === current) return;
    target.focus({ preventScroll: true });
    if (selection && typeof target.setSelectionRange === "function") {
      target.setSelectionRange(selection.start, selection.end, selection.direction ?? "none");
    }
  } catch (_error) {
    // Some Foundry/DOM controls cannot be programmatically refocused; ignore.
  }
}

function captureScrollState(app = null, options = {}) {
  if (options?.focus !== false || options?.preserveScroll === false) return [];
  const root = app?.element;
  if (!root?.querySelectorAll) return [];
  return [...root.querySelectorAll("[data-render-scroll-key]")].map((element) => ({
    key: String(element.dataset.renderScrollKey ?? ""),
    top: Number(element.scrollTop) || 0,
    left: Number(element.scrollLeft) || 0
  })).filter((row) => row.key);
}

function restoreScrollState(app = null, rows = []) {
  if (!rows.length) return;
  const elements = [...(app?.element?.querySelectorAll?.("[data-render-scroll-key]") ?? [])];
  const byKey = new Map(elements.map((element) => [String(element.dataset.renderScrollKey ?? ""), element]));
  for (const row of rows) {
    const element = byKey.get(row.key);
    if (!element) continue;
    element.scrollTop = row.top;
    element.scrollLeft = row.left;
  }
}

export function requestApplicationRender(app, options = {}) {
  if (!app || typeof app.render !== "function" || app._renderSchedulerClosed) return null;
  if (app._renderSchedulerClosing) {
    app._renderAfterAbortedClose = renderOptionsFor(app, options, app._renderAfterAbortedClose);
    return null;
  }
  const generation = app._renderSchedulerGeneration ?? 0;

  if (options?.focus === true) markApplicationLayerActivated(app);
  app._queuedRenderOptions = renderOptionsFor(app, options, app._queuedRenderOptions);
  app._renderRequestedDuringQueue = true;

  if (app._queuedRenderPromise) return app._queuedRenderPromise;

  const queueState = {};
  app._renderQueueState = queueState;

  app._queuedRenderPromise = new Promise((resolve, reject) => {
    const flush = async () => {
      let result = null;
      try {
        do {
          if (app._renderSchedulerClosed || (app._renderSchedulerGeneration ?? 0) !== generation) break;
          app._renderRequestedDuringQueue = false;
          const renderOptions = renderOptionsFor(app, app._queuedRenderOptions);
          app._queuedRenderOptions = null;
          let focusState = captureFocusState(app, renderOptions);
          const scrollState = captureScrollState(app, renderOptions);
          result = renderOptions.focus === false && app.rendered
            ? await withBackgroundLayerGuard(app, () => app.render(renderOptions), {
              onActivate: () => { focusState = null; },
              onExternalPointer: () => { focusState = null; }
            })
            : await app.render(renderOptions);
          if (!app._renderSchedulerClosed && (app._renderSchedulerGeneration ?? 0) === generation) {
            restoreScrollState(app, scrollState);
            restoreFocusState(focusState, app);
          }
        } while (app._renderRequestedDuringQueue);
        resolve(result);
      } catch (error) {
        reject(error);
      } finally {
        if (app._renderQueueState === queueState) {
          app._queuedRenderPromise = null;
          app._queuedRenderOptions = null;
          app._renderRequestedDuringQueue = false;
          app._renderQueueState = null;
        }
      }
    };

    let started = false;
    const run = () => {
      if (started) return;
      started = true;
      globalThis.clearTimeout(timer);
      return flush();
    };
    const timer = globalThis.setTimeout(run, globalThis.requestAnimationFrame ? 150 : 0);
    globalThis.requestAnimationFrame?.(run);
  });

  return app._queuedRenderPromise;
}

export function isEditableFocusTarget(element) {
  if (!element) return false;
  if (element.isContentEditable === true) return true;
  const tag = String(element.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = String(element.type ?? "text").toLowerCase();
    return !["button", "submit", "reset"].includes(type);
  }
  if (typeof element.matches === "function") {
    return element.matches('input:not([type="button"]):not([type="submit"]):not([type="reset"]), select, textarea');
  }
  return false;
}

export function clearDeferredFocusRender(app) {
  if (!app) return;
  app._deferredFocusRender = false;
  app._deferredFocusAbortController?.abort?.();
  app._deferredFocusAbortController = null;
  app._deferredFocusRoot = null;
}

/**
 * Rerender an open application on external/remote updates.
 * Defers only while an editable control inside `app.element` holds focus (or `shouldDefer(app)` is true),
 * and flushes the skipped render when editable focus leaves the window.
 */
export function requestFocusAwareRender(app, {
  skipFocused = true,
  shouldDefer = null,
  render = null
} = {}) {
  if (!app || app._renderSchedulerClosed) return null;
  if (app._renderSchedulerClosing) {
    app._focusRenderAfterAbortedClose = { skipFocused, shouldDefer, render };
    return null;
  }
  const root = app.element ?? null;
  const active = globalThis.document?.activeElement ?? null;
  const editingInside = Boolean(root?.contains?.(active) && isEditableFocusTarget(active));
  const defer = Boolean(skipFocused && (editingInside || shouldDefer?.(app)));
  const invokeRender = () => {
    clearDeferredFocusRender(app);
    if (app._renderSchedulerClosed) return null;
    if (typeof render === "function") return render(app);
    if (typeof app.requestRender === "function") return app.requestRender({ focus: false });
    if (typeof app.render === "function") {
      const refresh = () => app.render({ force: !app.rendered, focus: false });
      return app.rendered ? withBackgroundLayerGuard(app, refresh) : refresh();
    }
    return null;
  };

  if (!defer) return invokeRender();

  app._deferredFocusRender = true;
  if (root?.addEventListener && (app._deferredFocusRoot !== root || !app._deferredFocusAbortController)) {
    app._deferredFocusAbortController?.abort?.();
    const controller = new AbortController();
    app._deferredFocusAbortController = controller;
    app._deferredFocusRoot = root;
    root.addEventListener("focusout", (event) => {
      if (!app._deferredFocusRender || app._renderSchedulerClosed) {
        clearDeferredFocusRender(app);
        return;
      }
      const next = event?.relatedTarget ?? null;
      if (next && root.contains?.(next) && isEditableFocusTarget(next)) return;
      if (shouldDefer?.(app)) return;
      invokeRender();
    }, { signal: controller.signal });
  }
  return null;
}

export function rerenderOpenApplications(instances, options = {}) {
  for (const app of instances ?? []) requestFocusAwareRender(app, options);
}

export function RenderSchedulerMixin(Base) {
  return class RenderScheduledApplication extends Base {
    bringToFront(...args) {
      if ((this._suppressBackgroundBringToFrontDepth ?? 0) > 0 && !this._backgroundUserActivated) return this;
      return super.bringToFront?.(...args);
    }

    render(...args) {
      if (args.some((arg) => arg && typeof arg === "object" && arg.focus === true)) {
        markApplicationLayerActivated(this);
      }
      this._renderSchedulerClosed = false;
      this._renderSchedulerClosing = false;
      this._renderSchedulerCloseDepth = 0;
      this._renderAfterAbortedClose = null;
      this._focusRenderAfterAbortedClose = null;
      clearDeferredFocusRender(this);
      return super.render(...args);
    }

    _cancelScheduledRenders() {
      clearDeferredFocusRender(this);
      this._renderSchedulerGeneration = (this._renderSchedulerGeneration ?? 0) + 1;
      this._renderQueueState = null;
      this._queuedRenderPromise = null;
      this._queuedRenderOptions = null;
      this._renderRequestedDuringQueue = false;
    }

    async close(options = {}) {
      const queuedOptions = this._queuedRenderOptions
        ?? (this._renderRequestedDuringQueue ? renderOptionsFor(this) : null);
      this._renderSchedulerCloseDepth = (this._renderSchedulerCloseDepth ?? 0) + 1;
      this._renderSchedulerClosing = true;
      if (queuedOptions) {
        this._renderAfterAbortedClose = renderOptionsFor(this, queuedOptions, this._renderAfterAbortedClose);
      }
      this._cancelScheduledRenders();
      try {
        return await super.close(options);
      } finally {
        this._renderSchedulerCloseDepth = Math.max(0, (this._renderSchedulerCloseDepth ?? 1) - 1);
        if (this._renderSchedulerCloseDepth === 0) {
          const abortedOptions = this._renderAfterAbortedClose;
          const abortedFocusOptions = this._focusRenderAfterAbortedClose;
          this._renderAfterAbortedClose = null;
          this._focusRenderAfterAbortedClose = null;
          this._renderSchedulerClosing = false;
          if (!this._renderSchedulerClosed) {
            if (abortedOptions) this.requestRender(abortedOptions);
            else if (abortedFocusOptions) requestFocusAwareRender(this, abortedFocusOptions);
          }
        }
      }
    }

    async _onClose(options) {
      this._renderSchedulerClosed = true;
      this._renderAfterAbortedClose = null;
      this._focusRenderAfterAbortedClose = null;
      this._cancelScheduledRenders();
      return super._onClose(options);
    }

    requestRender(options = {}) {
      return requestApplicationRender(this, options);
    }
  };
}
