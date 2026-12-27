import { MODULE_ID } from "../../data/constants.js";
import { SkyholdData } from "../../data/store.js";
import { normalizeRacesCatalog } from "../../data/races.js";
import { collectFaithSuggestions, computeCountryDemographics, resolveRaceFaithDistribution } from "../../engines/demographics/resolver.js";
import { formatFaithBars, formatFaiths, weightEdit, weightGroup } from "../domains/demographic-fields.js";
import { dispatchDelegatedAction } from "../common/delegated-events.js";
import { PendingFieldSavesMixin } from "../common/pending-field-saves.js";
import { RenderSchedulerMixin } from "../common/render-scheduler.js";
import { rememberApplicationFocusReturn, restoreApplicationFocus } from "../common/window-focus-keeper.js";
import { bindInputGuards } from "../../utils/input-guards.js";
import { refreshCatalogWindows, unwatchCatalog, watchCatalog } from "./catalog-windows.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

function escapeHtml(value = "") {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderFaithBarsHtml(bars = []) {
  if (!bars.length) return '<p class="fbls-empty">Нет заданных верований — в карточке жителя будет «Не указано».</p>';
  return `<div class="fbls-demo-bars">${bars.map((row) => (
    `<div class="fbls-demo-bar-row"><div class="fbls-demo-bar-head"><span>${escapeHtml(row.name)}</span><strong>${escapeHtml(row.pctText)}</strong></div><div class="fbls-demo-bar-track"><span style="width:${escapeHtml(row.barWidth)}"></span></div></div>`
  )).join("")}</div>`;
}

export class SkyholdRacesEditorApp extends PendingFieldSavesMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))) {
  constructor(options = {}) {
    super(options);
    this._weightDrafts = {};
  }

  static open({ countryId, raceId } = {}) {
    if (!game.user?.isGM) return;
    const existing = foundry.applications?.instances?.get?.(this.DEFAULT_OPTIONS.id);
    if (existing) {
      if (countryId) existing.countryId = countryId;
      if (raceId) existing.raceId = raceId;
      existing.render({ force: true, focus: true });
      existing.bringToFront?.();
      return existing;
    }
    const app = new this();
    if (countryId) app.countryId = countryId;
    if (raceId) app.raceId = raceId;
    app.render({ force: true, focus: true });
    return app;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    if (!game.user?.isGM) return context;
    const data = SkyholdData.view();
    const races = normalizeRacesCatalog(data.catalog.races);
    const race = races.find((row) => row.id === this.raceId) ?? races[0];
    this.raceId = race.id;
    const countries = (data.catalog.marketEconomy?.countries ?? []).filter((row) => row && row.active !== false);
    const country = countries.find((row) => row.id === this.countryId) ?? countries[0] ?? null;
    this.countryId = country?.id ?? "";
    const countryFaithWeights = country ? computeCountryDemographics({ data, country }).faiths : {};
    const resolved = resolveRaceFaithDistribution({ countryFaithWeights, race });
    this._previewState = { countryFaithWeights, race };
    return {
      ...context,
      canEdit: true,
      race,
      neutral: race.sexMode === "neutral",
      sexLabel: race.sexMode === "neutral" ? "Н (нейтральный)" : "М / Ж",
      ownShare: 100 - race.countrySharePct,
      raceCount: races.length,
      races: races.map((row) => ({
        ...row,
        selected: row === race,
        sexChip: row.sexMode === "neutral" ? "Н" : "М/Ж"
      })),
      hasCountries: countries.length > 0,
      countries: countries.map((row) => ({ ...row, selected: row === country })),
      example: formatFaiths(resolved),
      exampleBars: formatFaithBars(resolved),
      beliefListId: `${this.id}-${race.id}-faiths`,
      suggestions: collectFaithSuggestions({ data, isGM: true }),
      weightGroups: [
        weightGroup("subraces", "Подрасы", race.subraces, [], { placeholder: "Например: Сенхедир, Аркандар…", emptyText: "Без разделения на подрасы.", draft: this._weightDrafts?.[`${race.id}:subraces`] }),
        weightGroup("ownFaithWeights", "Собственные верования расы", race.ownFaithWeights, [], { placeholder: "Выберите или введите верование…", emptyText: "Пусто — раса на 100% следует верованиям страны.", draft: this._weightDrafts?.[`${race.id}:ownFaithWeights`] })
      ]
    };
  }

