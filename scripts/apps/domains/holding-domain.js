// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { SkyholdData } from "../../data/store.js";
import { DEFAULT_NORMAL_LABOR_QD } from "../../data/labor-budget.js";
import { makeId } from "../../data/utils.js";
import { generatorOptionSets } from "../../generators/resident-generator.js";
import { socialBackgroundOptions } from "../../generators/resident-rules.js";
import { resourceOptions, resourceUnit } from "../../core/resources.js";
import { prepareResourceCatalogEditor } from "../../data/resources/resource-editor.js";
import { marketEconomySummary } from "../../data/market/economy.js";
import { readableHoldings, warnNoHoldingAccess } from "../../data/access-guard.js";
import { createShipRecord } from "../../data/ships.js";


export const HoldingDomain = {
_getVisibleHoldings(data, canEdit) {
  if (canEdit) return Array.isArray(data.holdings) ? data.holdings : [];
  return readableHoldings(data);
},

_resolveActiveHolding(data, visibleHoldings) {
  if (!visibleHoldings.length) {
    this.activeHoldingId = null;
    return null;
  }

  const active = visibleHoldings.find((holding) => holding.id === this.activeHoldingId) ?? visibleHoldings[0];
  this.activeHoldingId = active.id;
  return data.holdings.find((holding) => holding.id === active.id) ?? active;
},

_activeWritableHoldingId(data = SkyholdData.view()) {
  const visibleHoldings = this._getVisibleHoldings(data, Boolean(game.user?.isGM));
  const id = String(this.activeHoldingId ?? "");
  return visibleHoldings.some((holding) => String(holding?.id ?? "") === id) ? id : "";
},

_warnNoActiveHolding() {
  warnNoHoldingAccess();
  this.requestRender?.();
},

_resolveActiveHoldingScopedPath(data, path = "", holdingId = this._activeWritableHoldingId(data)) {
  const suffix = String(path ?? "").match(/^holdings\.\d+\.(.+)$/)?.[1];
  if (!suffix) return "";
  if (!holdingId || !this._getVisibleHoldings(data, Boolean(game.user?.isGM)).some((holding) => holding.id === holdingId)) return "";
  const holdingIndex = (Array.isArray(data?.holdings) ? data.holdings : []).findIndex((holding) => String(holding?.id ?? "") === holdingId);
  if (holdingIndex < 0) return "";
  return `holdings.${holdingIndex}.${suffix}`;
},

async _updateActiveHolding(updater, { reason = "active-holding:update" } = {}) {
  const holdingId = this._activeWritableHoldingId(SkyholdData.view());
  if (!holdingId) {
    this._warnNoActiveHolding();
    return null;
  }
  return SkyholdData.updateHolding(holdingId, updater, { fallback: false, reason });
},

async _updateActiveHoldingPath(path, value, {
  reason = "active-holding:path", holdingId = this._activeWritableHoldingId(), expectedRevision
} = {}) {
  if (!holdingId) { this._warnNoActiveHolding(); return false; }
  const updated = await SkyholdData.transaction((data) => {
    if (expectedRevision !== undefined && expectedRevision !== data.meta?.revision) {
      return SkyholdData.skipTransaction("revision-changed");
    }
    const scopedPath = this._resolveActiveHoldingScopedPath(data, path, holdingId);
    if (!scopedPath) return SkyholdData.skipTransaction(false);
    foundry.utils.setProperty(data, scopedPath, value);
    return true;
  }, { reason, scope: "holdings" });
  if (updated === "revision-changed") {
    ui.notifications.warn("Данные владения изменились. Повторите действие после обновления.");
    return false;
  }
  if (!updated) this._warnNoActiveHolding();
  return updated;
},

_prepareTabs(canEdit, holding, labelsArg = null) {
  const labels = labelsArg ?? this._contextLabels(holding);
  const tabs = [
    { id: "overview", label: "Обзор", icon: "fa-solid fa-compass" },
    { id: "people", label: labels.peopleTab, icon: "fa-solid fa-people-group" },
    { id: "buildings", label: labels.buildingsTab, icon: labels.buildingsIcon },
    { id: "defense", label: "Оборона", icon: "fa-solid fa-shield-halved" },
    { id: "special", label: "Особое", icon: "fa-solid fa-sparkles" },
    { id: "storage", label: labels.storageTab, icon: "fa-solid fa-box-archive" },
    { id: "external-market", label: "Внешний рынок", icon: "fa-solid fa-store" }
  ];

  if (canEdit) tabs.push({ id: "gm", label: "ГМ", icon: "fa-solid fa-user-shield" });
  return tabs;
},

_contextLabels(holding) {
  if (holding?.type === "ship") {
    return {
      peopleTab: "Экипаж",
      peopleTitle: "Экипаж",
      peopleHint: "Офицеры, матросы, специалисты, пассажиры и наемники.",
      buildingsTab: "Узлы",
      buildingsTitle: "Узлы и отсеки",
      buildingsHint: "Отсеки, вооружение, улучшения, поврежденные системы и важные корабельные объекты.",
      buildingsIcon: "fa-solid fa-ship",
      storageTab: "Груз",
      storageTitle: "Груз и припасы",
      storageHint: "Груз, припасы, контрабанда, топливо, деньги и корабельное имущество."
    };
  }

  return {
    peopleTab: "Жители",
    peopleTitle: "Жители",
    peopleHint: "Жители, специалисты, семьи, гости, наемники и проблемные персонажи.",
    buildingsTab: "Здания",
    buildingsTitle: "Здания",
    buildingsHint: "Постройки, уровни, статусы, рабочие места и будущие механические эффекты.",
    buildingsIcon: "fa-solid fa-building",
    storageTab: "Хранилище",
    storageTitle: "Хранилище",
    storageHint: "Ресурсы и имущество владения. Пока без автоматической экономики."
  };
},

_prepareGeneratorContext(holding) {
  const options = generatorOptionSets(this.generatorConfig);
  const preview = (this.generatorPreview ?? []).map((person, index) => {
    const badges = this._traitBadges(person.traitsText ?? person.traits);
    return {
      ...person,
      _index: index,
      ageGroup: this._ageGroup(person),
      ageLine: this._ageLine(person),
      raceLine: this._raceLine(person),
      workerTypeLabel: this._workerType(person),
      workerTypeStyle: this._workerTypeStyle(person),
      attributeSummary: this._attributeSummary(person),
      moraleValue: this._calculatePersonMorale(person, holding).total,
      traitBadges: badges,
      hasTraitBadges: badges.length > 0,
      traitsBrief: badges.map((trait) => trait.name).join(", ") || "—",
      selected: person._selected !== false,
      editing: this.activeGeneratedPersonIndex === index,
      cultureOptions: this._cultureOptions?.(person.culture) ?? [{ value: person.culture || "", label: person.culture || "—", selected: true }],
      beliefOptions: this._beliefOptions?.(person.belief) ?? [{ value: person.belief || "", label: person.belief || "—", selected: true }],
      backgroundOptions: socialBackgroundOptions(person.background)
    };
  });

  const currentRegion = String(holding?.overview?.region ?? "").trim() || "Регион не указан";

  return {
    ...this.generatorConfig,
    options,
    preview,
    hasPreview: preview.length > 0,
    currentRegion
  };
},


_resourceCatalogContext(data, canEdit = false) {
  return prepareResourceCatalogEditor(data?.catalog?.resources, { canEdit });
},

_marketCatalogContext(data) {
  const summary = marketEconomySummary(data?.catalog?.marketEconomy, data?.catalog?.eventRegions ?? []);
  return {
    ...summary,
    marketCount: summary.locationCount,
    activeMarketCount: summary.locationCount,
    offerCount: summary.baseOfferCount
  };
},

_holdingIndex(holding) {
  if (holding?.id && this._contextHoldingId === holding.id && Number.isInteger(this._contextHoldingIndex)) {
    return this._contextHoldingIndex;
  }
  const data = this._contextData ?? SkyholdData.view();
  return data.holdings.findIndex((item) => item.id === holding?.id);
},

_emptyRowFor(collection, data = null) {
  const id = makeId("row", 12);

  if (collection.endsWith(".people.list")) {
    return {
      id,
      name: "Новый житель",
      role: "Без работы",
      sex: "",
      age: 30,
      ageGroup: "Вз",
      culture: "",
      belief: "",
      background: "",
      race: "Человек",
      subrace: "Гвирл",
      militarySalaryModifier: 0,
      wageDailyOverrideCopper: null,
      volunteerLabor: false,
      volunteerReason: "",
      moraleBase: -1,
      moraleWork: 0,
      moraleHome: 0,
      moraleManual: 0,
      moraleDelta: -1,
      home: "Без жилья",
      attributes: {
        strength: 3,
        agility: 3,
        wits: 3,
        empathy: 3
      },
      traitsText: "",
      appearance: "",
      status: "",
      notes: ""
    };
  }

  if (collection.endsWith(".buildings.list")) {
    return {
      id,
      templateId: "",
      name: "Новая постройка",
      type: "Особые",
      status: "Проект",
      constructionStatus: "planned",
      constructionCrewId: "",
      requirements: { food: 0, technology: 0, culture: 0, war: 0 },
      bonuses: { food: 0, technology: 0, culture: 0, war: 0 },
      workersMin: 0,
      workersMax: 2,
      labor: { version: 2, capacityQd: 2 * DEFAULT_NORMAL_LABOR_QD },
      workerProfile: null,
      effect: "",
      production: "",
      functions: { production: false, income: false, defense: false, housing: false, storage: false, culture: false },
      productionResource: "",
      productionAmount: 0,
      productionPerWorker: 0,
      productionFormula: "",
      productionLines: [],
      income: { base: 0, perWorker: 0, formula: "", risk: 0, illegal: false },
      defense: { base: 0, perStep: 0, workerStep: 0, combatTag: "garrison" },
      housing: { capacity: 0, comfort: 0, quality: 0, notes: "" },
      storage: { capacity: 0, security: 0, quality: 0 },
      productionPerDay: 0,
      workerRole: "",
      modifiers: "",
      reputation: 0,
      moraleDelta: 0,
      upkeep: 0,
      materialCosts: [],
      requiredBuildingIds: [],
      requiredAnyBuildingIds: [],
      icon: "fa-solid fa-building",
      img: "",
      buildDifficulty: 0,
      buildTarget: 6,
      buildProgress: 0,
      notes: ""
    };
  }

  if (collection.endsWith(".special.list")) {
    return {
      id,
      name: "Новая особенность",
      type: "Тип",
      visibility: "public",
      notes: ""
    };
  }

  if (collection.endsWith(".special.ships.list")) return createShipRecord(id);



  if (collection === "catalog.resources" || collection.endsWith(".catalog.resources")) {
    return {
      id,
      label: "Новый ресурс",
      unit: "ед.",
      icon: "fa-solid fa-cube",
      category: "Пользовательское",
      aliases: "",
      itemUuid: "",
      useInProduction: true,
      useInConstruction: true,
      isMoney: false,
      hidden: false,
      notes: ""
    };
  }

  if (/\.gm\.eventTables\.(general|external)\.rows$/.test(collection)) {
    const kind = collection.match(/\.gm\.eventTables\.(general|external)\.rows$/)?.[1] ?? "general";
    return {
      id,
      weight: kind === "external" ? 3 : 4,
      title: "Новое событие",
      condition: "",
      text: "",
      effect: "",
      requirements: { logic: "all", rules: [] },
      boosts: { logic: "any", rules: [] },
      visibility: "public",
      gmText: "",
      cooldown: 0,
      chainId: "",
      nextEventId: "",
      combatPreset: ""
    };
  }

  if (collection.endsWith(".storage.resources")) {
    const existingRows = String(collection ?? "")
      .split(".")
      .filter(Boolean)
      .reduce((value, key) => value?.[key], data) ?? [];
    const usedResourceIds = new Set((Array.isArray(existingRows) ? existingRows : [])
      .map((row) => String(row?.resourceId ?? "").trim())
      .filter(Boolean));
    const availableResource = resourceOptions("", "", { includeMoney: false })
      .find((option) => option.value !== "custom" && !usedResourceIds.has(option.value));
    if (availableResource) {
      return {
        id,
        resourceId: availableResource.value,
        name: availableResource.label,
        qty: 1,
        unit: resourceUnit(availableResource.value),
        notes: ""
      };
    }
    return {
      id,
      resourceId: "custom",
      name: "Новый материал",
      qty: 1,
      unit: "ед.",
      notes: ""
    };
  }

  return { id, name: "Новая запись", notes: "" };
}
};
