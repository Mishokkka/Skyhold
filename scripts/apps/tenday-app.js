import { MODULE_ID } from "../data/constants.js";
import { formatCopperCurrencyCompact } from "../core/currency.js";
import { shouldRetainPendingOperation } from "../data/command-result.js";
import { SkyholdData, requestMarketOperation } from "../data/store.js";
import { makeId } from "../data/utils.js";
import { WindowFrameMixin } from "./common/window-frame.js";
import { RenderSchedulerMixin } from "./common/render-scheduler.js";
import { bindTabNavigation } from "./common/tab-navigation.js";
import { focusApplicationContent } from "./common/window-focus-keeper.js";
import { HIRING_AGENCY_REPORT_PREFIX, hydrateTendayOperation, SCHOOL_MILESTONE_REPORT_PREFIX } from "../engines/tenday/operation-payload.js";
import { projectTendayReportV74, tendayProductionReportRows, tendayWorkAttention } from "../engines/production/projection.js";
import { foodStockPreview, shipPortPreview } from "./domains/tenday-preview.js";
import { normalizeFoodRationUnits } from "../engines/economy/food-rations.js";
import { buildArrivalsBoardContext, handleArrivalsBoardAction, syncPendingArrivalRetry } from "./arrivals-board.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const TABS = Object.freeze([
  { id: "summary", label: "Сводка", icon: "fa-solid fa-gauge-high" },
  { id: "economy", label: "Хозяйство", icon: "fa-solid fa-industry" },
  { id: "events", label: "События", icon: "fa-solid fa-dice" },
  { id: "arrivals", label: "Прибывшие", icon: "fa-solid fa-user-plus" },
  { id: "changes", label: "Изменения", icon: "fa-solid fa-code-compare" }
]);

function finiteNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function displayValue(value) {
  const text = String(value ?? "").trim();
  return text || "—";
}

function signedNumber(value, formatter = (number) => String(number)) {
  const number = finiteNumber(value, 0);
  return `${number > 0 ? "+" : ""}${formatter(number)}`;
}

function changeDirectionClass(change = {}) {
  if (change.direction === "up") return "is-positive";
  if (change.direction === "down") return "is-negative";
  return "is-neutral";
}

