import { bindDelegatedActions, unbindDelegatedActions } from "../common/delegated-events.js";
import { rememberApplicationFocusReturn, restoreApplicationFocus } from "../common/window-focus-keeper.js";
import { describeBuildingsTabV74 } from "../domains/building/tab-model-v74.js";
import { createBuildingCommandClient } from "./command-client.js";
import { buildingControlCommand, confirmBuildingCommand, prepareBuildingAssets } from "./window-v74.js";

/** Mount on a caller-owned tab. The caller supplies both navigation and refreshed snapshots. */
export async function bindBuildingsTabV74(owner, root, { snapshot, readState, dispatch, render, openBuilding, openTemplateBrowser, openWorkforcePlanner,
  confirm = confirmBuildingCommand }) {
  await prepareBuildingAssets();
  const holdingId = snapshot.holding.id;
  const controllerProperty = "_buildingsV74Controller";
  owner._buildingSessions ??= new Map();
  const session = owner._buildingSessions.get(holdingId) ?? {};
  owner._buildingSessions.set(holdingId, session);
  const redraw = () => render({ ...describeBuildingsTabV74(snapshot), notice: session.notice });
  const refresh = async () => {
    snapshot = await readState({ holdingId });
    await redraw();
    return snapshot.revision;
  };
  session.refresh = refresh;
  const client = session.client ??= createBuildingCommandClient({ dispatch, refresh: () => session.refresh(), confirm,
    notify: (status) => { session.notice = status; }, user: () => snapshot.user });
  const run = async (command, button) => {
    if (client.busy || client.canRetry) return null;
    const result = await client.run({ ...command, expectedRevision: snapshot.revision, holdingId }, { button });
    if (!result) await redraw();
    return result;
  };
  const move = (offset, button) => {
    const { cards } = describeBuildingsTabV74(snapshot);
    const ids = cards.map(({ buildingId }) => buildingId);
    const from = ids.indexOf(button.dataset.buildingId);
    if (!(offset < 0 ? cards[from]?.moveUp : cards[from]?.moveDown)) return;
    const to = from + offset;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    return run({ type: "instance-edit", action: "reorder", args: { buildingIds: ids } }, button);
  };
  const returnAfter = (target) => {
    const focus = rememberApplicationFocusReturn(owner, target);
    return async () => {
      await refresh();
      owner._applicationFocusReturn = focus;
      restoreApplicationFocus(owner, { root: owner.element ?? root });
    };
  };
  bindDelegatedActions(owner, root, {
    "v74-open-building": ({ currentTarget }) => openBuilding({
      holdingId, buildingId: currentTarget.dataset.buildingId, returnTo: returnAfter(currentTarget)
    }),
    "v74-open-catalog": ({ currentTarget }) => openTemplateBrowser({ holdingId, returnTo: returnAfter(currentTarget) }),
    "v74-workforce": ({ currentTarget }) => openWorkforcePlanner({ holdingId, sourceId: currentTarget.dataset.buildingId,
      functionId: currentTarget.dataset.functionId, returnTo: returnAfter(currentTarget) }),
    "v74-command": ({ currentTarget }) => {
      const { dataset } = currentTarget;
      const building = snapshot.holding.buildings.list.find(({ id }) => id === dataset.buildingId);
      return run(buildingControlCommand(dataset, { crewId: building?.constructionCrewId }), currentTarget);
    },
    "v74-move-up": ({ currentTarget }) => move(-1, currentTarget),
    "v74-move-down": ({ currentTarget }) => move(1, currentTarget),
    "v74-retry": async ({ currentTarget }) => {
      if (client.busy || !client.canRetry) return;
      const result = await client.retry({ button: currentTarget });
      if (!result) await redraw();
    }
  }, { controllerProperty });
  const showMenu = (event) => {
    const menu = event.target.closest?.("[data-v74-card]")?.querySelector("details");
    if (!menu) return;
    event.preventDefault();
    menu.open = true;
    menu.querySelector("summary").focus();
  };
  root.addEventListener("contextmenu", showMenu);
  return () => {
    root.removeEventListener?.("contextmenu", showMenu);
    unbindDelegatedActions(owner, { controllerProperty });
  };
}
