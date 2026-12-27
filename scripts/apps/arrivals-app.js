import { MODULE_ID } from "../data/constants.js";
import { SkyholdData } from "../data/store.js";
import { findReadableHoldingEntry } from "../data/access-guard.js";
import { WindowFrameMixin } from "./common/window-frame.js";
import { RenderSchedulerMixin } from "./common/render-scheduler.js";
import { focusApplicationContent } from "./common/window-focus-keeper.js";
import { buildArrivalsBoardContext, handleArrivalsBoardAction, syncPendingArrivalRetry } from "./arrivals-board.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

export class SkyholdArrivalsApp extends WindowFrameMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))) {
  static instances = new Map();

  static open({ holdingId = "" } = {}) {
    const key = String(holdingId ?? "").trim();
    const existing = this.instances.get(key);
    if (existing && !existing._arrivalsClosed) {
      existing.render({ force: true, focus: true });
      return existing;
    }
    const app = new this({ holdingId: key });
    this.instances.set(key, app);
    Promise.resolve(app.render({ force: true, focus: true })).catch((error) => {
      this.instances.delete(key);
      console.error("FBL Skyhold | Failed to open arrivals window", error);
      globalThis.ui?.notifications?.error?.("Не удалось открыть окно прибывших.");
    });
    return app;
  }

  static rerenderOpen(options = {}) {
    for (const app of this.instances.values()) {
      if (!app._arrivalsClosed) app.requestRender({ focus: false, ...options });
    }
  }

  constructor({ holdingId = "" } = {}, options = {}) {
    super(options);
    this.holdingId = String(holdingId ?? "").trim();
    this.showArrivalArchive = false;
    this._arrivalsBusy = false;
    this._arrivalsError = "";
    this._pendingArrivalRetry = null;
    this._arrivalsClosed = false;
    this._dataHookId = globalThis.Hooks?.on?.("fblSkyholdDataChanged", () => {
      if (!this.rendered || this._arrivalsClosed) return;
      const { holding } = findReadableHoldingEntry(SkyholdData.view(), this.holdingId, { fallback: false });
      if (holding) syncPendingArrivalRetry(this, holding, globalThis.game?.user);
      this.requestRender({ focus: false });
    });
  }

  render(...args) {
    return this._arrivalsClosed ? this : super.render(...args);
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const data = SkyholdData.view();
    const { holding } = findReadableHoldingEntry(data, this.holdingId, { fallback: false });
    if (!holding) {
      return {
        ...context,
        hasHolding: false,
        holdingName: "Поселение",
        board: null
      };
    }
    const board = buildArrivalsBoardContext(holding, {
      user: globalThis.game?.user,
      revision: Number(data?.meta?.revision ?? 0),
      showArchive: this.showArrivalArchive,
      busy: this._arrivalsBusy,
      error: this._arrivalsError,
      canRetry: Boolean(this._pendingArrivalRetry),
      inTenday: false
    });
    return {
      ...context,
      hasHolding: true,
      holdingName: holding.name || "Поселение",
      board
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    this._bindWindowFrameSync(root);
    this._delegatedAbortController?.abort?.();
    const controller = new AbortController();
    this._delegatedAbortController = controller;
    root.addEventListener("click", (event) => {
      const element = event.target?.closest?.("[data-action]");
      if (!element || !root.contains(element)) return;
      const action = String(element.dataset.action ?? "");
      if (action === "arrivals-close") {
        event.preventDefault();
        return this.close();
      }
      if (action.startsWith("arrival-")) {
        event.preventDefault();
        event.stopPropagation();
        return handleArrivalsBoardAction(this, action, element, { holdingId: this.holdingId });
      }
    }, { signal: controller.signal });
    focusApplicationContent(this, {
      root,
      options,
      preferredSelector: "[data-action='arrival-vote']:not([disabled]), [data-action='arrival-add-custom'], [data-action='arrivals-close']"
    });
  }

  async close(options = {}) {
    this._arrivalsClosed = true;
    this._renderSchedulerClosed = true;
    return super.close(options);
  }

  async _onClose(options) {
    this._arrivalsClosed = true;
    await super._onClose(options);
    this._delegatedAbortController?.abort?.();
    this._delegatedAbortController = null;
    this._unbindWindowFrameSync();
    if (this._dataHookId !== undefined && this._dataHookId !== null) {
      globalThis.Hooks?.off?.("fblSkyholdDataChanged", this._dataHookId);
    }
    this._dataHookId = null;
    if (SkyholdArrivalsApp.instances.get(this.holdingId) === this) {
      SkyholdArrivalsApp.instances.delete(this.holdingId);
    }
  }
}

SkyholdArrivalsApp.DEFAULT_OPTIONS = {
  classes: ["fbl-skyhold", "fbl-skyhold-arrivals-app"],
  tag: "section",
  window: { title: "Прибывшие и голосование", icon: "fa-solid fa-user-plus", resizable: true },
  position: { width: 880, height: 700 }
};

SkyholdArrivalsApp.PARTS = {
  body: { template: `modules/${MODULE_ID}/templates/arrivals-app.hbs` }
};
