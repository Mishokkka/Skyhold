import { withBackgroundLayerGuard } from "./render-scheduler.js";
import { forgetProtectedSkyholdWindow } from "./window-focus-keeper.js";

const FRAME_KEYS = ["left", "top", "width", "height"];

function frameValue(value, { requirePositive = false } = {}) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  if (requirePositive && numeric <= 0) return null;
  return Math.round(numeric);
}

function shouldPreserveMovingSize(app, position, frame, key) {
  if (!Object.prototype.hasOwnProperty.call(position, key)) return true;
  const incoming = Number(position[key]);
  if (!Number.isFinite(incoming) || incoming <= 0) return true;
  const defaultValue = Number(app.constructor?.DEFAULT_OPTIONS?.position?.[key]);
  const current = Number(frame?.[key]);
  return Number.isFinite(defaultValue)
    && Number.isFinite(current)
    && Math.round(incoming) === Math.round(defaultValue)
    && Math.abs(Math.round(current) - Math.round(incoming)) > 1;
}

export function WindowFrameMixin(Base) {
  return class WindowFrameApplication extends Base {
    bringToFront(...args) {
      if ((this._suppressBackgroundBringToFrontDepth ?? 0) > 0 && !this._backgroundUserActivated) return this;
      return super.bringToFront?.(...args);
    }

    async _renderInitialFrame({ position, afterPosition } = {}) {
      this._initialFramePending = true;
      try {
        await this.render({ force: true, focus: true });
        if (!this.element || this._renderSchedulerClosed) return;
        if (position) this.setPosition({ ...position });
        afterPosition?.();
        this._bindWindowFrameSync(this.element);
      } finally {
        this._initialFramePending = false;
      }
    }

    async _onClose(options) {
      const frame = this._getWindowFrameElement();
      try {
        return await super._onClose(options);
      } finally {
        this._unbindWindowFrameSync();
        forgetProtectedSkyholdWindow(frame);
      }
    }

    setPosition(position = {}) {
      const nextPosition = position ?? {};
      const hasPositionKey = (key) => Object.prototype.hasOwnProperty.call(nextPosition, key);
      const moving = this.rendered && this.element && (hasPositionKey("left") || hasPositionKey("top"));

      if (moving && !this._initialFramePending && !this.fullscreen) {
        const liveFrame = this._captureWindowFrame();
        const rememberedFrame = this._lastWindowFrame ?? {};
        const frame = liveFrame ? {
          ...liveFrame,
          width: rememberedFrame.width ?? liveFrame.width,
          height: rememberedFrame.height ?? liveFrame.height
        } : this._lastWindowFrame;

        if (frame) {
          const preserveWidth = shouldPreserveMovingSize(this, nextPosition, frame, "width");
          const preserveHeight = shouldPreserveMovingSize(this, nextPosition, frame, "height");
          if (preserveWidth || preserveHeight) {
            const positionWithSize = { ...nextPosition };
            if (preserveWidth && Number.isFinite(Number(frame.width)) && Number(frame.width) > 0) positionWithSize.width = frame.width;
            if (preserveHeight && Number.isFinite(Number(frame.height)) && Number(frame.height) > 0) positionWithSize.height = frame.height;
            const result = super.setPosition(positionWithSize);
            this._queueWindowFrameSync();
            return result;
          }
        }
      }

      const result = super.setPosition(nextPosition);
      this._queueWindowFrameSync();
      return result;
    }

    _getWindowFrameElement(root = this.element) {
      return root?.closest?.(".application, .app, .window-app") ?? root?.parentElement?.closest?.(".application, .app, .window-app") ?? root;
    }

    _queueWindowFrameSync() {
      const sync = () => this._syncWindowFrameState();
      if (globalThis.requestAnimationFrame) requestAnimationFrame(sync);
      else setTimeout(sync, 0);
    }

    _bindWindowFrameSync(root = this.element) {
      this._unbindWindowFrameSync();
      const frame = this._getWindowFrameElement(root);
      if (!frame) return;

      const sync = () => this._syncWindowFrameState();
      const clamp = () => this._clampWindowFrameToViewport();
      this._windowFrameSyncHandler = sync;
      this._windowFrameViewportResizeHandler = clamp;
      const header = frame.querySelector?.(".window-header") ?? frame;
      header.addEventListener?.("pointerdown", sync, true);
      header.addEventListener?.("mousedown", sync, true);
      globalThis.window?.addEventListener?.("resize", clamp);

      if (typeof globalThis.ResizeObserver === "function") {
        this._windowFrameResizeObserver = new ResizeObserver(sync);
        this._windowFrameResizeObserver.observe(frame);
      }

      sync();
    }

    _clampWindowFrameToViewport() {
      if (!this.rendered || typeof this.setPosition !== "function") return false;
      const viewportWidth = Number(globalThis.window?.innerWidth);
      const viewportHeight = Number(globalThis.window?.innerHeight);
      if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) || viewportWidth <= 0 || viewportHeight <= 0) return false;
      const frame = this._captureWindowFrame();
      if (!frame || frame.left === undefined || frame.top === undefined) return false;
      const margin = 12;
      const width = Number.isFinite(frame.width) ? Math.min(frame.width, Math.max(240, viewportWidth - margin * 2)) : null;
      const height = Number.isFinite(frame.height) ? Math.min(frame.height, Math.max(180, viewportHeight - margin * 2)) : null;
      const maxLeft = Math.max(margin, viewportWidth - (width ?? 240) - margin);
      const maxTop = Math.max(margin, viewportHeight - (height ?? 180) - margin);
      const left = Math.max(margin, Math.min(frame.left, maxLeft));
      const top = Math.max(margin, Math.min(frame.top, maxTop));
      const next = {};
      if (left !== frame.left) next.left = left;
      if (top !== frame.top) next.top = top;
      if (width !== null && width !== frame.width) next.width = width;
      if (height !== null && height !== frame.height) next.height = height;
      if (!Object.keys(next).length) return false;
      super.setPosition(next);
      this._queueWindowFrameSync();
      return true;
    }

    _unbindWindowFrameSync() {
      const sync = this._windowFrameSyncHandler;
      if (sync) {
        const frame = this._getWindowFrameElement();
        const header = frame?.querySelector?.(".window-header") ?? frame;
        header?.removeEventListener?.("pointerdown", sync, true);
        header?.removeEventListener?.("mousedown", sync, true);
      }
      if (this._windowFrameViewportResizeHandler) {
        globalThis.window?.removeEventListener?.("resize", this._windowFrameViewportResizeHandler);
      }
      this._windowFrameResizeObserver?.disconnect?.();
      this._windowFrameResizeObserver = null;
      this._windowFrameSyncHandler = null;
      this._windowFrameViewportResizeHandler = null;
    }

    _syncWindowFrameState() {
      const frame = this._captureWindowFrame();
      if (!frame) return null;
      this._lastWindowFrame = frame;
      if (this.position && typeof this.position === "object") {
        for (const key of FRAME_KEYS) {
          const numeric = Number(frame[key]);
          if (!Number.isFinite(numeric)) continue;
          if ((key === "width" || key === "height") && numeric <= 0) continue;
          try { this.position[key] = Math.round(numeric); }
          catch (_error) {}
        }
      }
      return frame;
    }

    _captureWindowFrame() {
      const appShell = this._getWindowFrameElement();
      const rect = appShell?.getBoundingClientRect?.();
      const position = this.position ?? {};
      const frame = {};
      const setFrameValue = (key, value) => {
        const numeric = frameValue(value, { requirePositive: key === "width" || key === "height" });
        if (numeric !== null) frame[key] = numeric;
      };

      if (rect) {
        setFrameValue("left", rect.left);
        setFrameValue("top", rect.top);
        setFrameValue("width", rect.width);
        setFrameValue("height", rect.height);
      }

      for (const key of FRAME_KEYS) {
        if (frame[key] === undefined) setFrameValue(key, position[key]);
      }

      return Object.keys(frame).length ? frame : null;
    }

    _restoreWindowFrame(frame = null) {
      if (!frame || typeof this.setPosition !== "function" || !this.rendered || !this.element?.isConnected) return;
      const position = {};
      for (const key of FRAME_KEYS) {
        const numeric = frameValue(frame[key], { requirePositive: key === "width" || key === "height" });
        if (numeric !== null) position[key] = numeric;
      }
      if (Object.keys(position).length) return withBackgroundLayerGuard(this, () => super.setPosition(position));
    }
  };
}