  async _save(field) {
    if (!game.user?.isGM) return;
    const id = this.raceId;
    const { raceField, action } = field.dataset;
    const groupKey = field.closest?.("[data-weight-group]")?.dataset?.weightGroup;
    const draftKey = groupKey && id ? `${id}:${groupKey}` : "";
    const draftSnapshot = draftKey ? this._weightDrafts[draftKey] : undefined;
    const value = raceField === "countrySharePct" ? Number(field.value) : field.value;
    const edit = raceField ? null : weightEdit(field);
    const saved = await SkyholdData.transaction((data, { skip }) => {
      const races = normalizeRacesCatalog(data.catalog.races);
      const race = races.find((row) => row.id === id);
      if (!race) return skip(false);
      if (edit) {
        if (!edit(race)) return skip(false);
      } else race[raceField] = value;
      data.catalog.races = normalizeRacesCatalog(races);
      return true;
    }, { reason: "races-catalog", scope: "catalog" });
    if (saved) {
      if (action === "weight-add" && draftKey && this._weightDrafts[draftKey] === draftSnapshot) {
        delete this._weightDrafts[draftKey];
      }
      refreshCatalogWindows(this);
      this.requestRender({ focus: false });
    } else if (field.hasAttribute?.("data-weight-name")) {
      this.requestRender({ focus: false });
    }
  }

  _updateLiveSliderPreview(root, pctValue) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctValue) || 0)));
    const own = 100 - pct;
    const output = root.querySelector("[data-race-share-output]");
    if (output) output.textContent = `По стране ${pct}% · Собственные ${own}%`;
    const countryBar = root.querySelector("[data-race-split-country]");
    const ownBar = root.querySelector("[data-race-split-own]");
    if (countryBar) countryBar.style.width = `${pct}%`;
    if (ownBar) ownBar.style.width = `${own}%`;
    const previewHost = root.querySelector("[data-race-example-bars]");
    if (previewHost && this._previewState) {
      const resolved = resolveRaceFaithDistribution({
        countryFaithWeights: this._previewState.countryFaithWeights,
        race: { ...this._previewState.race, countrySharePct: pct }
      });
      previewHost.innerHTML = renderFaithBarsHtml(formatFaithBars(resolved));
    }
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    watchCatalog(this);
    this._events?.abort();
    this._events = new AbortController();
    const { signal } = this._events;
    bindInputGuards(root);
    root.addEventListener("input", ({ target }) => {
      if (target?.matches?.('input[type="range"][data-race-field="countrySharePct"]')) {
        this._updateLiveSliderPreview(root, target.value);
        return;
      }
      if (target instanceof HTMLElement && target.matches("[data-new-name], [data-new-weight]")) {
        const group = target.closest("[data-weight-group]");
        const groupKey = group?.dataset?.weightGroup;
        if (groupKey && this.raceId) {
          this._weightDrafts[`${this.raceId}:${groupKey}`] = {
            name: String(group.querySelector("[data-new-name]")?.value ?? ""),
            weight: String(group.querySelector("[data-new-weight]")?.value ?? "10")
          };
        }
      }
    }, { signal });
    root.addEventListener("change", (event) => {
      const field = event.target;
      if (!(field instanceof HTMLElement)) return;
      if (field.dataset.viewField) {
        this[field.dataset.viewField] = field.value;
        this.requestRender({ focus: false });
      } else if (field.matches("[data-race-field], [data-weight-name]")) {
        dispatchDelegatedAction(this, event, field, () => this._save(field));
      }
    }, { signal });
    root.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches("[data-new-name], [data-new-weight]")) return;
      event.preventDefault();
      const addBtn = target.closest("[data-weight-group]")?.querySelector('button[data-action="weight-add"]');
      if (addBtn) addBtn.click();
    }, { signal });
    root.addEventListener("click", (event) => {
      const button = event.target?.closest?.("button[data-action]");
      if (!button || !root.contains(button)) return;
      if (button.dataset.action === "race-select") {
        rememberApplicationFocusReturn(this, button);
        this.raceId = String(button.dataset.raceId ?? "");
        this.requestRender({ focus: false });
        return;
      }
      dispatchDelegatedAction(this, event, button, () => this._save(button));
    }, { signal });
    restoreApplicationFocus(this, { root });
  }

  async _onClose(options) {
    this._events?.abort();
    unwatchCatalog(this);
    await super._onClose(options);
  }
}

SkyholdRacesEditorApp.DEFAULT_OPTIONS = {
  id: "fbl-skyhold-races-editor",
  classes: ["fbl-skyhold", "fbl-skyhold-races-editor"],
  tag: "section",
  window: { title: "Настройки рас", icon: "fa-solid fa-users", resizable: true },
  position: { width: 940, height: 700 }
};
SkyholdRacesEditorApp.PARTS = { body: { template: `modules/${MODULE_ID}/templates/races-editor-app.hbs` } };
