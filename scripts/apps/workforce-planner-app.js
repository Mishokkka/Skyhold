import { MODULE_ID } from "../data/constants.js";
import { requestWorkforceOperation, SkyholdData } from "../data/store.js";
import { canReadStorageRow, canReadWorkTarget, findReadableHoldingEntry, readableHeaderHolding } from "../data/access-guard.js";
import { allocationSourceId } from "../data/labor-primitives.js";
import { holdingPermissionContext } from "../data/holding-permissions.js";
import { isWorkforcePlanRowVisible, mergePublicWorkAllocations, workforceKey, workforceLockKey, workforceCapacity, workforceProductionGoalKey } from "../data/workforce-plan.js";
import { workAllocationTargetKey } from "../data/work-allocations.js";
import { makeId } from "../data/utils.js";
import { buildingAppearance } from "../core/building-appearance.js";
import { getSkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { createWorkforceDraft, buildWorkforceModel, workforceCandidate, setWorkforceAllocation, reviseWorkforceAssignment, workforceDraftError, proposeWorkforceAssignments, proposeWorkforceIdleReview } from "./domains/workforce-planner.js";
import { workforceBuildingRequirement, workforceTaskGroups } from "./domains/workforce-planner-view.js";
import { buildWorkforceCommand, workforceCommandProblem } from "../data/workforce-socket.js";
import { RenderSchedulerMixin, requestFocusAwareRender } from "./common/render-scheduler.js";
import { WindowFrameMixin } from "./common/window-frame.js";
import { raiseApplicationWindow, restoreApplicationFocus } from "./common/window-focus-keeper.js";
import { DisclosureState } from "./common/disclosure-state.js";
import { getSkyholdDomainOwner, requestSkyholdAppRender } from "./registry.js";
import { buildingBaseUpkeepMonthlyCopper } from "../engines/production/finance.js";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const copy = (value) => structuredClone(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const textMatch = (text, query) => String(text).toLocaleLowerCase("ru").includes(query.trim().toLocaleLowerCase("ru"));
const editUnavailableMessage = "Редактирование общего плана работ недоступно.";
const inaccessiblePendingWarning = "Статус предыдущего сохранения неизвестен. Закрытие окна не отменит запрос. Попросите ГМа проверить сохранённый план.";
const actions = ["view", "page", "candidate-page", "candidates-all", "task", "person", "person-assign", "person-transfer", "close-rail", "select-all", "clear-selection", "production-goal", "assign", "all-free", "remove", "lock", "preview-bulk", "suggest", "fill", "idle", "accept-preview", "cancel-preview", "undo", "discard", "discard-inputs", "save", "retry", "refresh", "clear-pending", "close-inaccessible", "resident-card", "tenday"];

export class SkyholdWorkforcePlanner extends WindowFrameMixin(RenderSchedulerMixin(HandlebarsApplicationMixin(ApplicationV2))) {
  static instances = new Map();
  static DEFAULT_OPTIONS = { id: "fbls-workforce", classes: ["fbl-skyhold", "fbls-secondary", "fbls-workforce-window"], tag: "div",
    window: { title: "План работ", resizable: true }, position: { width: 1060, height: 730 },
    actions: Object.fromEntries(actions.map((name) => [`workforce-${name}`, function(event, target) { return this._action(event, target); }])) };
  static PARTS = { main: { template: `modules/${MODULE_ID}/templates/workforce-planner.hbs` } };
  static open({ holdingId, personId = "", targetKey = "", sourceId = "", functionId = "", returnTo } = {}) {
    const id = String(holdingId ?? "");
    let app = this.instances.get(id);
    const isNew = !app;
    if (isNew) { app = new this({ holdingId: id }); this.instances.set(id, app); }
    const resolvedTargetKey = targetKey || (sourceId && functionId ? workAllocationTargetKey(sourceId, functionId) : "");
    if (personId) { app.view = "people"; app.personId = personId; }
    if (resolvedTargetKey) {
      Object.assign(app, { view: "tasks", targetKey: resolvedTargetKey, query: "", filter: "all",
        candidatePage: 0, candidateQuery: "", candidateFilter: "free", revealTask: true });
    }
    app.returnTo = typeof returnTo === "function" ? returnTo : null;
    app.render({ force: true, focus: true }).then(() => app.rendered && raiseApplicationWindow(app)).catch((error) => {
      if (isNew && !app.rendered && this.instances.get(id) === app) this.instances.delete(id);
      console.error("FBL Skyhold | Failed to open workforce planner", error);
      globalThis.ui?.notifications?.error?.("Не удалось открыть план работ.");
    });
    return app;
  }
  static rerenderOpen({ skipFocused = false } = {}) {
    for (const app of this.instances.values()) requestFocusAwareRender(app, { skipFocused });
  }
  constructor({ holdingId, returnTo = null } = {}, options = {}) {
    super({ ...options, id: `fbls-workforce-${holdingId}` });
    Object.assign(this, { holdingId, returnTo, view: "tasks", query: "", filter: "all", sort: "name", page: 0, candidatePage: 0,
      candidateQuery: "", candidateFilter: "free", targetKey: "", personId: "", personSource: "", personBuildingId: "", personTargetKey: "", personQd: 4, personOt: 0,
      selected: new Set(), history: [], inputValues: new Map(), bulkQd: 4 });
    this.service = getSkyholdWorkflowService();
    this.disclosures = new DisclosureState();
  }
  async render(...args) {
    const firstRender = !this.rendered;
    const result = await super.render(...args);
    // Remember the frame only after ApplicationV2 has finished positioning it.
    if (firstRender && this.element) this._bindWindowFrameSync(this.element);
    return result;
  }
  _reset(holding, revision) {
    this.base = copy(holding); this.revision = revision; this.draft = createWorkforceDraft(this.base, this.service);
    this.initial = copy(this.draft); this.history = []; this.preview = null; this.inputValues.clear();
  }
  get unapplied() { return this.inputValues.size > 0; }
  _hasRowInput(id, key) {
    return this.inputValues.has(`qd:${id}:${key}`) || this.inputValues.has(`ot:${id}:${key}`);
  }
  get dirty() { return this.draft && (this.unapplied || !same(this.initial, this.draft)); }
  _change(callback) {
    if (!this.permissions?.canEditBuildings || this._busy || this.pending) return;
    const next = copy(this.draft); callback(next);
    if (same(this.draft, next)) return;
    this.history.push(copy(this.draft)); if (this.history.length > 30) this.history.shift();
    this.draft = next; this.preview = null; this.message = "";
  }
  _rows(model) {
    let rows = this.view === "tasks" ? model.tasks.filter((row) => textMatch(`${row.name} ${row.functionName}`, this.query)
      && (this.filter === "all" || this.filter === "attention" && row.attention || this.filter === "gap" && (row.remaining > 0 || row.effectiveRemaining > 0 || row.careGap > 0)
        || this.filter === "idle" && (row.idle || !row.assignable)))
      : model.people.filter((row) => textMatch(row.name, this.query)
        && (this.filter === "all" || this.filter === "free" && row.free > 0 || this.filter === "unavailable" && row.unavailable
          || this.filter === "assigned" && (row.normalQd + row.overtimeQd > 0)));
    if (this.view === "tasks") rows = workforceTaskGroups(model, rows);
    rows = [...rows].sort((a, b) => this.sort === "free" ? (b.free ?? b.remaining ?? 0) - (a.free ?? a.remaining ?? 0) || a.name.localeCompare(b.name, "ru")
      : a.name.localeCompare(b.name, "ru") || String(a.key ?? a.id).localeCompare(String(b.key ?? b.id)));
    return rows;
  }
  _personContext(model, person, canEdit) {
    if (!person) return null;
    const allocations = person.allocations.map((row) => {
      const task = model.taskMap.get(row.key);
      const reason = task ? workforceCandidate(model, person, task, this.service).reason : "Работа недоступна";
      return { ...row, functionName: task?.functionName, name: task?.name || row.label, reason,
        pending: this.inputValues.has(`qd:${person.id}:${row.key}`) || this.inputValues.has(`ot:${person.id}:${row.key}`),
        value: this.inputValues.get(`qd:${person.id}:${row.key}`) ?? row.normalQd,
        overtimeValue: this.inputValues.get(`ot:${person.id}:${row.key}`) ?? row.overtimeQd,
        overtimeAllowed: task?.overtimeAllowed || row.overtimeQd > 0,
        canAssign: canEdit && !reason, canRemove: canEdit && !row.locked };
    });
    const source = allocations.find((row) => row.key === this.personSource && !row.locked);
    if (!source) this.personSource = "";
    const groups = this.groups.filter((group) => group.allTasks.some((task) => task.assignable));
    const group = groups.find((row) => row.id === this.personBuildingId) ?? groups[0];
    this.personBuildingId = group?.id || "";
    const choices = (group?.allTasks ?? []).filter((task) => task.assignable).map((task) => ({ ...task,
      reason: task.key === this.personSource ? "Исходная работа" : workforceCandidate(model, person, task, this.service, { fromKey: this.personSource }).reason }));
    const destination = choices.find((row) => row.key === this.personTargetKey)
      ?? choices.find((row) => !row.reason) ?? choices[0];
    this.personTargetKey = destination?.key || "";
    const available = source ? source.normalQd : person.free;
    const availableOt = source ? source.overtimeQd : Math.max(0, person.capacity.overtimeQd - person.overtimeQd);
    if (!destination?.overtimeAllowed) this.personOt = 0;
    return { ...person, allocations, sourceKey: this.personSource, transfer: Boolean(source),
      sources: allocations.filter((row) => !row.locked && row.known).map((row) => ({ ...row, selected: row.key === this.personSource })),
      buildings: groups.map((row) => ({ id: row.id, name: row.name, selected: row.id === group?.id })),
      destinations: choices.map((row) => ({ key: row.key, name: row.functionName, reason: row.reason, selected: row.key === destination?.key })),
      assignmentReason: person.unavailable || destination?.reason || (!destination ? "Нет доступных работ" : ""),
      canAssign: canEdit && !person.unavailable && destination && !destination.reason,
      available, availableOt, amount: this.personQd, overtimeAmount: this.personOt,
      overtimeAllowed: destination?.overtimeAllowed, minimum: destination?.requirement };
  }
  async _prepareContext(options) {
    const active = globalThis.document?.activeElement;
    this.focusState = this.element?.contains(active) ? { element: active, tag: active.tagName,
      attrs: ["name", "data-action", "data-person-id", "data-key", "data-view", "data-delta"].filter((key) => active.hasAttribute(key)).map((key) => [key, active.getAttribute(key)]),
      start: active.selectionStart, end: active.selectionEnd } : null;
    const context = await super._prepareContext(options);
    const data = SkyholdData.view(), { holding } = findReadableHoldingEntry(data, this.holdingId);
    const awaitingSave = Boolean(this.pending || this._busy);
    if (!holding) {
      this.preview = null;
      this._model = null;
      return { ...context, hasHolding: false, outcomeWarning: awaitingSave ? inaccessiblePendingWarning : "" };
    }
    this.permissions = holdingPermissionContext(holding);
    const canEditNow = this.permissions.canEditBuildings;
    const revision = Number(data.meta?.revision ?? 0);
    if (!this.draft || !this.dirty && !this.pending && this.revision !== revision) this._reset(holding, revision);
    if (!canEditNow || this.preview?.revision !== revision) this.preview = null;
    this.seenRevision = revision;
    this.stale = revision !== this.revision;
    // Current visibility always wins, including while an older draft is kept for comparison.
    const display = copy(this.base);
    for (const key of ["people", "buildings"]) for (const row of display[key]?.list ?? []) {
      const current = holding[key]?.list?.find((entry) => String(entry.id) === String(row.id));
      row.visibility = current?.visibility ?? (current ? "public" : "gm");
      for (const op of row.production?.operations ?? []) {
        const live = current?.production?.operations?.find((entry) => entry.id === op.id);
        op.visibility = live?.visibility ?? (live ? "public" : "gm");
      }
    }
    const plan = copy(this.draft.plan);
    for (const [kind, keyFor] of [["locks", workforceLockKey], ["productionGoals", workforceProductionGoalKey]]) {
      const live = new Map((holding.workforcePlan?.[kind] ?? []).map((row) => [keyFor(row), row]));
      const original = new Set((display.workforcePlan?.[kind] ?? []).map(keyFor));
      for (const row of plan[kind] ?? []) {
        const key = keyFor(row), current = live.get(key);
        if (current || original.has(key)) row.visibility = current?.visibility ?? (current ? "public" : "gm");
      }
    }
    display.workforcePlan = plan;
    let publicCraftMoralePercent = null;
    if (!this.permissions.isGM) {
      const publicSummary = getSkyholdDomainOwner()?._moraleSummary?.(readableHeaderHolding(holding));
      publicCraftMoralePercent = publicSummary?.sources?.population ? (Number(publicSummary.state?.yieldPercent) || 0) : 0;
    }
    this.planningOptions = {
      ...this.permissions,
      presenceHolding: holding,
      ...(this.permissions.isGM ? {} : { publicCraftMoralePercent })
    };
    const model = buildWorkforceModel(display, { ...this.draft, plan }, this.service, this.planningOptions);
    const templates = data.catalog?.buildings ?? [];
    const categories = this.service._buildingCategoryOptions();
    for (const task of model.tasks) {
      const building = task.building;
      const templateId = String(building?.templateId ?? "").trim().toLowerCase();
      const buildingName = String(building?.name ?? "").trim().toLowerCase();
      const template = templates.find((row) => templateId && String(row.id ?? "").toLowerCase() === templateId)
        ?? templates.find((row) => buildingName && String(row.name ?? "").trim().toLowerCase() === buildingName);
      const categoryIcon = building ? categories.find((row) => row.id === this.service._buildingCategory(building))?.icon : "fa-solid fa-screwdriver-wrench";
      Object.assign(task, buildingAppearance(building, template, categoryIcon));
    }
    this.groups = workforceTaskGroups(model);
    for (const group of this.groups) for (const task of group.allTasks) {
      task.active = task.key === this.targetKey;
      task.requirement = workforceBuildingRequirement(task.building, group.allTasks, task.functionId);
    }
    this._model = model;
    const visibleIds = new Set(model.people.map((row) => row.id));
    for (const id of this.selected) if (!visibleIds.has(id)) this.selected.delete(id);
    const matching = this._rows(model), pages = Math.max(1, Math.ceil(matching.length / 25));
    if (this.revealTask && this.view === "tasks") {
      const index = matching.findIndex((group) => group.tasks.some((row) => row.key === this.targetKey));
      this.page = Math.floor(Math.max(0, index) / 25);
    }
    this.page = Math.min(this.page, pages - 1); this.matchingIds = this.view === "people" ? matching.map((row) => row.id) : [];
    const rows = matching.slice(this.page * 25, this.page * 25 + 25).map((row) => ({ ...row, selected: this.selected.has(row.id),
      active: this.view === "tasks" ? row.allTasks.some((task) => task.key === this.targetKey) : row.id === this.personId,
      assignmentsText: this.view === "tasks" ? row.assignmentsText : (row.allocations ?? []).filter((entry) => entry.normalQd || entry.overtimeQd).map((entry) => `${entry.label.split(" · ").slice(0, 2).join(" · ")}: ${entry.normalQd}+${entry.overtimeQd}`).join("; ") }));
    const task = model.tasks.find((row) => row.key === this.targetKey);
    const person = model.people.find((row) => row.id === this.personId);
    let candidates = task ? model.people.map((row) => workforceCandidate(model, row, task, this.service)).filter((row) => textMatch(row.name, this.candidateQuery)
      && (this.candidateFilter === "all" || this.candidateFilter === "free" && row.free > 0 && !row.reason || this.candidateFilter === "selected" && this.selected.has(row.id))) : [];
    // Use the visible sort choice; partial assignments must not silently reorder
    // an alphabetical list or move its edited row to another page.
    candidates.sort((a, b) => (this.sort === "free" ? b.free - a.free : 0)
      || a.name.localeCompare(b.name, "ru", { numeric: true }) || a.id.localeCompare(b.id));
    const candidateCount = candidates.length, candidatePages = Math.max(1, Math.ceil(candidateCount / 8));
    this.candidatePage = Math.min(this.candidatePage, candidatePages - 1);
    candidates = candidates.slice(this.candidatePage * 8, this.candidatePage * 8 + 8).map((row) => ({ ...row, selected: this.selected.has(row.id),
      value: this.inputValues.get(`qd:${row.id}:${task.key}`) ?? row.existingNormal,
      pending: this.inputValues.has(`qd:${row.id}:${task.key}`) || this.inputValues.has(`ot:${row.id}:${task.key}`),
      overtimeValue: this.inputValues.get(`ot:${row.id}:${task.key}`) ?? row.existingOvertime,
      canAssign: !row.reason && canEditNow && !awaitingSave }));
    const canEdit = canEditNow && !awaitingSave;
    const personEditor = this._personContext(model, person, canEdit);
    const error = this.dirty ? workforceDraftError(this.base, this.draft, this.permissions) : "";
    const adultCapacity = workforceCapacity({ ageGroup: "Вз" }, holding);
    const readonlyReason = this.permissions.mayEditBuildings ? this.permissions.authorityStatus.detail : editUnavailableMessage;
    const upkeepHolding = this.permissions.isGM ? display : {
      ...display,
      storage: {
        ...(display.storage ?? {}),
        resources: (display.storage?.resources ?? []).filter((row) => canReadStorageRow(display, row, game.user)),
        items: (display.storage?.items ?? []).filter((row) => canReadStorageRow(display, row, game.user))
      }
    };
    const buildingUpkeep = (display.buildings?.list ?? []).reduce((sum, building) => {
      if (!(building?.lifecycle === "active" || building?.built === true)) return sum;
      const state = holding.finance?.buildingStates?.[String(building?.id ?? "")];
      if (state?.mothballed) return sum;
      if (!this.permissions.isGM && building?.visibility === "gm") return sum;
      const monthly = buildingBaseUpkeepMonthlyCopper(upkeepHolding, building);
      const remainderThirds = Math.min(2, Math.max(0, Math.floor(Number(state?.upkeepAccrual?.base?.remainderThirds) || 0)));
      return sum + Math.floor((remainderThirds + monthly) / 3);
    }, 0);
    const estimatedTotalCost = (Number(model?.wage) || 0) + buildingUpkeep;
    return { ...context, hasHolding: true, holdingName: holding.name, isGM: this.permissions.isGM, canEdit,
      adultCapacity,
      buildingUpkeep,
      estimatedTotalCost,
      readonlyReason: canEditNow ? "" : readonlyReason,
      outcomeWarning: !canEditNow && awaitingSave ? inaccessiblePendingWarning : "",
      tasksView: this.view === "tasks", peopleView: this.view === "people", rows, model, query: this.query,
      filters: (this.view === "tasks" ? [["all", "Все работы"], ["attention", "Требует внимания"], ["gap", "Не закрыт план"], ["idle", "Ожидание / недоступно"]]
        : [["all", "Все жители"], ["free", "Есть свободные QD"], ["assigned", "Назначены"], ["unavailable", "Недоступны"]]).map(([value, label]) => ({ value, label, selected: value === this.filter })),
      sortOptions: [["name", "По имени / зданию"], ["free", "По свободным QD / остатку"]].map(([value, label]) => ({ value, label, selected: value === this.sort })),
      total: matching.length, pageLabel: `${this.page + 1} / ${pages}`, prev: this.page > 0, next: this.page + 1 < pages,
      selectedCount: this.selected.size, bulkQd: Math.min(this.bulkQd, adultCapacity.normalQd), task, person: personEditor, rail: Boolean(this.view === "tasks" ? task : person),
      dailyPlan: task?.dailyNeed ? task.daily.map((qd, index) => ({ day: index + 1, qd })) : [],
      candidates, candidateCount, candidateQuery: this.candidateQuery, candidatePageLabel: `${this.candidatePage + 1} / ${candidatePages}`,
      candidateEmptyMessage: task?.capacityMessage || (this.candidateQuery ? "По этому имени никто не найден." : this.candidateFilter === "free"
        ? model.free ? "Нет свободных подходящих работников. Покажите всех, чтобы увидеть причины." : "Все обычные QD заняты. Откройте жителя и перенесите время с другой работы."
        : "Нет жителей по выбранному фильтру."),
      candidatePrev: this.candidatePage > 0, candidateNext: this.candidatePage + 1 < candidatePages,
      candidateFilters: [["free", "Свободные и подходящие"], ["all", "Все жители"], ["selected", "Выбранные"]].map(([value, label]) => ({ value, label, selected: value === this.candidateFilter })),
      productionGoalValue: task ? this.inputValues.get(`production-goal:${task.key}`) ?? task.preparedUnits ?? 0 : 0,
      preview: this.preview, canAcceptPreview: canEdit && this.preview && (this.preview.discard || (!this.unapplied && (this.preview.base || !same(this.preview.draft, this.draft)))),
      dirty: this.dirty, pending: Boolean(this.pending), busy: this._busy, stale: this.stale,
      unapplied: this.unapplied, canSave: canEdit && this.dirty && !this.unapplied && !error && !this.stale && !this.preview,
      canPropose: canEdit && !this.stale,
      canDiscard: canEdit && (this.dirty || this.stale),
      canUndo: canEdit && !this.unapplied && this.history.length > 0, error, message: this.message,
      ...this._draftChangesContext(model, visibleIds, holding) };
  }
  _draftChangesContext(model, visibleIds, liveHolding = model.holding) {
    const changes = this.draft.edited.filter((id) => visibleIds.has(id)).map((id) => ({
      name: model.people.find((row) => row.id === id)?.name || "Житель",
      before: this._allocationText(this.initial.allocations[id], model),
      after: this._allocationText(this.draft.allocations[id], model)
    }));
    const visibilityScope = {
      buildings: model.holding?.buildings?.list ?? this.base?.buildings?.list,
      people: model.holding?.people?.list ?? this.base?.people?.list,
      isGM: this.permissions.isGM
    };
    const effectiveVisibility = (kind, keyFor, row) => {
      const key = keyFor(row);
      const liveRows = liveHolding?.workforcePlan?.[kind] ?? [];
      const current = liveRows.find((entry) => keyFor(entry) === key);
      const original = (this.base?.workforcePlan?.[kind] ?? []).some((entry) => keyFor(entry) === key);
      if (current || original) return current?.visibility ?? (current ? "public" : "gm");
      return row?.visibility ?? "public";
    };
    const visibleLocks = (rows) => new Map((rows ?? [])
      .filter((row) => isWorkforcePlanRowVisible({ ...row, visibility: effectiveVisibility("locks", workforceLockKey, row) }, visibilityScope))
      .map((row) => [workforceLockKey(row), row]));
    const beforeLocks = visibleLocks(this.initial.plan?.locks);
    const afterLocks = visibleLocks(this.draft.plan?.locks);
    const lockChanges = [];
    for (const key of new Set([...beforeLocks.keys(), ...afterLocks.keys()])) {
      if (beforeLocks.has(key) === afterLocks.has(key)) continue;
      const row = afterLocks.get(key) ?? beforeLocks.get(key);
      const person = model.people.find((entry) => entry.id === String(row.personId));
      const task = model.taskMap.get(workforceKey(row));
      lockChanges.push({
        label: `${person?.name || "Житель"} · ${task ? `${task.name} · ${task.functionName}` : "Назначение"}`,
        action: afterLocks.has(key) ? "закреплено" : "откреплено"
      });
    }
    const visibleGoals = (rows) => new Map((rows ?? [])
      .filter((row) => isWorkforcePlanRowVisible({ ...row, visibility: effectiveVisibility("productionGoals", workforceProductionGoalKey, row) }, visibilityScope))
      .map((row) => [workforceProductionGoalKey(row), Number(row.preparedUnits || 0)]));
    const beforeGoals = visibleGoals(this.initial.plan?.productionGoals);
    const afterGoals = visibleGoals(this.draft.plan?.productionGoals);
    const goalChanges = [];
    for (const key of new Set([...beforeGoals.keys(), ...afterGoals.keys()])) {
      const prev = beforeGoals.get(key) ?? 0;
      const next = afterGoals.get(key) ?? 0;
      if (prev === next) continue;
      const task = model.taskMap.get(key);
      goalChanges.push({
        label: task ? `${task.name} · ${task.functionName}` : "Цель выпуска",
        before: prev,
        after: next
      });
    }
    const parts = [];
    if (changes.length) parts.push(`${changes.length} жителей`);
    if (lockChanges.length) parts.push(`закрепления: ${lockChanges.length}`);
    if (goalChanges.length) parts.push(`цели: ${goalChanges.length}`);
    return { changes, lockChanges, goalChanges, changesSummary: parts.join(" · ") || "0 жителей" };
  }
  _allocationText(rows, model, holding = model.holding) {
    const isHiddenRow = (row) => !this.permissions.isGM && !canReadWorkTarget(holding, row, { isGM: false });
    return (rows ?? []).filter((row) => !isHiddenRow(row) && (row.normalQd || row.overtimeQd)).map((row) => {
      const task = model.taskMap.get(workforceKey(row));
      return `${task ? `${task.name} · ${task.functionName}` : "Недоступное назначение"}: ${row.normalQd} + ${row.overtimeQd} QD`;
    }).join("; ") || "Нет назначений";
  }
  async _onRender(context, options) {
    await super._onRender(context, options); this.listeners?.abort(); this.listeners = new AbortController();
    if (options?.isFirstRender) {
      // An intrinsic frame can be just 200px wide. Size it before the frame
      // mixin receives Foundry's first position with left/top (not a user drag).
      const { width, height } = options.position ?? this.position;
      this.setPosition({ width, height });
    } else this._bindWindowFrameSync(this.element);
    this.disclosures.bind(this.element);
    if (this.revealTask && context.tasksView) {
      this.revealTask = false;
      const group = this.element.querySelector(".fbls-workforce-building.is-active");
      if (group?.tagName === "DETAILS") group.open = true;
      (group?.querySelector(".fbls-workforce-line.is-active") ?? group)?.scrollIntoView?.({ block: "nearest" });
    }
    const updateField = (event) => {
      const field = event.target.closest("[data-workforce-field]"), kind = field?.dataset.workforceField;
      if (!kind) return;
      if (kind === "selected") {
        if (field.checked) this.selected.add(field.dataset.personId); else this.selected.delete(field.dataset.personId);
      } else if (["qd", "ot", "production-goal"].includes(kind)) {
        if (this.preview?.discard) {
          this.preview = null;
          const panel = this.element.querySelector(".fbls-workforce-preview");
          if (panel) panel.hidden = true;
        }
        if (kind === "production-goal") {
          const goal = this._model.tasks.find((row) => row.key === this.targetKey);
          const inputKey = `${kind}:${this.targetKey}`;
          if (Number(field.value) === (goal?.preparedUnits ?? 0)) this.inputValues.delete(inputKey);
          else this.inputValues.set(inputKey, Number(field.value));
        }
        else {
          const id = field.dataset.personId, key = field.dataset.key || this.targetKey;
          const row = this.draft.allocations[id]?.find((entry) => workforceKey(entry) === key);
          const initial = kind === "qd" ? row?.normalQd : row?.overtimeQd;
          const inputKey = `${kind}:${id}:${key}`;
          if (Number(field.value) === (initial ?? 0)) this.inputValues.delete(inputKey);
          else this.inputValues.set(inputKey, Number(field.value));
          field.closest("tr, .fbls-workforce-candidate")?.classList?.toggle("is-pending", this.inputValues.has(`qd:${id}:${key}`) || this.inputValues.has(`ot:${id}:${key}`));
        }
        if (event.type === "change") this.requestRender({ focus: false });
        return;
      } else if (["bulkQd", "personQd", "personOt"].includes(kind)) { this[kind] = Number(field.value); return; }
      else if (["personSource", "personBuildingId", "personTargetKey"].includes(kind)) {
        this[kind] = field.value;
        if (kind !== "personTargetKey") this.personTargetKey = "";
        if (kind === "personSource") { this.personQd = 4; this.personOt = 0; }
      }
      else { this[kind] = field.value; if (kind.startsWith("candidate")) this.candidatePage = 0; else this.page = 0; }
      if (event.type === "input") {
        if (["query", "candidateQuery"].includes(kind)) { clearTimeout(this.searchTimer); this.searchTimer = setTimeout(() => this.requestRender({ focus: false }), 180); }
        return;
      }
      clearTimeout(this.searchTimer); this.requestRender({ focus: false });
    };
    this.element.addEventListener("focusin", () => { this.focusState = null; }, { signal: this.listeners.signal });
    this.element.addEventListener("change", updateField, { signal: this.listeners.signal });
    this.element.addEventListener("input", (event) => {
      if (["search", "number"].includes(event.target.type)) updateField(event);
    }, { signal: this.listeners.signal });
    const returned = restoreApplicationFocus(this, options);
    const focus = this.focusState, active = globalThis.document?.activeElement;
    this.focusState = null;
    if (!returned && focus?.attrs.length && (!active || active === globalThis.document?.body || active === focus.element)) {
      const replacement = [...this.element.querySelectorAll(focus.tag)].find((element) => focus.attrs.every(([key, value]) => element.getAttribute(key) === value));
      replacement?.focus({ preventScroll: true });
      if (Number.isInteger(focus.start) && ["text", "search"].includes(replacement?.type)) replacement.setSelectionRange(focus.start, focus.end);
    }
  }
  async _action(event, target) {
    event.preventDefault();
    if (target.dataset.action === "workforce-close-inaccessible") return this.close({});
    if (this._busy || !this._model) return;
    const action = target.dataset.action.replace("workforce-", ""), id = target.dataset.personId, key = target.dataset.key;
    const model = this._model, task = model.tasks.find((row) => row.key === (key || this.targetKey));
    try {
      if (action === "view") { this.view = target.dataset.view; this.filter = "all"; this.query = ""; this.page = 0; }
      else if (action === "page") this.page = Math.max(0, this.page + Number(target.dataset.delta));
      else if (action === "candidate-page") this.candidatePage = Math.max(0, this.candidatePage + Number(target.dataset.delta));
      else if (action === "candidates-all") { this.candidateFilter = "all"; this.candidateQuery = ""; this.candidatePage = 0; }
      else if (action === "task") { this.targetKey = key; this.view = "tasks"; this.candidatePage = 0; }
      else if (action === "person") {
        if (this.view !== "people") { this.filter = "all"; this.query = ""; this.page = 0; }
        if (this.personId !== id) { this.personSource = ""; this.personBuildingId = ""; this.personTargetKey = ""; this.personQd = 4; this.personOt = 0; }
        this.personId = id; this.view = "people";
      }
      else if (action === "person-transfer") { this.personSource = key; this.personTargetKey = ""; this.personQd = 4; this.personOt = 0; }
      else if (action === "close-rail") { this.targetKey = ""; this.personId = ""; }
      else if (action === "select-all") this.matchingIds.forEach((value) => this.selected.add(value));
      else if (action === "clear-selection") this.selected.clear();
      else if (action === "resident-card") {
        const { loadResidentEditorClass } = await import("./lazy-apps.js");
        const Editor = await loadResidentEditorClass(); Editor.open({ holdingId: this.holdingId, personId: id });
      } else if (action === "tenday") {
        if (this.dirty || this.pending) throw new Error("Сначала примените введённые значения и сохраните план. Расчёт десятника использует общий сохранённый план.");
        if (!this.permissions.isGM) throw new Error("Десятник проводит ГМ.");
        const { openTendayApp } = await import("./lazy-apps.js"); await openTendayApp({ holdingId: this.holdingId });
      } else if (action === "cancel-preview") this.preview = null;
      else if (action === "retry") await this._save(true);
      else if (action === "clear-pending") {
        this.pending = null;
        this.message = "Ожидание подтверждения сброшено. Проверьте актуальный план перед новым сохранением.";
      }
      else {
        if (!this.permissions.canEditBuildings || this.pending) return;
        const data = SkyholdData.view();
        const { holding } = findReadableHoldingEntry(data, this.holdingId);
        const revision = Number(data.meta?.revision ?? 0);
        if (!holding || !holdingPermissionContext(holding).canEditBuildings) {
          this.preview = null;
          throw new Error("Редактирование плана сейчас недоступно.");
        }
        const replacesRow = (action === "remove" && this._hasRowInput(id, key))
          || (action === "all-free" && this._hasRowInput(id, task?.key))
          || (action === "person-assign" && [this.personSource, this.personTargetKey].some((rowKey) => this._hasRowInput(this.personId, rowKey)));
        if (replacesRow || (this.unapplied && (action === "undo" || (action === "accept-preview" && this.preview && !this.preview.discard)))) {
          throw new Error("Сначала примените или сбросьте неприменённые значения.");
        }
        if (action === "production-goal" && task?.hasProductionGoal) this._change((draft) => {
          const visibilityScope = {
            buildings: this._model?.holding?.buildings?.list ?? this.base.buildings?.list,
            people: this._model?.holding?.people?.list ?? this.base.people?.list,
            isGM: this.permissions.isGM
          };
          const existingGoal = (draft.plan.productionGoals ?? []).find((row) => workforceKey(row) === task.key);
          if (existingGoal && !isWorkforcePlanRowVisible(existingGoal, visibilityScope)) {
            throw new Error("Цель или закрепление недоступны.");
          }
          const value = this.inputValues.get(`production-goal:${task.key}`) ?? task.preparedUnits;
          if (!Number.isSafeInteger(value) || value < 0 || value > 1000000) throw new Error("Объём подготовки: целое число от 0 до 1000000 ЕД.; 0 — без ограничения.");
          draft.plan.version = 2;
          draft.plan.productionGoals = (draft.plan.productionGoals ?? []).filter((row) => workforceKey(row) !== task.key);
          if (value) draft.plan.productionGoals.push({
            sourceId: task.sourceId,
            functionId: task.functionId,
            preparedUnits: value,
            ...(existingGoal?.visibility ? { visibility: existingGoal.visibility } : {})
          });
        });
        else if (["assign", "all-free"].includes(action) && task) this._change((draft) => {
          const person = model.people.find((row) => row.id === id), candidate = workforceCandidate(model, person, task, this.service);
          if (candidate.reason) throw new Error(candidate.reason);
          const qd = action === "all-free" ? candidate.existingNormal + candidate.free : this.inputValues.get(`qd:${id}:${task.key}`) ?? candidate.existingNormal;
          const overtime = action === "all-free" ? candidate.existingOvertime : this.inputValues.get(`ot:${id}:${task.key}`) ?? candidate.existingOvertime;
          Object.assign(draft, reviseWorkforceAssignment(this.base, draft, this.service,
            { ...this.planningOptions, personId: id, targetKey: task.key, normalQd: qd, overtimeQd: overtime }));
        });
        else if (action === "person-assign") this._change((draft) => {
          const field = (kind) => this.element.querySelector(`[data-workforce-field="${kind}"]`);
          const source = field("personSource"), destination = field("personTargetKey");
          if (source?.value !== this.personSource || destination?.value !== this.personTargetKey) throw new Error("Работы изменились. Проверьте источник и назначение.");
          this.personQd = Number(field("personQd").value);
          this.personOt = Number(field("personOt")?.value ?? 0);
          if (this.personQd + this.personOt <= 0) throw new Error("Укажите объём назначения больше нуля.");
          Object.assign(draft, reviseWorkforceAssignment(this.base, draft, this.service, { ...this.planningOptions,
            personId: this.personId, targetKey: this.personTargetKey, fromKey: this.personSource,
            normalQd: this.personQd, overtimeQd: this.personOt, add: true }));
        });
        else if (action === "remove") this._change((draft) => {
          const row = draft.allocations[id]?.find((entry) => workforceKey(entry) === key);
          if (row) setWorkforceAllocation(draft, id, { ...row, key }, 0, 0, { isGM: this.permissions.isGM });
        });
        else if (action === "lock") this._change((draft) => {
          const row = draft.allocations[id]?.find((entry) => workforceKey(entry) === key); if (!row) return;
          const lock = { personId: id, sourceId: row.sourceId, functionId: row.functionId }, lockId = workforceLockKey(lock);
          const visibilityScope = {
            buildings: this._model?.holding?.buildings?.list ?? this.base.buildings?.list,
            people: this._model?.holding?.people?.list ?? this.base.people?.list,
            isGM: this.permissions.isGM
          };
          const existingLock = (draft.plan.locks ?? []).find((entry) => workforceLockKey(entry) === lockId);
          if (existingLock && !isWorkforcePlanRowVisible(existingLock, visibilityScope)) {
            throw new Error("Цель или закрепление недоступны.");
          }
          if (!existingLock && !isWorkforcePlanRowVisible(lock, visibilityScope)) {
            throw new Error("Цель или закрепление недоступны.");
          }
          if (existingLock) draft.plan.locks = draft.plan.locks.filter((entry) => workforceLockKey(entry) !== lockId);
          else draft.plan.locks.push(lock);
        });
        else if (["suggest", "preview-bulk", "fill", "idle"].includes(action)) {
          if (this.stale || (this.seenRevision ?? this.revision) !== revision) {
            throw new Error("Общий план изменился. Сначала сверьте черновик с новыми данными.");
          }
          if (action === "preview-bulk" && (!task?.assignable || !this.selected.size)) throw new Error("Выберите работу и жителей для распределения.");
          const proposalDraft = copy(this.draft);
          const proposal = action === "idle" ? proposeWorkforceIdleReview(this.base, proposalDraft, this.service, this.planningOptions)
            : proposeWorkforceAssignments(this.base, proposalDraft, this.service, { ...this.planningOptions,
              ...(action === "fill" ? { taskKeys: [task.key], useBuildingMinimum: true } : {}),
              ...(action === "preview-bulk" ? { taskKeys: [task.key], personIds: [...this.selected], qd: this.bulkQd } : {}) });
          const peopleCount = new Set(proposal.changes.map((row) => row.personId)).size;
          const addedQd = proposal.model.normalQd - model.normalQd;
          this.preview = { ...proposal, revision, title: action === "idle" ? "Пересмотр простаивающих назначений" : proposal.changes.length
            ? `Подобрано: ${peopleCount} жителей · ${addedQd} QD` : "Подбор завершён: новых назначений нет",
            description: action === "idle" ? "Предложение освобождает только подтверждённый простой." : action === "preview-bulk" ? "Добавление указанного объёма выбранным жителям в пределах свободных QD."
              : `${action === "fill" ? "Выбранная работа: текущий этап или порог активации здания." : "Сначала ежедневный уход, затем задачи подготовки."} Подбор использует свободные обычные QD; при равной эффективности приоритет у жителей с меньшей ставкой.`,
            wageBefore: model.wage, wageAfter: proposal.model.wage };
        } else if (action === "accept-preview" && this.preview) {
          const preview = this.preview;
          if (preview.revision !== revision) {
            this.preview = null;
            throw new Error("Общий план изменился. Проверьте черновик и повторите действие.");
          }
          if (preview.inputsOnly) {
            this.inputValues.clear(); this.preview = null; this.message = "";
          } else if (preview.discard) {
            this._reset(holding, revision);
            this.message = "";
            if (preview.closeAfterDiscard) { await this.close({}); return; }
          } else if (preview.base) {
            this.base = preview.base;
            this.revision = preview.revision;
            this.initial = createWorkforceDraft(this.base, this.service);
            this.history = [];
            this.draft = copy(preview.draft);
            this.preview = null;
            this.message = "";
          } else {
            this._change((draft) => Object.assign(draft, copy(preview.draft)));
            this.preview = null;
          }
        } else if (action === "undo") { if (this.history.length) this.draft = this.history.pop(); this.preview = null; }
        else if (action === "discard-inputs" && this.unapplied) this.preview = { title: "Сбросить весь неприменённый ввод?", discard: true, inputsOnly: true, revision };
        else if (action === "discard" && (this.dirty || this.stale)) this.preview = { title: "Вернуться к общему плану?", discard: true, revision };
        else if (action === "refresh") this._previewRefresh(holding, revision);
        else if (action === "save") await this._save(false);
      }
      if (["assign", "all-free"].includes(action)) {
        this.inputValues.delete(`qd:${id}:${task.key}`); this.inputValues.delete(`ot:${id}:${task.key}`);
      }
      if (action === "production-goal" && task) this.inputValues.delete(`${action}:${task.key}`);
      if (action === "person-assign" && this.personSource) {
        this.message = `Перенесено в черновике: ${this.personQd + this.personOt} QD. Сохраните общий план.`;
        const source = this.draft.allocations[this.personId]?.find((row) => workforceKey(row) === this.personSource);
        if (source) { this.personQd = Math.min(this.personQd, source.normalQd); this.personOt = Math.min(this.personOt, source.overtimeQd); }
      }
    } catch (error) {
      if (this._closingWithoutAccess) return;
      this.message = error.message || "Не удалось изменить план."; globalThis.ui?.notifications?.warn?.(this.message);
    }
    if (!this._closingWithoutAccess) this.requestRender({ focus: false });
  }
  _previewRefresh(holding, revision) {
    const fresh = createWorkforceDraft(holding, this.service), draft = copy(fresh), changes = [];
    const isHiddenRow = (row) => !this.permissions.isGM && !canReadWorkTarget(holding, row, { isGM: false });
    const isPublicActive = (row) => !isHiddenRow(row) && (Number(row?.normalQd || 0) > 0 || Number(row?.overtimeQd || 0) > 0);
    const publicMap = (rows) => new Map((rows ?? []).filter(isPublicActive).map((row) => [workforceKey(row), row]));
    const rowSig = (row) => row
      ? JSON.stringify([allocationSourceId(row), String(row.functionId ?? ""), Number(row.normalQd || 0), Number(row.overtimeQd || 0)])
      : "";
    for (const id of this.draft.edited) {
      const person = this._model.people.find((row) => row.id === id);
      if (!person || !fresh.allocations[id]) throw new Error("Часть изменённых жителей недоступна. Сохраните сведения из черновика и сбросьте его.");
      const initialPublic = publicMap(this.initial.allocations[id]);
      const draftPublic = publicMap(this.draft.allocations[id]);
      const freshRows = fresh.allocations[id] ?? [];
      const freshPublic = publicMap(freshRows);
      const mergedPublic = new Map(freshPublic);
      let conflicts = 0;
      for (const key of new Set([...initialPublic.keys(), ...draftPublic.keys()])) {
        const initRow = initialPublic.get(key);
        const draftRow = draftPublic.get(key);
        if (rowSig(initRow) === rowSig(draftRow)) continue;
        const freshRow = freshPublic.get(key);
        if (rowSig(freshRow) !== rowSig(initRow) && rowSig(freshRow) !== rowSig(draftRow)) conflicts += 1;
        if (draftRow) mergedPublic.set(key, freshRow ? { ...copy(freshRow), normalQd: draftRow.normalQd, overtimeQd: draftRow.overtimeQd } : copy(draftRow));
        else mergedPublic.delete(key);
      }
      const nextRows = copy(mergePublicWorkAllocations(freshRows, [...mergedPublic.values()], isHiddenRow));
      draft.allocations[id] = nextRows;
      const mergedPublicRows = [...mergedPublic.values()];
      const freshPublicRows = [...freshPublic.values()];
      const changed = mergedPublicRows.length !== freshPublicRows.length
        || mergedPublicRows.some((row) => rowSig(row) !== rowSig(freshPublic.get(workforceKey(row))));
      if (changed || conflicts) {
        draft.edited.push(id);
        changes.push({
          name: person.name,
          task: conflicts ? `Конфликт по ${conflicts} назн. — ваш черновик вместо актуальных` : "Актуальные назначения → ваш черновик",
          before: this._allocationText(freshRows, this._model, holding),
          after: this._allocationText(nextRows, this._model, holding)
        });
      }
    }
    const visibilityScope = {
      buildings: this._model?.holding?.buildings?.list ?? holding.buildings?.list,
      people: this._model?.holding?.people?.list ?? holding.people?.list,
      isGM: this.permissions.isGM
    };
    for (const [kind, keyFor] of [["locks", workforceLockKey], ["productionGoals", workforceProductionGoalKey]]) {
      const old = new Map((this.initial.plan[kind] ?? []).map((row) => [keyFor(row), row]));
      const next = new Map((this.draft.plan[kind] ?? []).map((row) => [keyFor(row), row]));
      for (const key of new Set([...old.keys(), ...next.keys()])) {
        const oldRow = old.get(key);
        const nextRow = next.get(key);
        if (same(oldRow, nextRow)) continue;
        const freshRow = (fresh.plan[kind] ?? []).find((row) => keyFor(row) === key);
        if ([oldRow, nextRow, freshRow].some((row) => row && !isWorkforcePlanRowVisible(row, visibilityScope))) continue;
        draft.plan.version = 2;
        draft.plan[kind] = (draft.plan[kind] ?? []).filter((row) => keyFor(row) !== key);
        if (nextRow) draft.plan[kind].push(copy(nextRow));
        changes.push({ name: kind === "productionGoals" ? "Объём подготовки" : "Закрепление", task: key,
          before: JSON.stringify(freshRow ?? "нет"), after: JSON.stringify(nextRow ?? "нет") });
      }
    }
    const error = workforceDraftError(holding, draft, this.permissions); if (error) throw new Error(error);
    this.preview = { title: "Сверка с актуальным общим планом", base: copy(holding), revision, draft, changes,
      skipped: ["Затронутые назначения будут заменены вашим вариантом. Прочие изменения других окон сохраняются. После принятия проверьте план и нажмите «Сохранить»."] };
  }
  _assertEditable() {
    const { holding } = findReadableHoldingEntry(SkyholdData.view(), this.holdingId);
    if (!holding) throw new Error("Поселение недоступно.");
    const permissions = holdingPermissionContext(holding);
    if (!permissions.canEditBuildings) throw new Error(editUnavailableMessage);
    return permissions;
  }
  async _save(retry) {
    if (retry && !this.pending) return;
    const permissions = this._assertEditable();
    if (!retry) {
      if (!this.dirty || this.stale || this.preview) throw new Error("Сначала завершите проверку черновика.");
      if (this.unapplied) throw new Error("Есть неприменённые значения. Внесите изменённые строки в черновик и примените цели выпуска.");
      const error = workforceDraftError(this.base, this.draft, permissions); if (error) throw new Error(error);
      const command = buildWorkforceCommand({ holdingId: this.holdingId, operationId: makeId("workforce", 20),
        expectedRevision: this.revision, draft: this.draft, initial: this.initial, holding: this.base, isGM: permissions.isGM });
      const problem = workforceCommandProblem(command);
      if (problem) throw new Error(problem);
      this.pending = command;
    }
    this._busy = true;
    try {
      const result = await requestWorkforceOperation(this.pending);
      if (!result?.ok) { this.pending = null; throw new Error(result?.reason || "План не сохранён."); }
      this.pending = null; this.draft = null; this.message = permissions.isGM ? "Общий план сохранён." : "План сохранён. Десятник проводит ГМ.";
      requestSkyholdAppRender(); this.constructor.rerenderOpen();
    } catch (error) {
      if (["conflict", "invalid", "forbidden", "execution-failed"].includes(error.code)) this.pending = null;
      throw error;
    } finally { this._busy = false; }
  }
  async close(options) {
    if (this.pending || this._busy || (this.dirty && !this._closingApproved)) {
      const data = SkyholdData.view();
      const { holding } = findReadableHoldingEntry(data, this.holdingId);
      const canEditNow = Boolean(holding && holdingPermissionContext(holding).canEditBuildings);
      if (!canEditNow) {
        this._closingWithoutAccess = true;
        if (this.pending || this._busy) globalThis.ui?.notifications?.warn?.(inaccessiblePendingWarning);
        this.pending = null; this.draft = null; this.initial = null; this.base = null;
        this.history = []; this.preview = null; this.inputValues.clear();
      } else if (this.pending || this._busy) {
        globalThis.ui?.notifications?.warn?.("Дождитесь подтверждения сохранения или повторите запрос в этом окне."); return this;
      } else {
        this.preview = { title: "Закрыть окно без сохранения?", discard: true, closeAfterDiscard: true, revision: Number(data.meta?.revision ?? 0) };
        this.requestRender({ focus: false }); return this;
      }
    }
    this.listeners?.abort(); clearTimeout(this.searchTimer); this.disclosures.close(); this._unbindWindowFrameSync();
    if (this.constructor.instances.get(this.holdingId) === this) this.constructor.instances.delete(this.holdingId);
    const closed = await super.close(options);
    const returnTo = this.returnTo;
    this.returnTo = null;
    if (typeof returnTo === "function") await returnTo();
    return closed;
  }
}
