import { SkyholdData, requestBuildingOperation } from "../data/store.js";
import { findReadableHoldingEntry } from "../data/access-guard.js";
import { openUniqueBuilding } from "./unique-buildings/registry.js";
import { rememberAppClass, openWorkforcePlanner } from "./lazy-apps.js";
import { prepareBuildingAssets } from "./buildings/window-v74.js";
import { describeBuildingsTabV74 } from "./domains/building/tab-model-v74.js";
import { bindBuildingsTabV74 } from "./buildings/tab-v74.js";

function readState({ holdingId }, data = SkyholdData.view()) {
  const { holding } = findReadableHoldingEntry(data, holdingId, { fallback: false });
  return { holding, catalog: data.catalog, revision: data.meta.revision, user: game.user,
    lastReport: holding?.lastTendayReport };
}

const ports = { readState, dispatch: requestBuildingOperation, openWorkforcePlanner, openUniqueBuilding };

function showWindow(Window, options) {
  rememberAppClass(Window);
  const app = new Window({ ...options, ports });
  app.render({ force: true, focus: true });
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
  return { ...describeBuildingsTabV74(snapshot), notice: owner._buildingSessions?.get(holdingId)?.notice };
}

export function mountBuildingTab(owner, root) {
  const snapshot = owner._buildingSnapshot;
  if (!root || !snapshot?.holding) return null;
  const holdingId = snapshot.holding.id;
  return bindBuildingsTabV74(owner, root, { ...ports, snapshot, openBuilding, openTemplateBrowser,
    render: () => owner.rendered && owner.activeHoldingId === holdingId && owner.activeTab === "buildings"
      ? owner.render({ focus: false }) : null });
}
