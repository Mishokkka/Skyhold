import { bindDelegatedActions, unbindDelegatedActions } from "../common/delegated-events.js";
import { describeBuildingsTabV74, filterBuildingCards } from "../domains/building/tab-model-v74.js";
import { createBuildingCommandClient } from "./command-client.js";
import { buildingControlCommand, confirmBuildingCommand, prepareBuildingAssets, rememberBuildingFocus, restoreBuildingFocus } from "./window-v74.js";

/** Mount on a caller-owned tab. The caller supplies both navigation and refreshed snapshots. */
export async function bindBuildingsTabV74(owner, root, { snapshot, readState, dispatch, render, openBuilding, openTemplateBrowser, openWorkforcePlanner,
  confirm = confirmBuildingCommand }) {
  await prepareBuildingAssets();
  const holdingId = snapshot.holding.id;
  const controllerProperty = "_buildingsV74Controller";
  owner._buildingSessions ??= new Map();
  const session = owner._buildingSessions.get(holdingId) ?? {};
  owner._buildingSessions.set(holdingId, session);
  let searchCards = null;
  const redraw = () => render({ ...describeBuildingsTabV74(snapshot, session), notice: session.notice });
  const refresh = async () => {
    snapshot = await readState({ holdingId });
    searchCards = null;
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
    const focus = rememberBuildingFocus(owner, target);
    return async () => {
      await refresh();
      owner._applicationFocusReturn = focus;
      restoreBuildingFocus(owner, owner.element ?? root, true);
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
  const search = (event) => {
    if (!event.target.matches?.("[data-v74-query], [data-v74-filter]")) return;
    session.query = root.querySelector("[data-v74-query]")?.value ?? "";
    session.filter = root.querySelector("[data-v74-filter]")?.value ?? "";
    if (owner._pendingExternalRerender) {
      owner._pendingExternalRerender = false;
      const selector = event.target.matches("[data-v74-query]") ? "[data-v74-query]" : "[data-v74-filter]";
      const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = event.target;
      Promise.resolve(refresh()).then(() => {
        const doc = (owner.element ?? root)?.ownerDocument ?? globalThis.document;
        const current = doc?.activeElement;
        if (current && current !== doc?.body && current !== doc?.documentElement
          && current.isConnected !== false && !(owner.element ?? root)?.contains?.(current)) return;
        const next = (owner.element ?? root)?.querySelector?.(selector);
        if (!next || typeof next.focus !== "function") return;
        try {
          next.focus({ preventScroll: true });
          if (Number.isFinite(start) && typeof next.setSelectionRange === "function") {
            next.setSelectionRange(start, end, direction ?? "none");
          }
        } catch (_error) {
          // Ignore non-selectable controls.
        }
      });
      return;
    }
    searchCards ??= describeBuildingsTabV74(snapshot).cards;
    const ids = new Set(filterBuildingCards(searchCards, snapshot.user, session).cards.filter((card) => !card.filtered).map((card) => card.buildingId));
    for (const card of root.querySelectorAll("[data-v74-card]")) card.hidden = !ids.has(card.dataset.v74Card);
    const empty = root.querySelector("[data-v74-empty]");
    if (empty) empty.hidden = ids.size > 0;
  };
  root.addEventListener("input", search);
  root.addEventListener("change", search);
  const showMenu = (event) => {
    const menu = event.target.closest?.("[data-v74-card]")?.querySelector("details");
    if (!menu) return;
    event.preventDefault();
    menu.open = true;
    menu.querySelector("summary")?.focus();
  };
  root.addEventListener("contextmenu", showMenu);
  return () => {
    root.removeEventListener?.("input", search);
    root.removeEventListener?.("change", search);
    root.removeEventListener?.("contextmenu", showMenu);
    unbindDelegatedActions(owner, { controllerProperty });
  };
}