function treasuryChange(money) {
  if (![money?.before, money?.after].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const delta = money.after - money.before;
  const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
  return {
    key: "money", label: "Казна", beforeText: formatCopperCurrencyCompact(money.before), afterText: formatCopperCurrencyCompact(money.after),
    deltaText: sign + formatCopperCurrencyCompact(Math.abs(delta)), hasDelta: delta !== 0,
    directionClass: delta > 0 ? "is-positive" : delta < 0 ? "is-negative" : "is-neutral"
  };
}

function preparedChange(change = {}, owner = null) {
  let beforeText = change.beforeText ?? displayValue(change.before);
  let afterText = change.afterText ?? displayValue(change.after);
  if (change.key === "progress") {
    beforeText = `${beforeText}/${change.beforeTargetText ?? change.beforeTarget ?? "—"}`;
    afterText = `${afterText}/${change.afterTargetText ?? change.afterTarget ?? "—"}`;
  }
  if (change.key === "money" && owner?._formatCopperCurrency) {
    beforeText = owner._formatCopperCurrency(change.before);
    afterText = owner._formatCopperCurrency(change.after);
  }
  return {
    ...change,
    beforeText: displayValue(beforeText),
    afterText: displayValue(afterText),
    deltaText: change.deltaText ?? "",
    hasDelta: Number.isFinite(Number(change.delta)) && Math.abs(Number(change.delta)) > 0.0001,
    directionClass: changeDirectionClass(change)
  };
}

function preparedEntity(row = {}, owner = null) {
  return { ...row, changes: (row.changes ?? []).map((change) => preparedChange(change, owner)) };
}

function eventEffectText(effect = {}, owner = null) {
  const amount = finiteNumber(effect?.amount, 0);
  const formatted = signedNumber(amount, (value) => owner?._formatNumber?.(value) ?? String(value));
  const type = String(effect?.type ?? "resource");
  if (type === "money") return `Казна ${formatted} медных`;
  if (type === "development") return `${({ food: "Еда", technology: "Технологии", culture: "Культура", war: "Война" })[effect?.key] ?? effect?.key ?? "Развитие"} ${formatted}`;
  if (type === "modifier") return `Модификатор «${({ defense: "Оборона", reputation: "Репутация", morale: "Мораль" })[effect?.key] ?? effect?.key ?? "эффект"}» ${formatted}`;
  return `${effect?.name || effect?.resourceId || "Ресурс"} ${formatted}`;
}

function financeReportRows(finance = {}, owner = null) {
  const kindLabels = {
    wage: "зарплата",
    "building-base-upkeep": "базовое содержание",
    "building-operating-upkeep": "эксплуатация",
    "loan-payment": "платёж по договору",
    other: "обязательство"
  };
  const currency = (value) => owner?._formatCopperCurrency?.(finiteNumber(value, 0)) ?? `${Math.max(0, Math.floor(finiteNumber(value, 0)))} ММ`;
  return (finance?.obligations ?? []).map((row) => {
    const recipient = String(row?.meta?.recipientName ?? row?.recipientId ?? "Получатель");
    const kind = kindLabels[String(row?.kind ?? "other")] ?? kindLabels.other;
    const due = currency(row?.dueCopper);
    const paid = currency(row?.paidCopper);
    const outstanding = Math.max(0, finiteNumber(row?.outstandingCopper, 0));
    const state = outstanding > 0 ? `долг ${currency(outstanding)}` : "оплачено полностью";
    const orphaned = row?.status === "orphaned" ? "; получатель удалён — нужно решение GM" : "";
    return `${recipient}: ${kind} ${due}; выплачено ${paid}; ${state}${orphaned}.`;
  });
}

function economySections(report = {}, owner = null, treasury = null) {
  const treasuryRows = [...(report?.treasurySummary?.lines ?? [])];
  if (treasury) treasuryRows.unshift(`За весь период: ${treasury.beforeText} → ${treasury.afterText} (${treasury.deltaText}).`);
  return [
    { key: "ledger-truncated", title: "Сокращённый журнал", icon: "fa-solid fa-list", rows: report?.ledgerTruncated ? [`Показано ${report.ledger?.length ?? 0} из ${report.ledgerCount ?? 0} операций; денежные итоги включают весь период.`] : [] },
    { key: "food", title: "Питание", icon: "fa-solid fa-bowl-food", rows: report?.foodSummary?.lines ?? [] },
    { key: "notices", title: "Обратите внимание", icon: "fa-solid fa-circle-info", rows: report?.notices ?? [] },
    { key: "production", title: "Произведено", icon: "fa-solid fa-gears", rows: report?.produced ?? [] },
    { key: "income", title: "Доход", icon: "fa-solid fa-coins", rows: report?.income ?? [] },
    { key: "consumption", title: "Расходы производства", icon: "fa-solid fa-box-open", rows: report?.consumed ?? [] },
    { key: "construction", title: "Строительство и ремонт", icon: "fa-solid fa-person-digging", rows: report?.constructionSummary?.lines ?? [] },
    { key: "trade", title: "Торговля", icon: "fa-solid fa-shop", rows: report?.tradeSummary?.lines ?? [] },
    { key: "treasury", title: "Казна", icon: "fa-solid fa-vault", rows: treasuryRows },
    { key: "finance", title: "Денежные обязательства", icon: "fa-solid fa-file-invoice-dollar", rows: financeReportRows(report?.finance, owner) },
    { key: "work", title: "Другие процессы", icon: "fa-solid fa-list-check", rows: report?.work ?? [] },
    { key: "partial", title: "Выполнено частично", icon: "fa-solid fa-triangle-exclamation", rows: report?.partial ?? [], warning: true },
    { key: "skipped", title: "Не выполнено", icon: "fa-solid fa-triangle-exclamation", rows: report?.skipped ?? [], warning: true },
    { key: "formulas", title: "Броски и формулы", icon: "fa-solid fa-square-root-variable", rows: report?.formulas ?? [], technical: true }
  ].map((section) => ({ ...section, rows: section.rows.map((text) => Array.isArray(text?.details) ? text : { text: String(text) }) }))
    .filter((section) => section.rows.length > 0);
}

export function controlCheckRows(control, completed) {
  if (!control) return [];
  const pools = control.crime || control.unrest
    ? [["Преступность", control.crime, control.crimeDice, control.crimeRiskPercent],
      ["Беспорядки", control.unrest, control.unrestDice, control.unrestRiskPercent]]
    : [["Контроль", control, control.crimeDeficit]];
  return pools.map(([label, pool, dice, percent]) => {
    if (!completed) return { label, text: dice ? `${dice}к6${percent == null ? "" : ` · ${percent}%`}` : "Проверка не требуется" };
    const rolls = pool?.rolls ?? [];
    if (!rolls.length && !dice) return { label, text: "Проверка не требуется" };
    const result = `шестёрок: ${pool?.successes ?? 0}`;
    return { label, text: `${rolls.length && rolls.length <= 6 ? rolls.join(", ") : `${dice}к6`} → ${result}`,
      details: rolls.length > 6 ? rolls.join(", ") : "" };
  });
}

export function tendayStepLabel(prepared, index = 1) {
  const step = Math.max(1, Number(index) || 1);
  const count = Math.max(1, Math.round(Number(prepared?.events?.periods ?? (Number(prepared?.qd || 40) / 40)) || 1));
  const before = Number.isFinite(Number(prepared?.clock?.beforePeriod))
    ? Number(prepared.clock.beforePeriod)
    : Math.max(0, Number(prepared?.clock?.afterPeriod ?? 1) - count);
  return `Десятник №${before + step}${count > 1 ? ` · шаг ${step} из ${count}` : ""}`;
}

function attentionRows(prepared = {}) {
  const warnings = (prepared?.warnings ?? []).map((warning) => ({
    key: String(warning?.key ?? "warning"),
    severity: String(warning?.severity ?? "warning"),
    icon: warning?.severity === "danger" ? "fa-solid fa-circle-exclamation" : "fa-solid fa-triangle-exclamation",
    title: warning?.severity === "danger" ? "Критическое последствие" : "Требует внимания",
    text: String(warning?.text ?? ""),
    openTransport: String(warning?.key ?? "").startsWith("transport-")
  }));
  const existing = new Set(warnings.map((row) => row.key));
  const readiness = (prepared?.readiness?.alerts ?? [])
    .filter((alert) => !existing.has(String(alert?.key ?? "")))
    .map((alert) => ({
      key: String(alert?.key ?? "readiness"),
      severity: String(alert?.severity ?? "info"),
      icon: String(alert?.icon ?? "fa-solid fa-circle-info"),
      title: String(alert?.title ?? "Перед десятником"),
      text: String(alert?.text ?? "")
    }));
  return [...warnings, ...readiness];
}

function resultStatus(phase, rows, hasWorkWarnings) {
  if (phase === "stale") return { label: "Расчёт устарел", css: "is-warning", icon: "fa-solid fa-rotate" };
  if (phase === "applying") return { label: "Сохранение", css: "is-ready", icon: "fa-solid fa-spinner fa-spin" };
  if (phase === "error") return { label: "Ошибка", css: "is-danger", icon: "fa-solid fa-circle-exclamation" };
  if (phase === "history") return { label: "Сохранённый отчёт", css: "is-complete", icon: "fa-solid fa-box-archive" };
  if (phase === "result") return { label: "Десятник проведён", css: "is-complete", icon: "fa-solid fa-circle-check" };
  if (rows.some((row) => row.severity === "danger")) return { label: "Есть тяжёлые последствия", css: "is-danger", icon: "fa-solid fa-circle-exclamation" };
  if (rows.length || hasWorkWarnings) return { label: "Требует внимания", css: "is-warning", icon: "fa-solid fa-triangle-exclamation" };
  return { label: "Расчёт готов", css: "is-ready", icon: "fa-solid fa-circle-check" };
}

export class SkyholdTendayApp extends WindowFrameMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))) {
  static instances = new Map();
  static preparedCache = new Map();
  static transportSessions = new Map();
  static transportInFlight = new Set();

  static rememberPrepared(key, prepared) {
    this.preparedCache.delete(key);
    this.preparedCache.set(key, prepared);
    while (this.preparedCache.size > 20) this.preparedCache.delete(this.preparedCache.keys().next().value);
  }

  static open({ workflow = null, holdingId = "", qd = 40 } = {}) {
    const id = String(holdingId ?? "");
    const instanceKey = `live:${id}`;
    const existing = this.instances.get(instanceKey);
    if (existing && !existing._tendayClosed) {
      if (workflow) existing.workflow = workflow;
      existing.render({ force: true, focus: true });
      return existing;
    }
    const app = new this({ workflow, holdingId: id, qd, instanceKey });
    this.instances.set(instanceKey, app);
    const rendered = app._renderInitialFrame();
    Promise.resolve(rendered).then(() => app._tendayClosed ? undefined : app.prepare()).catch((error) => app._setError(error));
    return app;
  }

