const windows = new Set();

export function watchCatalog(app) {
  windows.add(app);
}

export function unwatchCatalog(app) {
  windows.delete(app);
}

export function refreshCatalogWindows(source) {
  for (const app of windows) {
    if (app !== source && app.rendered) app.requestRender({ focus: false });
  }
}
