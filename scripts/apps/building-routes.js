import { requestSkyholdAppRender } from "./registry.js";
import { bringWindowFrameToFront, focusApplicationContent, rememberProtectedSkyholdWindow, windowFrameForElement } from "./common/window-focus-keeper.js";
import { SkyholdData, requestBuildingOperation } from "../data/store.js";
import { findReadableHoldingEntry } from "../data/access-guard.js";
import { hydrateTendayOperation } from "../engines/tenday/operation-payload.js";
import { projectTendayReportV74 } from "../engines/production/projection.js";
import { openUniqueBuilding } from "./unique-buildings/registry.js";
import { rememberAppClass, openWorkforcePlanner } from "./lazy-apps.js";
import { prepareBuildingAssets } from "./buildings/window-v74.js";
import { describeBuildingsTabV74 } from "./domains/building/tab-model-v74.js";
import { bindBuildingsTabV74 } from "./buildings/tab-v74.js";

export function latestBuildingTendayReport(holding, user) {
  if (!holding) return undefined;
  let raw = null;
  const log = holding.log;
  if (Array.isArray(log)) {
    for (let index = log.length - 1; index >= 0; index -= 1) {
      const entry = log[index];
      if (entry?.type !== "tenday") continue;
      const hydrated = hydrateTendayOperation(entry, { holdingId: holding.id, holdingName: holding.name });
      if (hydrated?.report) {
        raw = hydrated.report;
        break;
      }
    }
  }
  if (!raw) raw = holding.lastTendayReport ?? null;
  if (!raw) return undefined;
  return user?.isGM ? raw : projectTendayReportV74(holding, raw, user);
}

function readState({ holdingId }, data = SkyholdData.view()) {
  const { holding } = findReadableHoldingEntry(data, holdingId, { fallback: false });
  return { holding, catalog: data.catalog, revision: data.meta.revision, user: game.user,
    lastReport: latestBuildingTendayReport(holding, game.user) };
}

const ports = { readState, openBuilding, openTemplateBrowser, refreshBuildings: () => requestSkyholdAppRender({ deferForActiveWindow: false }), dispatch: requestBuildingOperation, openWorkforcePlanner, openUniqueBuilding };

function findOpenWindow(Window, { holdingId, buildingId }) {
  for (const app of Window.instances ?? []) {
    if (app.constructor !== Window) continue;
    if (String(app.holdingId ?? "") !== String(holdingId ?? "")) continue;
    if (buildingId !== undefined && String(app.buildingId ?? "") !== String(buildingId ?? "")) continue;
    return app;
  }
  return null;
}

function raiseBuildingWindow(app) {
  const frame = app?._getWindowFrameElement?.() ?? windowFrameForElement(app?.element) ?? app?.element;
  app?.bringToFront?.();
  if (frame) {
    rememberProtectedSkyholdWindow(frame);
    bringWindowFrameToFront(frame);
  }
  focusApplicationContent(app, { options: { focus: true } });
}

async function showWindow(Window, options) {
  rememberAppClass(Window);
  const existing = findOpenWindow(Window, options);
  if (existing) {
    if (options.returnTo !== undefined) existing.returnToParent = options.returnTo;
    if (options.templateId) existing.showPassport(options.templateId);
    await existing.render({ force: true, focus: true });
    raiseBuildingWindow(existing);
    return existing;
  }
  const app = new Window({ ...options, ports });
  if (options.templateId) app.showPassport(options.templateId);
  Window.instances?.add(app);
  try {
    await app.render({ force: true, focus: true });
    raiseBuildingWindow(app);
  } catch (error) {
    if (!app.rendered) Window.instances?.delete(app);
    console.error("FBL Skyhold | Failed to open building window", error);
  }
  return app;
}

export async function openBuilding(options) {
  const unique = !options.standard && openUniqueBuilding(options);
  if (unique) return unique;
  const { BuildingWindowV74 } = await import("./buildings/building-window.js");
  return showWindow(BuildingWindowV74, options);
}

export async function openTemplateBrowser(options) {
  const { TemplateBrowserV74 } = await import("./buildings/template-browser-v74.js");
  return showWindow(TemplateBrowserV74, options);
}

export async function prepareBuildingTab(owner, data, holdingId) {
  await prepareBuildingAssets();
  const snapshot = readState({ holdingId }, data);
  if (!snapshot.holding) return null;
  owner._buildingSnapshot = snapshot;
  const session = owner._buildingSessions?.get(holdingId);
  return { ...describeBuildingsTabV74(snapshot, session), notice: session?.notice };
}

export function mountBuildingTab(owner, root) {
  const snapshot = owner._buildingSnapshot;
  if (!root || !snapshot?.holding) return null;
  const holdingId = snapshot.holding.id;
  return bindBuildingsTabV74(owner, root, { ...ports, snapshot, openBuilding, openTemplateBrowser,
    render: () => owner.rendered && owner.activeHoldingId === holdingId && owner.activeTab === "buildings"
      ? owner.render({ focus: false }) : null });
}