  static openHistory({ workflow = null, holdingId = "", holdingName = "", operation = null } = {}) {
    const operationId = String(operation?.operationId ?? operation?.id ?? "");
    const id = String(holdingId ?? "");
    const instanceKey = `history:${id}:${operationId}`;
    const existing = this.instances.get(instanceKey);
    if (existing && !existing._tendayClosed) {
      if (workflow) existing.workflow = workflow;
      existing.render({ force: true, focus: true });
      return existing;
    }
    const prepared = hydrateTendayOperation(operation, { holdingId: id, holdingName });
    if (!prepared) return null;
    if (workflow?._summarizeEconomyReport) prepared.report = workflow._summarizeEconomyReport(prepared.report);
    const app = new this({ workflow, holdingId: id, qd: prepared.qd, instanceKey });
    app.prepared = prepared;
    app.rationUnitsPerResident = normalizeFoodRationUnits(prepared.rationUnitsPerResident ?? prepared?.report?.food?.selectedUnits, 10);
    app.result = { ok: true, operationId };
    app.phase = "history";
    this.instances.set(instanceKey, app);
    app._renderInitialFrame();
    return app;
  }

  static rerenderOpen(options = {}) {
    for (const app of this.instances.values()) {
      if (app._tendayClosed) continue;
      if (["result", "history"].includes(app.phase) || app.activeTab === "arrivals") {
        app.requestRender({ focus: false, ...options });
      }
    }
  }

  constructor({ workflow = null, holdingId = "", qd = 40, instanceKey = "" } = {}, options = {}) {
    super(options);
    this.workflow = workflow;
    this.holdingId = String(holdingId ?? "");
    this.qd = Math.max(40, Number(qd) || 40);
    this.instanceKey = String(instanceKey || `live:${this.holdingId}`);
    this.activeTab = "summary";
    this.fullscreen = false;
    this._savedNormalPosition = null;
    this.showArrivalArchive = false;
    this._arrivalsBusy = false;
    this._arrivalsError = "";
    this._pendingArrivalRetry = null;
    this.phase = "loading";
    this.prepared = null;
    this.result = null;
    this.error = "";
    this.rationUnitsPerResident = null;
    this._operationToken = null;
    this._transportBusy = false;
    this._transportFields = {};
    this._pendingFocusSelector = "";
    this._tendayClosed = false;
    this._dataHookId = globalThis.Hooks?.on?.("fblSkyholdDataChanged", () => this._onDataChanged());
    this._calendarHookId = globalThis.Hooks?.on?.("fblSkyholdCalendariaChanged", () => {
      if (this.rendered && ["preview", "transport"].includes(this.phase)) this.requestRender({ focus: false });
    });
  }

  async _getWorkflow() {
    if (this.workflow) return this.workflow;
    const { getSkyholdWorkflowService } = await import("../workflows/skyhold-workflow-service.js");
    this.workflow = getSkyholdWorkflowService();
    return this.workflow;
  }

  render(...args) {
    return this._tendayClosed ? this : super.render(...args);
  }

  async prepare() {
    if (this._tendayClosed) return;
    if (this.phase === "loading" && this._operationToken) return;
    if (this.phase === "applying") return;
    if (this.constructor.transportSessions.has(this.holdingId)) {
      this.phase = "transport";
      this.requestRender({ focus: false });
      return;
    }
    const token = Symbol("tenday-prepare");
    this._operationToken = token;
    this.phase = "loading";
    this.error = "";
    this.result = null;
    this.requestRender({ focus: false });
    try {
      const workflow = await this._getWorkflow();
      if (!workflow?._prepareTendayOperation) throw new Error("Workflow десятника недоступен.");
      const dataView = SkyholdData.view();
      const currentHolding = (dataView?.holdings ?? []).find((row) => String(row?.id ?? "") === this.holdingId) ?? null;
      this.rationUnitsPerResident = normalizeFoodRationUnits(
        this.rationUnitsPerResident ?? currentHolding?.gm?.food?.rationUnitsPerResident,
        10
      );
      const cacheKey = this._preparedCacheKey();
      const cached = this.constructor.preparedCache.get(cacheKey);
      // World labor settings can change without advancing Skyhold's revision.
      const dependencyHash = workflow._tendayDependencyHash?.(dataView, this.holdingId) ?? "";
      const prepared = cached?.dependencyHash && cached.dependencyHash === dependencyHash
        && workflow._isPreparedTendayCurrent(cached, dataView)
        ? cached
        : await workflow._prepareTendayOperation({
          holdingId: this.holdingId,
          qd: this.qd,
          rationUnitsPerResident: this.rationUnitsPerResident,
          dataView,
          dependencyHash
        });
      if (this._operationToken !== token) return;
      if (!prepared?.ok) {
        this.prepared = prepared?.transportReview ? prepared : null;
        this.phase = prepared?.transportReview ? "transport" : "error";
        this.error = prepared?.transportReview ? "" : String(prepared?.message || "Не удалось подготовить десятник.");
      } else {
        this.prepared = prepared;
        this.constructor.rememberPrepared(cacheKey, prepared);
        this.phase = "preview";
        this.error = "";
      }
    } catch (error) {
      if (this._operationToken !== token) return;
      this._setError(error);
    } finally {
      if (this._operationToken === token) this._operationToken = null;
      if (!this._tendayClosed) this.requestRender({ focus: false });
    }
  }

  _canChoosePeriod() {
    return globalThis.game?.user?.isGM === true && this.phase === "preview" && this.prepared?.ok
      && !this.prepared.calendariaGate?.snapshot?.available && [40, 80].includes(this.qd);
  }

  _rememberControlFocus(selector) {
    const doc = globalThis.document;
    const active = doc?.activeElement;
    if (active && active.isConnected && active !== doc?.body && active !== doc?.documentElement
      && this.element && !this.element.contains?.(active)) return;
    this._pendingFocusSelector = selector;
  }

  _changePeriod(qd) {
    if (!this._canChoosePeriod() || ![40, 80].includes(qd) || qd === this.qd) return;
    this._rememberControlFocus("[data-tenday-period]:not([disabled])");
    this.qd = qd;
    this.prepared = null;
    return this.prepare();
  }

  _preparedCacheKey() {
    return `${this.holdingId}:${this.qd}:ration-${normalizeFoodRationUnits(this.rationUnitsPerResident, 10)}`;
  }

  _setError(error) {
    if (this._tendayClosed) return;
    console.error("FBL Skyhold | Tenday window failed", error);
    this.phase = "error";
    this.error = String(error?.message ?? error ?? "Неизвестная ошибка десятника.");
    this._operationToken = null;
    this.requestRender?.({ focus: false });
  }

  _isStale(dataView = null) {
    dataView ??= SkyholdData.view();
    return Boolean(this.prepared && !this.prepared.historical && ["preview", "transport"].includes(this.phase)
      && (this.phase === "transport" && this.prepared.dataRevision !== dataView.meta?.revision
        || !this.workflow?._isPreparedTendayCurrent?.(this.prepared, dataView)));
  }

  _onDataChanged() {
    if (!this.rendered || !this.prepared) return;
    if (["preview", "transport"].includes(this.phase)) {
      if (this._isStale()) this.requestRender({ focus: false });
      return;
    }
    if (["result", "history"].includes(this.phase)) {
      const data = SkyholdData.view();
      const holding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === this.holdingId) ?? null;
      if (holding) syncPendingArrivalRetry(this, holding, globalThis.game?.user);
      this.requestRender({ focus: false });
    }
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const data = SkyholdData.view();
    const currentHolding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === this.holdingId) ?? null;
    const isGM = Boolean(game.user?.isGM);
    if (!currentHolding || (!isGM && currentHolding.visibility === "gm")) {
      return { ...context, isError: true, holdingMissing: true, error: "Отчёт недоступен." };
    }
    const prepared = this.prepared;
    const stale = this._isStale(data);
    const phase = stale ? "stale" : this.phase;
    const rawReport = prepared?.report ?? {};
    const canViewPolitics = currentHolding?.gm?.playersCanViewPolitics !== false;
    const report = isGM ? { ...rawReport } : {
      ...projectTendayReportV74(currentHolding, rawReport, game.user),
      work: (rawReport.work ?? []).filter((row) => {
        const text = String(row).replace(/^Десятник №?\d+: /u, "");
        if (text.startsWith(SCHOOL_MILESTONE_REPORT_PREFIX)) return false;
        if (!canViewPolitics && (text.startsWith("Политика:") || text.includes(": Политика (") || text.includes(": возврат сырья — "))) return false;
        if (text.startsWith(HIRING_AGENCY_REPORT_PREFIX) || text.includes("создана подсказка для решения ГМа о кандидатах")) return false;
        return true;
      })
    };
    if (report.production && (rawReport.production || !isGM)) {
      for (const [key, rows] of Object.entries(tendayProductionReportRows(report, { groupOutputs: true }))) report[key] = [...(report[key] ?? []), ...rows];
    }
    const rawChanges = prepared?.changeSet ?? {};
    const changeSet = isGM ? rawChanges : { clock: rawChanges.clock, date: rawChanges.date };
    const treasury = treasuryChange(changeSet.money);
    const owner = this.workflow;
    const changes = {
      core: [
        changeSet?.clock ? { ...preparedChange(changeSet.clock, owner), label: "Внутренние часы", beforeText: `${changeSet.clock.beforeText ?? changeSet.clock.before ?? 0} QD`, afterText: `${changeSet.clock.afterText ?? changeSet.clock.after ?? 0} QD` } : null,
        changeSet?.date ? preparedChange(changeSet.date, owner) : null,
        treasury?.hasDelta ? treasury : null,
        changeSet?.food && Math.abs(finiteNumber(changeSet.food.delta, 0)) > 0.0001 ? preparedChange(changeSet.food, owner) : null
      ].filter(Boolean),
      resources: (changeSet?.resources ?? []).map((row) => preparedChange(row, owner)),
      items: (changeSet?.items ?? []).map((row) => preparedChange(row, owner)),
      buildings: (changeSet?.buildings ?? []).map((row) => preparedEntity(row, owner)),
      residents: (changeSet?.residents ?? []).map((row) => preparedEntity(row, owner)),
      development: (changeSet?.development ?? []).map((row) => preparedChange(row, owner)),
      modifiers: (changeSet?.modifiers ?? []).map((row) => preparedChange(row, owner)),
      politics: (changeSet?.politics ?? []).map((row) => preparedChange(row, owner)),
      shipments: (changeSet?.shipments ?? []).map((row) => preparedEntity(row, owner)),
      ships: (changeSet?.ships ?? []).map((row) => preparedEntity(row, owner))
    };
    const changeGroups = [
      { key: "core", title: "Ключевые значения", icon: "fa-solid fa-chart-line", rows: changes.core, simple: true },
      { key: "resources", title: "Ресурсы", icon: "fa-solid fa-boxes-stacked", rows: changes.resources, simple: true, locations: true },
      { key: "items", title: "Предметы", icon: "fa-solid fa-sack", rows: changes.items, simple: true, locations: true },
      { key: "buildings", title: "Здания и проекты", icon: "fa-solid fa-building", rows: changes.buildings, entities: true },
      { key: "residents", title: "Жители", icon: "fa-solid fa-people-group", rows: changes.residents, entities: true },
      { key: "development", title: "Развитие", icon: "fa-solid fa-arrow-trend-up", rows: changes.development, simple: true },
      { key: "modifiers", title: "Модификаторы", icon: "fa-solid fa-sliders", rows: changes.modifiers, simple: true },
      { key: "politics", title: "Политика", icon: "fa-solid fa-scale-balanced", rows: changes.politics, simple: true },
      { key: "shipments", title: "Поставки", icon: "fa-solid fa-truck-fast", rows: changes.shipments, entities: true },
      { key: "ships", title: "Корабли", icon: "fa-solid fa-ship", rows: changes.ships, entities: true }
    ].filter((group) => group.rows.length > 0);
    const eventPlans = (isGM ? prepared?.events?.entries ?? [] : []).map((entry) => ({
      stepLabel: tendayStepLabel(prepared, entry.index),
      reputationDice: Math.max(0, finiteNumber(entry?.reputation?.reputation, 0)),
      checks: controlCheckRows(entry.control, phase === "result" || phase === "history"),
      generalAvailable: Boolean(entry?.general)
    }));
    const liveDecisions = new Map((currentHolding?.gm?.lastRoll?.events ?? []).map((event) => [String(event?.decisionId ?? ""), event]));
    const liveArrivalsById = new Map((currentHolding?.people?.arrivals ?? []).map((group) => [String(group?.id ?? ""), group]));
    const archivedArrivalsById = new Map((currentHolding?.people?.arrivalArchive ?? []).map((group) => [String(group?.id ?? ""), group]));
    const eventResults = (prepared?.events?.events ?? []).filter((event) => isGM || event.visibility !== "gm").map((event) => {
      const decisionId = String(event?.decisionId ?? "");
      const liveDecision = liveDecisions.get(decisionId) ?? null;
      const effectStatus = String(liveDecision?.effectStatus ?? event?.effectStatus ?? ((event.effects ?? []).length ? "pending" : "none"));
      const hasEffects = (event.effects ?? []).some((effect) => Math.abs(finiteNumber(effect?.amount, 0)) > 0.0001);
      const decisionStatus = {
        pending: { label: "Требует решения", css: "is-pending", icon: "fa-solid fa-hourglass-half" },
        applied: { label: "Применено", css: "is-applied", icon: "fa-solid fa-check" },
        scheduled: { label: "Отложено", css: "is-scheduled", icon: "fa-solid fa-calendar-plus" },
        none: { label: "Без автоэффектов", css: "is-none", icon: "fa-solid fa-minus" }
      }[effectStatus] ?? { label: "Статус неизвестен", css: "is-none", icon: "fa-solid fa-minus" };
      const groupId = String(event.arrivalGroupId ?? "").trim();
      const liveGroup = groupId ? liveArrivalsById.get(groupId) ?? null : null;
      const archivedGroup = groupId ? archivedArrivalsById.get(groupId) ?? null : null;
      const isExternal = event.kind === "external";
      let showArrivalSummary = false;
      let arrivalSummaryText = "";
      if (isExternal) {
        if (isGM) {
          showArrivalSummary = true;
          const chancePart = Number.isFinite(Number(event.arrivalChance)) ? `шанс ${event.arrivalChance}%` : "";
          const rollPart = event.arrivalRoll !== null && event.arrivalRoll !== undefined
            ? `d100 ${event.arrivalRoll}`
            : (event.newcomer && Number(event.arrivalChance) >= 100 ? "гарантированно" : "");
          const upgradePart = event.arrivalUpgraded === "family" ? "семья"
            : event.arrivalUpgraded === "specialist" ? "специалист" : "";
          const details = [rollPart, chancePart, upgradePart].filter(Boolean).join(" · ");
          const statusSuffix = liveGroup?.status === "draft" ? " — в черновике ГМа"
            : liveGroup?.status === "open" ? " — на голосовании"
              : archivedGroup?.status === "accepted" ? " — приняты в поселение"
                : archivedGroup?.status === "rejected" ? " — отклонены"
                  : archivedGroup?.status === "expired" ? " — срок ожидания истёк"
                    : "";
          arrivalSummaryText = event.newcomer
            ? `Прибывшие: да${details ? ` (${details})` : ""}${statusSuffix}`
            : `Прибывшие: нет${details ? ` (${details})` : ""}`;
        } else if (liveGroup?.status === "open") {
          showArrivalSummary = true;
          arrivalSummaryText = "Прибывшие: открыто голосование (см. раздел «Прибывшие»).";
        }
      }
      const baseEvent = isGM ? event : (() => {
        const {
          arrivalRoll: _r, arrivalChance: _c, arrivalUpgraded: _u, arrivalGroupId: _g, newcomer: _n,
          ...publicEvent
        } = event;
        return publicEvent;
      })();
      return {
        ...baseEvent,
        stepLabel: tendayStepLabel(prepared, event.period),
        decisionId,
        effectStatus,
        decisionStatus,
        isExternal,
        isControl: event.kind === "control",
        kindLabel: event.kind === "external" ? "Внешнее событие" : event.kind === "control" ? "Инцидент Контроля" : "Общее событие",
        visibilityLabel: event.visibility === "gm" ? "Только GM" : "Публичное",
        showArrivalSummary,
        arrivalSummaryText,
        gmText: game.user?.isGM ? event.gmText : "",
        hasGmText: Boolean(game.user?.isGM && String(event.gmText ?? "").trim()),
        hasEffects,
        canApplyDecision: phase === "result" && hasEffects && effectStatus === "pending" && Boolean(liveDecision),
        canScheduleDecision: phase === "result" && hasEffects && effectStatus === "pending" && Boolean(liveDecision),
        effects: (event.effects ?? []).filter((effect) => Math.abs(finiteNumber(effect?.amount, 0)) > 0.0001).map((effect) => ({ text: eventEffectText(effect, owner) })),
        rollText: event.kind === "control" ? "Инцидент" : event.roll && event.totalWeight ? `${event.roll}/${event.totalWeight}` : "—"
      };
    });
    const attention = prepared && isGM ? attentionRows(prepared) : [];
    const preview = phase === "preview" && currentHolding ? prepared?.preparedHolding : null;
    const activeUser = game?.user ?? { isGM };
    const foodStock = preview && typeof owner?._foodConsumptionDependencies === "function"
      ? foodStockPreview(currentHolding, activeUser, report.food?.needed, owner._foodConsumptionDependencies(), {
        availableBeforeConsumption: report.food?.availableBeforeConsumption,
        eaten: report.food?.eaten
      }) : null;
    if (preview) attention.push(...shipPortPreview(currentHolding, preview, data, activeUser));
    const workAttention = isGM ? tendayWorkAttention(report, Number(prepared?.clock?.beforePeriod) || 0) : [];
    const status = resultStatus(phase, attention, workAttention.length > 0);
    const sections = economySections(report, owner, treasury);
    const food = report?.food ?? {};
    const hungerLevel = Math.max(0, Math.min(10, Math.floor(finiteNumber(food.hungerLevelAfter ?? food.hungerLevel, 0))));
    const hungerFactor = Math.max(0.5, Math.min(1, finiteNumber(food.hungerFactor, 1 - hungerLevel * 0.05)));
    const rationUnitsPerResident = normalizeFoodRationUnits(
      prepared?.rationUnitsPerResident ?? food.selectedUnits ?? this.rationUnitsPerResident ?? currentHolding?.gm?.food?.rationUnitsPerResident,
      10
    );
    const construction = report?.construction ?? {};
    const eventCount = eventResults.length;
    const transportPending = this.constructor.transportSessions.get(this.holdingId);
    const transportBusy = this._transportBusy || this.constructor.transportInFlight.has(transportPending?.operationId);
    const hasPrepared = Boolean(prepared && !prepared.transportReview);
    const outcomesLocked = phase === "preview" || phase === "stale" || phase === "applying";
    const arrivalsBoard = buildArrivalsBoardContext(currentHolding, {
      user: game.user,
      revision: Number(data?.meta?.revision ?? 0),
      showArchive: this.showArrivalArchive,
      busy: this._arrivalsBusy,
      error: this._arrivalsError,
      canRetry: Boolean(this._pendingArrivalRetry),
      inTenday: true,
      outcomesLocked
    });
    const activeTabIndex = Math.max(0, TABS.findIndex((tab) => tab.id === this.activeTab));
    const prevTab = activeTabIndex > 0 ? TABS[activeTabIndex - 1] : null;
    const nextTab = activeTabIndex < TABS.length - 1 ? TABS[activeTabIndex + 1] : null;
    return {
      ...context,
      phase,
      isGM,
      isLoading: phase === "loading",
      isPreview: phase === "preview",
      canChoosePeriod: phase === "preview" && this._canChoosePeriod(),
      twoTendays: this.qd === 80,
      isApplying: phase === "applying",
      isResult: phase === "result",
      isError: phase === "error",
      isHistory: phase === "history",
      isStale: phase === "stale",
      error: this.error,
      holdingName: prepared?.holdingName ?? currentHolding?.name ?? "Владение",
      holdingMissing: !currentHolding,
      hasPrepared,
      isTransportReview: isGM && Boolean(prepared?.transportReview || transportPending),
      transportMessage: isGM ? prepared?.message || "Предыдущее решение ещё не подтверждено. Проверьте его результат повторно." : "",
      transportError: this.error,
      transportBusy,
      canRefreshTransport: !transportPending && !transportBusy,
      hasTransportRetry: Boolean(transportPending),
      transportReview: (prepared?.transportReview ?? []).map(row => ({ ...row,
        dateText: row.legacy ? "Ранее ожидавшее решения происшествие" : `Через ${Math.max(0, row.localQd - Number(currentHolding?.gm?.calendaria?.lastQd ?? 0)) / 4} дн. от последней проведённой даты`,
        canResolve: phase === "transport" && row.canResolve && !stale && !transportBusy && !transportPending && Boolean(game.user?.isGM),
        delayDays: this._transportFields[row.runId]?.delayDays ?? 1,
        lossPercent: this._transportFields[row.runId]?.lossPercent ?? 100,
        blockers: row.blockers.filter(entry => entry.holdingId !== this.holdingId) })),
      rationUnitsPerResident,
      rationOptions: [
        { value: 5, label: "Скудный · 5 ед.", selected: rationUnitsPerResident === 5 },
        { value: 10, label: "Обычный · 10 ед.", selected: rationUnitsPerResident === 10 },
        { value: 15, label: "Усиленный · 15 ед.", selected: rationUnitsPerResident === 15 }
      ],
      canApply: isGM && phase === "preview" && Boolean(currentHolding) && !transportPending && !transportBusy,
      operationId: prepared?.operationId ?? this.result?.operationId ?? "",
      periodLabel: prepared?.periodLabel ?? "десятник",
      clock: prepared?.clock ?? null,
      dateText: prepared?.calendarAdvance?.dateTime
        ? String(prepared?.preparedHolding?.gm?.calendaria?.lastDateText ?? "")
        : (phase === "history" ? String(changeSet?.date?.afterText ?? changeSet?.date?.after ?? "") : ""),
      status,
      attention,
      foodStock,
      workAttention,
      hasAttention: attention.length > 0 || workAttention.length > 0,
      tabs: TABS.map((tab, index) => ({
        ...tab,
        stepNumber: index + 1,
        active: tab.id === this.activeTab,
        badgeCount: tab.id === "arrivals" ? arrivalsBoard.totalPendingCount : 0,
        hasBadge: tab.id === "arrivals" && arrivalsBoard.totalPendingCount > 0
      })),
      activeSummary: this.activeTab === "summary",
      activeEconomy: this.activeTab === "economy",
      activeEvents: this.activeTab === "events",
      activeArrivals: this.activeTab === "arrivals",
      activeChanges: this.activeTab === "changes",
      arrivalsBoard,
      isFullscreen: Boolean(this.fullscreen),
      fullscreenLabel: this.fullscreen ? "Обычное окно" : "На весь экран",
      fullscreenIcon: this.fullscreen ? "fa-solid fa-compress" : "fa-solid fa-expand",
      hasPrevStep: Boolean(prevTab),
      prevStepLabel: prevTab?.label ?? "",
      hasNextStep: Boolean(nextTab),
      nextStepLabel: nextTab?.label ?? "",
      stepPositionText: `${activeTabIndex + 1} / ${TABS.length}`,
      economySections: sections,
      hasEconomySections: sections.length > 0,
      changeGroups,
      hasChangeGroups: changeGroups.length > 0,
      eventPlans,
      eventResults,
      eventCount,
      eventEffectsPending: eventResults.filter((event) => event.effectStatus === "pending").reduce((sum, event) => sum + (event.effects?.length ?? 0), 0),
      dueEvents: (isGM ? prepared?.dueEvents ?? [] : []).map((event) => ({
        ...event,
        dueText: event?.dueLabel || `QD ${event?.dueQd ?? "—"}`,
        hasEffects: Boolean(event?.hasEffects || (event?.effects ?? []).some((effect) => Math.abs(finiteNumber(effect?.amount, 0)) > 0.0001))
      })),
      showEventResults: phase === "result" || phase === "history",
      outcomesLocked,
      metrics: {
        treasuryLabel: phase === "history" || phase === "result" ? "Итог казны" : "Казна по расчёту",
        clock: prepared?.clock ? `${prepared.clock.before} → ${prepared.clock.after} QD` : "—",
        moneyBefore: treasury?.beforeText ?? "—",
        moneyAfter: treasury?.afterText ?? "—",
        moneyDelta: treasury?.deltaText ?? (isGM ? "Нет данных" : "Доступно ГМу"),
        moneyClass: treasury?.directionClass ?? "is-neutral",
        hasTreasury: Boolean(treasury),
        foodText: isGM ? `${finiteNumber(food.eaten, 0)} / ${finiteNumber(food.needed, 0)}` : "—",
        hungerText: !isGM ? "Доступно ГМу" : hungerLevel > 0
          ? `Голод ${hungerLevel}/10 · спрос ${Math.round(hungerFactor * 100)}%`
          : finiteNumber(food.needed, 0) > finiteNumber(food.eaten, 0)
            ? `Все накормлены · до выбранного рациона −${finiteNumber(food.needed, 0) - finiteNumber(food.eaten, 0)}`
            : "Все накормлены · 100%",
        constructionText: isGM ? `${finiteNumber(construction.attempts, 0)} попыток` : "—",
        constructionMeta: isGM ? `${finiteNumber(construction.completed, 0)} завершено` : "Доступно ГМу",
        eventsText: phase === "result" || phase === "history" ? `${eventCount} событий` : `${eventPlans.length} общих проверок`,
        eventsMeta: isGM ? `${prepared?.dueEvents?.length ?? 0} подошло по плану` : ""
      },
      chatFailed: phase === "result" && this.result?.chatPosted === false,
      chatError: this.result?.chatError ?? ""
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    if (!root) return;
    if (!options?.isFirstRender) this._bindWindowFrameSync(root);
    this._getWindowFrameElement?.(root)?.classList?.toggle?.("is-fullscreen", Boolean(this.fullscreen));
    this._delegatedAbortController?.abort?.();
    const controller = new AbortController();
    this._delegatedAbortController = controller;
    bindTabNavigation(this, root, { signal: controller.signal });
    root.addEventListener("click", (event) => {
      const element = event.target?.closest?.("[data-action]");
      if (!element || !root.contains(element)) return;
      const action = String(element.dataset.action ?? "");
      if (action === "tenday-tab") return this._onTab(event, element);
      if (action === "tenday-toggle-fullscreen") return this._toggleFullscreen(event);
      if (action === "tenday-step-prev") return this._stepTab(event, -1);
      if (action === "tenday-step-next") return this._stepTab(event, 1);
      if (action.startsWith("arrival-")) {
        event.preventDefault();
        event.stopPropagation();
        return handleArrivalsBoardAction(this, action, element, { holdingId: this.holdingId });
      }
      if (action === "tenday-apply") return this._onApply(event);
      if (action === "tenday-transport-decision") return this._onTransportDecision(event, element);
      if (action === "tenday-transport-retry") return this._submitTransportDecision();
      if (action === "tenday-transport-related") return this._onTransportRelated(element);
      if (action === "tenday-transport-open") return this._openTransport();
      if (action === "tenday-refresh" || action === "tenday-next") return this._onRefresh(event);
      if (action === "tenday-event-apply") return this._onEventDecision(event, element, "apply");
      if (action === "tenday-event-schedule") return this._onEventDecision(event, element, "schedule");
      if (action === "tenday-close") return this.close();
    }, { signal: controller.signal });
    root.addEventListener("change", (event) => {
      const incidentField = event.target?.closest?.("[data-tenday-transport-delay], [data-tenday-transport-loss]");
      if (incidentField && root.contains(incidentField)) {
        const runId = incidentField.closest("[data-tenday-transport-run]")?.dataset.tendayTransportRun;
        if (runId) {
          this._transportFields[runId] ??= {};
          this._transportFields[runId][incidentField.hasAttribute("data-tenday-transport-delay") ? "delayDays" : "lossPercent"] = incidentField.value;
        }
        return;
      }
      const period = event.target?.closest?.("[data-tenday-period]");
      if (period && root.contains(period)) return this._changePeriod(Number(period.value));
      const select = event.target?.closest?.("[data-tenday-ration]");
      if (!select || !root.contains(select) || this.phase !== "preview") return;
      const next = normalizeFoodRationUnits(select.value, this.rationUnitsPerResident ?? 10);
      if (next === this.rationUnitsPerResident) return;
      this._rememberControlFocus("[data-tenday-ration]:not([disabled])");
      this.rationUnitsPerResident = next;
      this.prepared = null;
      this.prepare();
    }, { signal: controller.signal });
    if (this._pendingFocusSelector && this.phase !== "loading") {
      const selector = this._pendingFocusSelector;
      this._pendingFocusSelector = "";
      const doc = globalThis.document;
      const active = doc?.activeElement;
      const focusUnclaimed = !active || !active.isConnected || active === doc?.body
        || active === doc?.documentElement || root.contains?.(active);
      if (focusUnclaimed) {
        const target = root.querySelector?.(selector);
        if (target && target !== active && typeof target.focus === "function") {
          target.focus({ preventScroll: true });
        }
      }
    }
    focusApplicationContent(this, {
      root,
      options,
      preferredSelector: "[data-action='tenday-tab'][aria-selected='true'], [data-tenday-ration]:not([disabled]), [data-action='tenday-close']"
    });
  }

  _onTab(event, element) {
    event.preventDefault();
    const tab = String(element?.dataset?.tab ?? "summary");
    if (!TABS.some((row) => row.id === tab) || tab === this.activeTab) return;
    this._pendingFocusSelector = "";
    this.activeTab = tab;
    this.requestRender({ focus: false });
  }

  _stepTab(event, delta) {
    event?.preventDefault?.();
    const index = TABS.findIndex((row) => row.id === this.activeTab);
    const next = TABS[index + delta];
    if (!next) return;
    this.activeTab = next.id;
    this.requestRender({ focus: false });
  }

  _toggleFullscreen(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const frame = this._getWindowFrameElement?.();
    if (!this.fullscreen) {
      const live = this._captureWindowFrame?.();
      if (live) this._savedNormalPosition = { ...live };
      this.fullscreen = true;
      frame?.classList?.add?.("is-fullscreen");
      const vw = Number(globalThis.window?.innerWidth);
      const vh = Number(globalThis.window?.innerHeight);
      if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0 && typeof this.setPosition === "function") {
        const margin = Math.min(16, Math.floor(Math.min(vw, vh) / 16));
        this.setPosition({
          left: margin,
          top: margin,
          width: Math.max(1, Math.floor(vw - margin * 2)),
          height: Math.max(1, Math.floor(vh - margin * 2))
        });
      }
    } else {
      this.fullscreen = false;
      frame?.classList?.remove?.("is-fullscreen");
      const restore = this._savedNormalPosition ?? this.constructor.DEFAULT_OPTIONS?.position;
      if (restore) this._restoreWindowFrame(restore);
      this._queueWindowFrameSync?.();
    }
    this.requestRender({ focus: false });
  }

  _onTransportRelated(element) {
    return Number(element.dataset.qd) === 0 ? this._openTransport(element.dataset.holding)
      : this.constructor.open({ workflow: this.workflow, holdingId: element.dataset.holding, qd: Number(element.dataset.qd) });
  }

  async _openTransport(holdingId = this.holdingId) {
    const { openTransportApp } = await import("./lazy-apps.js");
    return openTransportApp({ holdingId });
  }

  async _onTransportDecision(event, element) {
    event.preventDefault(); event.stopPropagation();
    if (this.phase !== "transport" || this._transportBusy || this.constructor.transportSessions.has(this.holdingId) || this._isStale()) return;
    const row = this.prepared?.transportReview?.find(entry => entry.runId === element.dataset.run);
    if (!game.user?.isGM || !row?.canResolve) return;
    const card = element.closest("[data-tenday-transport-run]");
    const delayQd = Number(card?.querySelector("[data-tenday-transport-delay]")?.value ?? 1) * 4;
    const lossBps = Math.round(Number(card?.querySelector("[data-tenday-transport-loss]")?.value ?? 100) * 100);
    this._transportBusy = true;
    try {
      const { transportSourceToken } = await import("./domains/transport-context.js");
      const data = SkyholdData.view(), holding = data.holdings.find(entry => entry.id === this.holdingId);
      const op = { type: "transport-incident", operationId: makeId("transport", 20), holdingId: this.holdingId,
        expectedRevision: this.prepared.dataRevision, sourceToken: transportSourceToken(data, holding), reviewQd: this.prepared.qd,
        rationUnitsPerResident: this.prepared.rationUnitsPerResident,
        runId: row.runId, resolution: { outcome: element.dataset.outcome, delayQd, lossBps } };
      this.constructor.transportSessions.set(this.holdingId, op);
      await this._submitTransportDecision();
    } catch (error) { this.error = error.message; }
    finally { this._transportBusy = false; if (!this._tendayClosed) this.requestRender({ focus: false }); }
  }

  async _submitTransportDecision() {
    const op = this.constructor.transportSessions.get(this.holdingId);
    if (!op || this.constructor.transportInFlight.has(op.operationId)) return;
    this.constructor.transportInFlight.add(op.operationId);
    this._transportBusy = true; this.error = ""; this.requestRender({ focus: false });
    try {
      const result = await this._requestTransportDecision(op);
      if (!result?.ok) throw new Error("Решение перевозки не подтверждено.");
      this.constructor.transportSessions.delete(this.holdingId);
      this.constructor.preparedCache.delete(this._preparedCacheKey());
      const active = this._activeTransportWindow();
      if (active) { active.prepared = null; await active.prepare(); }
    } catch (error) {
      this.error = error.message;
      if (!shouldRetainPendingOperation(error)) this.constructor.transportSessions.delete(this.holdingId);
    } finally {
      this.constructor.transportInFlight.delete(op.operationId); this._transportBusy = false;
      const active = this._activeTransportWindow();
      active?.requestRender({ focus: false });
    }
  }

  _requestTransportDecision(operation) {
    return requestMarketOperation(operation);
  }

  _activeTransportWindow() {
    const app = this.constructor.instances.get(this.instanceKey) ?? this;
    return app._tendayClosed ? null : app;
  }

  async _onApply(event) {
    event.preventDefault();
    event.stopPropagation();
    if (this.phase !== "preview" || !this.prepared) return;
    if (this.constructor.transportSessions.has(this.holdingId)) return;
    if (this._isStale()) {
      this.requestRender({ focus: false });
      return;
    }
    this.phase = "applying";
    this._pendingFocusSelector = "";
    this.requestRender({ focus: false });
    try {
      const workflow = await this._getWorkflow();
      const result = await workflow?._applyPreparedTendayOperation?.(this.prepared);
      if (!result?.ok) {
        if (result?.stale) {
          this.phase = "preview";
          this.error = String(result.message || "Расчёт устарел.");
        } else {
          this.phase = "error";
          this.error = String(result?.message || "Не удалось провести десятник.");
        }
        return;
      }
      this.constructor.preparedCache.delete(this._preparedCacheKey());
      this.result = result;
      this.phase = "result";
      this.error = "";
      this.activeTab = "summary";
      ui.notifications.info(`${this.prepared.periodLabel || "Десятник"} проведён.`);
    } catch (error) {
      this._setError(error);
    } finally {
      if (!this._tendayClosed) this.requestRender({ focus: false });
    }
  }

  async _onEventDecision(event, element, action = "apply") {
    event.preventDefault();
    event.stopPropagation();
    if (this.phase !== "result") return;
    const decisionId = String(element?.dataset?.decisionId ?? "");
    if (!decisionId) return;
    element.disabled = true;
    try {
      const method = action === "schedule" ? "_scheduleTendayEventDecision" : "_applyTendayEventDecision";
      const workflow = await this._getWorkflow();
      const result = await workflow?.[method]?.({ holdingId: this.holdingId, decisionId });
      if (!result?.ok) {
        if (!result?.cancelled) ui.notifications?.warn?.(result?.message || "Не удалось обработать решение события.");
        return;
      }
      const preparedEvent = (this.prepared?.events?.events ?? []).find((row) => String(row?.decisionId ?? "") === decisionId);
      if (preparedEvent) {
        preparedEvent.effectStatus = result.status;
        if (result.operationId) preparedEvent.effectOperationId = result.operationId;
        if (result.scheduleId) preparedEvent.scheduleId = result.scheduleId;
      }
      ui.notifications?.info?.(action === "schedule" ? "Событие добавлено в план следующего десятника." : `Эффекты применены: ${result.changes?.length ?? 0}.`);
    } catch (error) {
      console.error("FBL Skyhold | Tenday event decision failed", error);
      ui.notifications?.error?.("Не удалось обработать решение события. Подробности в консоли.");
    } finally {
      if (!this._tendayClosed) this.requestRender({ focus: false });
    }
  }

  _onRefresh(event) {
    event.preventDefault();
    event.stopPropagation();
    if (this.constructor.transportSessions.has(this.holdingId)) return;
    this._pendingFocusSelector = "";
    this.prepared = null;
    this.result = null;
    this.activeTab = "summary";
    return this.prepare();
  }

  async close(options = {}) {
    this._tendayClosed = true;
    this._renderSchedulerClosed = true;
    this._operationToken = null;
    this._pendingFocusSelector = "";
    return super.close(options);
  }

  async _onClose(options) {
    this._tendayClosed = true;
    await super._onClose(options);
    this._operationToken = null;
    this._delegatedAbortController?.abort?.();
    this._delegatedAbortController = null;
    this._unbindWindowFrameSync();
    if (this._dataHookId !== undefined && this._dataHookId !== null) globalThis.Hooks?.off?.("fblSkyholdDataChanged", this._dataHookId);
    this._dataHookId = null;
    if (this._calendarHookId !== undefined && this._calendarHookId !== null) globalThis.Hooks?.off?.("fblSkyholdCalendariaChanged", this._calendarHookId);
    this._calendarHookId = null;
    if (SkyholdTendayApp.instances.get(this.instanceKey) === this) SkyholdTendayApp.instances.delete(this.instanceKey);
  }
}

SkyholdTendayApp.DEFAULT_OPTIONS = {
  classes: ["fbl-skyhold", "fbl-skyhold-tenday-app"],
  tag: "section",
  window: { title: "Десятник", icon: "fa-solid fa-calendar-days", resizable: true },
  position: { width: 940, height: 760 }
};

SkyholdTendayApp.PARTS = {
  body: { template: `modules/${MODULE_ID}/templates/tenday-app.hbs` }
};
