import { isPublicSpecialNote, specialMoraleModifier } from "../../core/special-effects.js";
import { normalLaborQdPerTenday, residentLaborCapacity } from "../../data/labor-budget.js";
import { canReadResident, hiddenBuildingIds, residentHasHiddenWork } from "../../data/access-guard.js";
import { selectionSummary } from "../common/selection-summary.js";
import { residentTraitTooltip } from "../common/resident-trait-chips.js";
// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { traitBadges, traitMorale, traitOptions } from "../../generators/trait-definitions.js";
import { CULTURE_NAMES } from "../../generators/name-pools.js";
import { ageGroupFromAge, ageThresholdsFor, attributeSummary, normalizeBelief, raceKeyFromResident, socialBackgroundOptions, workerTypeFromAttributes, workerTypeStyleFromAttributes } from "../../generators/resident-rules.js";
import { buildingOperationalState } from "../../core/building-state.js";
import { resourceLabel } from "../../core/resources.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { canEnrollDefenseResident, defenseArmamentInUse, DEFENSE_ARMAMENT_IDS, DEFENSE_ARMAMENT_IN_USE } from "./defense-operation-domain.js";
import {
  buildingConfirmedHarmActive,
  buildingConfirmedLeisureCapacity,
  buildingConfirmedServiceCapacity,
  buildingConfirmedSocialStatus,
  buildingHousingComfort,
  scaleIntegerBuildingEffect
} from "../../engines/economy/building-service.js";
import { settlementControlSummary } from "../../engines/settlement/control.js";
import { politicsRuntimeEffects } from "../../engines/politics/runtime-effects.js";
import { isResidentAway, residentShipAssignment, shipForResident, isResidentRestingOnShip, isResidentInPopulation } from "../../data/resident-presence.js";
import {
  COMMANDER_MIN_WITS,
  commanderEffectiveness,
  commandPercentFromEffectiveness,
  DEFENSE_SQUAD_MIN_EFFICIENCY,
  evaluateDefenseSquad,
  hasMilitaryServiceBackground,
  hasSergeantTraining,
  isAvailableDefenseResident,
  MANAGER_SQUAD_TYPE_PROFILES,
  militarySupplyResourceForArmament,
  residentSoldierEfficiency,
  residentSuitableForSquadType
} from "../../data/military-resident-rules.js";
import {
  buildingAcceptsWorkers,
  buildingLaborCapacityQd,
  buildingWorkReservations
} from "../../data/labor-model.js";
import {
  buildWorkAllocationTargets,
  validateWorkAllocationPlan,
  workAllocationTargetKey
} from "../../data/work-allocations.js";

/** Use one visibility rule for special-record rows and their tab badge. */
function canViewSpecialRecord(row) {
  return Boolean(globalThis.game?.user?.isGM) || row?.visibility !== "gm";
}

export const ResidentDomain = {
_prepareRows(holding, canEdit, activeTab = "overview", options = {}) {
  if (!holding) return { people: [], residentWorkOptionCatalog: [], buildings: [], special: [], cemetery: [], storage: [] };

  const rows = { people: [], residentWorkOptionCatalog: [], buildings: [], special: [], cemetery: [], storage: [] };
  const tab = String(activeTab ?? "overview");
  const canEditBuildings = Boolean(options?.canEditBuildings ?? canEdit);

  // The manager can contain hundreds of residents/resources and many production
  // lines. Preparing every tab on every render was the main source of UI lag.
  // Only prepare the rows that the active template branch can actually render.
  if (tab === "people") {
    const workOptionsContext = this._residentWorkOptionsContext(holding);
    const hasRestingCrew = (holding.people?.list ?? []).some((person) => isResidentRestingOnShip(person, holding));
    const mode = options.activePeopleTab === "ship-crew" && hasRestingCrew ? "ship-crew" : "residents";
    rows.people = this._preparePersonRows(holding, canEdit, mode, true, { workOptionsContext, canEditInlineWork: canEditBuildings });
    rows.residentWorkOptionCatalog = canEditBuildings ? this._residentWorkOptionCatalog(workOptionsContext) : [];
  }

  if (tab === "buildings") rows.buildings = this._prepareBuildingRows(holding, canEditBuildings, options);

  if (tab === "special" || tab === "defense") {
    const decorate = (sourceRows) => (sourceRows ?? []).map((row, index) => ({ ...row, _index: index }));
    rows.special = decorate(holding.special?.list).filter(canViewSpecialRecord)
      .map(({ _index, ...row }) => ({ ...row, _index, isGmOnly: row.visibility === "gm",
        canDeleteSpecialRecord: Boolean(globalThis.game?.user?.isGM) || isPublicSpecialNote(row) }));
    rows.cemetery = this._preparePersonRows(holding, canEdit, "cemetery", false);
  }

  return rows;
},

_preparePersonRows(holding, canEdit = false, mode = "living", applyFilters = true, options = {}) {
  const canEditInlineWork = options.canEditInlineWork ?? canEdit;
  const housingIndex = this._residentHousingIndex(holding);
  const workOptionsContext = options?.workOptionsContext ?? this._residentWorkOptionsContext(holding);
  const workDetails = this._peopleWorkDetails?.(holding, workOptionsContext);
  const medicalIds = new Set();
  try {
    const assignments = this._medicalAssignments?.(holding, null, { publicOnly: !globalThis.game?.user?.isGM });
    for (const entry of assignments?.values?.() ?? []) {
      for (const patient of entry?.patients ?? []) medicalIds.add(String(patient?.id ?? ""));
    }
  } catch (_error) {}
  const sourceRows = (holding?.people?.list ?? [])
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => canReadResident(row))
    .filter(({ row }) => mode === "cemetery" ? Boolean(row?.dead) : !row?.dead)
    .filter(({ row }) => mode === "ship-crew" ? isResidentRestingOnShip(row, holding)
      : mode === "residents" ? !isResidentRestingOnShip(row, holding) : true);
  const people = [];
  const shipsById = new Map((holding?.special?.ships?.list ?? [])
    .map((ship) => [String(ship?.id ?? ""), ship])
    .filter(([id]) => id));
  let workAllocationTargets = null;
  let workAllocationTargetMap = null;

  for (const { row, index } of sourceRows) {
    const morale = this._calculatePersonMorale(row, holding, { housingIndex, showWorkSources: Boolean(globalThis.game?.user?.isGM) });
    const isChild = this._isChildResident(row);
    const canWork = this._canResidentWork(row, holding);
    const shipAssignment = residentShipAssignment(row);
    const awayOnShip = isResidentAway(row) && shipAssignment?.shoreDuty !== true;
    const assignedShip = shipForResident(row, holding) ?? (awayOnShip ? shipsById.get(String(shipAssignment?.shipId ?? "")) : null);
    const restingOnShip = isResidentRestingOnShip(row, holding);
    const shipPresenceLabel = awayOnShip
      ? `На корабле «${String(assignedShip?.name || shipAssignment?.shipId || "неизвестный корабль")}»`
      : restingOnShip ? `Отдых на корабле «${assignedShip?.name || "корабль"}»` : "";
    const workHidden = residentHasHiddenWork(holding, row, workOptionsContext.hiddenBuildingIds);
    const workDetail = workDetails?.get(String(row.id)) ?? null;
    const rawWorkLabel = workHidden ? "Назначение скрыто" : (workDetail?.label ?? (String(row.role ?? "") === "План QD" ? "" : row.role) ?? "");
    const settlementWorkLabel = rawWorkLabel && !["Свободен", "Без работы"].includes(String(rawWorkLabel)) ? rawWorkLabel : (isChild ? "Ребенок" : (rawWorkLabel || "Без работы"));
    const workLabel = shipPresenceLabel || settlementWorkLabel;
    const workTooltip = workHidden
      ? "Назначение скрыто"
      : (shipPresenceLabel || workDetail?.tooltip || settlementWorkLabel);
    const homeHidden = Boolean(workOptionsContext.hiddenBuildingIds?.size
      && workOptionsContext.hiddenBuildingIds.has(String(this._findHomeBuilding(holding, row.home, housingIndex)?.id)));
    const homeLabel = homeHidden ? "Жильё скрыто" : this._homeLabel(row, holding, housingIndex);
    const workerTypeLabel = this._workerType(row);
    const injuredDays = Math.max(0, this._safeNumber(row.injuredDays, 0));
    const isInjured = this._isResidentInjured(row);
    const inMedicalCare = injuredDays > 0 && medicalIds.has(String(row.id ?? ""));
    const filterRow = { workerTypeLabel, workLabel, homeLabel, moraleValue: morale.total, restingOnShip };
    if (applyFilters && !this._personMatchesResidentFilters(filterRow)) continue;

    const traits = this._parseTraits(row.traitsText ?? row.traits);
    const badges = this._traitBadges(row.traitsText ?? row.traits);
    const noteTooltip = this._personNote(row);
    const displayBadges = badges.map((badge) => {
      const name = String(badge?.name ?? "").trim();
      return {
        ...badge,
        tooltip: residentTraitTooltip(badge),
        shortLabel: name.slice(0, 1).toUpperCase() || "?"
      };
    });
    const raceLine = this._raceLine(row);
    const editorPersonId = Object.hasOwn(options ?? {}, "editorPersonId")
      ? String(options.editorPersonId ?? "")
      : String(this.editingPersonId ?? "");
    const editing = canEdit && String(row.id ?? "") === editorPersonId;
    const displayBase = { ...row };
    if (workHidden) {
      delete displayBase.workAllocations;
      delete displayBase.workAssignment;
      delete displayBase.role;
    }
    if (homeHidden) delete displayBase.home;
    const prepared = {
      ...displayBase,
      _index: index,
      ageGroup: this._ageGroup(row),
      ageLine: this._ageLine(row),
      raceLine,
      workLabel,
      workTooltip,
      mixedWork: !workHidden && !shipPresenceLabel && Boolean(workDetail?.mixed),
      workHidden,
      homeHidden,
      awayOnShip,
      restingOnShip,
      transportBusy: Boolean(assignedShip?.transportOrderId),
      onBoardOnly: restingOnShip || awayOnShip,
      assignedShipId: assignedShip?.id ?? "",
      assignedShipName: assignedShip?.name ?? "",
      shipPresenceLabel,
      dead: Boolean(row.dead),
      injured: isInjured,
      injuredDays,
      injuredBadgeClass: inMedicalCare ? "in-care" : "untreated",
      injuredText: injuredDays > 0 ? String(injuredDays) : "",
      injuredTitle: inMedicalCare ? `Лежит в лазарете: ${injuredDays} дн.` : `Ранен: ${injuredDays} дн.`,
      deadClass: row.dead ? "dead" : (isInjured ? "injured" : "living"),
      deathLine: row.dead ? (row.deathDate ? `Погиб: ${row.deathDate}` : "Погиб") : "",
      homeLabel,
      traitsBrief: traits.length ? traits.join(", ") : "—",
      traitBadges: displayBadges,
      traitSelection: selectionSummary(displayBadges.map(badge => badge.name), "Черт нет"),
      hasTraitBadges: badges.length > 0,
      noteTooltip,
      workerTypeLabel,
      workerTypeStyle: this._workerTypeStyle(row),
      attributeSummary: this._attributeSummary(row),
      moraleValue: morale.total,
      moraleTooltip: morale.breakdown.join("\n"),
      searchText: [row.name, raceLine, row.culture, workerTypeLabel, workLabel, shipPresenceLabel, homeLabel, traits.join(" "), row.belief, row.background]
        .map((value) => String(value ?? "").toLowerCase())
        .join(" "),
      editing
    };
    if (!editing) delete prepared.workAllocations;

    if (canEditInlineWork && !workHidden) {
      const inlineWork = this._residentInlineWorkOption(row, workLabel, workOptionsContext);
      Object.assign(prepared, {
        workInlineValue: inlineWork.value,
        workInlineLabel: inlineWork.label,
        workFreeLabel: inlineWork.freeLabel,
        workCanAssign: inlineWork.canWork
      });
    }

    if (editing) {
      workAllocationTargets ??= buildWorkAllocationTargets(holding)
        .filter((target) => !workOptionsContext.hiddenBuildingIds?.has(String(target.sourceId)));
      workAllocationTargetMap ??= new Map(workAllocationTargets.map((target) => [target.key, target]));
      const laborCapacity = residentLaborCapacity(row, normalLaborQdPerTenday(holding));
      const normalWorkCap = canWork ? laborCapacity.normalQd : 0;
      const overtimeWorkCap = canWork ? laborCapacity.overtimeQd : 0;
      const workAllocationValidation = validateWorkAllocationPlan(displayBase.workAllocations, {
        holding,
        targets: workAllocationTargetMap,
        maximumNormalQd: normalWorkCap,
        maximumOvertimeQd: overtimeWorkCap
      });
      const workAllocations = workHidden ? [] : workAllocationValidation.rows.map((allocation, allocationIndex) => {
        const selectedKey = workAllocationTargetKey(allocation.sourceId, allocation.functionId);
        const targetOptions = workAllocationTargets.map((target) => ({
          value: target.key,
          label: target.label,
          selected: target.key === selectedKey,
          overtimeAllowed: canWork && !isChild && target.overtimeAllowed
        }));
        if (selectedKey && !workAllocationTargetMap.has(selectedKey)) {
          targetOptions.unshift({ value: selectedKey, label: `Недоступная функция (${selectedKey})`, selected: true, overtimeAllowed: false });
        }
        targetOptions.unshift({ value: "", label: "— Выберите функцию —", selected: !selectedKey, overtimeAllowed: false });
        return {
          ...allocation,
          _index: allocationIndex,
          selectedKey,
          targetOptions,
          overtimeAllowed: canWork && !isChild && Boolean(workAllocationTargetMap.get(selectedKey)?.overtimeAllowed)
        };
      });
      Object.assign(prepared, {
        homeOptions: homeHidden ? [] : this._homeOptions(holding, row.home, housingIndex, workOptionsContext.hiddenBuildingIds),
        workOptions: workHidden ? [] : this._workOptions(holding, row, workOptionsContext),
        workAllocationExplicit: Array.isArray(row?.workAllocations) && row.workAllocations.length > 0,
        workAllocations,
        workAllocationNormalQd: workAllocationValidation.totals.normalQd,
        workAllocationOvertimeQd: workAllocationValidation.totals.overtimeQd,
        workAllocationNormalCap: normalWorkCap,
        workAllocationOvertimeCap: overtimeWorkCap,
        workAllocationValid: workAllocationValidation.ok,
        workAllocationIssueText: workAllocationValidation.issues.map((issue) => issue.message).join(" · "),
        isCustomWork: this._isCustomWork(row, holding, workOptionsContext),
        cultureOptions: this._cultureOptions(row.culture),
        beliefOptions: this._beliefOptions(row.belief),
        backgroundOptions: socialBackgroundOptions(row.background),
        traitOptions: traitOptions(traits)
      });
    }
    people.push(prepared);
  }
  return people;
},

_prepareSpecialTabs(holding) {
  const people = holding?.people?.list ?? [];
  const dead = people.filter((person) => person?.dead).length;
  const records = (holding?.special?.list ?? []).filter(canViewSpecialRecord).length;
  const active = ["records", "cemetery"].includes(this.activeSpecialTab) ? this.activeSpecialTab : "records";
  return [
    { id: "records", label: "Записи", icon: "fa-solid fa-sparkles", count: records, tabCount: records, active: active === "records" },
    { id: "cemetery", label: "Кладбище", icon: "fa-solid fa-skull", count: dead, tabCount: dead, active: active === "cemetery" }
  ];
},

_squadTypeDefs() {
  return MANAGER_SQUAD_TYPE_PROFILES;
},

_isMilitaryBackgroundResident(person = {}) {
  return hasMilitaryServiceBackground(person);
},

_isCommanderCandidate(person = {}) {
  const servesInDefense = this._hasSoldierProfession(person) || person.workAssignment === "defenseCommander";
  if (!servesInDefense || this._isChildResident(person) || this._isResidentInjured(person) || person.dead) return false;
  const attrs = person?.attributes ?? {};
  return this._safeNumber(attrs.wits, 0) >= COMMANDER_MIN_WITS;
},

_defenseRenderContext(holding) {
  const livingPeople = (holding?.people?.list ?? []).filter((person) => !person?.dead && canReadResident(person));
  const activePeople = livingPeople.filter((person) => isAvailableDefenseResident(person, holding));
  return {
    livingPeople,
    activePeople,
    activePeopleById: new Map(activePeople.map((person) => [String(person.id), person])),
    peopleById: new Map(livingPeople.map((person) => [String(person?.id ?? ""), person])),
    hiddenBuildings: hiddenBuildingIds(holding),
    filteredCache: new Map(),
    efficiencyCache: new Map()
  };
},

_cachedSoldierEfficiency(person, squadType = "line", renderContext = null) {
  const id = String(person?.id ?? "");
  const key = `${id}|${String(squadType ?? "line")}`;
  if (id && renderContext?.efficiencyCache?.has(key)) return renderContext.efficiencyCache.get(key);
  const value = this._soldierEfficiency(person, squadType);
  if (id && renderContext?.efficiencyCache) renderContext.efficiencyCache.set(key, value);
  return value;
},

_defensePersonOptions(holding, selected = "", { soldiersOnly = false, sergeantsOnly = false, commandersOnly = false, excludedIds = [], squadType = "line", renderContext = null } = {}) {
  const current = String(selected ?? "");
  const excluded = new Set((excludedIds ?? []).map((id) => String(id ?? "")).filter(Boolean));
  renderContext = renderContext ?? this._defenseRenderContext(holding);
  const cacheKey = `${soldiersOnly ? 1 : 0}|${sergeantsOnly ? 1 : 0}|${commandersOnly ? 1 : 0}|${String(squadType ?? "line")}`;
  if (!renderContext.filteredCache.has(cacheKey)) {
    renderContext.filteredCache.set(cacheKey, renderContext.activePeople.filter((person) => {
      if (!canEnrollDefenseResident(holding, person, renderContext.hiddenBuildings)) return false;
      const hasProfession = this._hasSoldierProfession?.(person) === true;
      if (commandersOnly) return this._isCommanderCandidate(person);
      if (sergeantsOnly) return hasProfession && this._isSergeantCandidate(person) && this._isSuitableForSquadType(person, squadType);
      if (soldiersOnly) return hasProfession && this._isSuitableForSquadType(person, squadType);
      return this._isSuitableForSquadType(person, squadType);
    }));
  }
  const filtered = renderContext.filteredCache.get(cacheKey);
  const options = [{ value: "", label: "—", selected: !current }];
  for (const person of filtered) {
    const id = String(person.id);
    if (excluded.has(id) && current !== id) continue;
    const eff = this._cachedSoldierEfficiency(person, squadType, renderContext);
    const commanderEff = commandersOnly ? commanderEffectiveness(person) : 0;
    const commanderPercent = Math.round(commandPercentFromEffectiveness(commanderEff) * 100);
    const label = commandersOnly
      ? `${person.name || "Без имени"} · ком. ${commanderEff}/5 · +${commanderPercent}%`
      : `${person.name || "Без имени"} · эфф. ${this._formatNumber ? this._formatNumber(eff) : eff}${this._isSergeantCandidate(person) ? " · сержант" : ""}`;
    options.push({ value: id, label, selected: current === id, disabled: false });
  }
  if (current && !options.some((item) => item.value === current)) {
    const person = renderContext.peopleById.get(current);
    options.push({ value: current, label: `${person?.name || "Житель"} (недоступен)`, selected: true, disabled: true });
  }
  return options;
},

_defenseAssignmentIds(holding) {
  const ids = [];
  const defense = holding?.gm?.defense ?? {};
  if (defense.commanderId) ids.push(String(defense.commanderId));
  for (const squad of Array.isArray(defense.squads) ? defense.squads : []) {
    if (squad?.sergeantId) ids.push(String(squad.sergeantId));
    for (const id of (Array.isArray(squad?.memberIds) ? squad.memberIds : []).slice(0, 4)) if (id) ids.push(String(id));
  }
  return ids;
},

_defenseContext(holding) {
  const defense = holding?.gm?.defense ?? {};
  const renderContext = this._defenseRenderContext(holding);
  const peopleById = renderContext.peopleById;
  const typeDefs = this._squadTypeDefs();
  const soldierCount = renderContext.activePeople.filter((person) => this._isSoldierResident(person)).length;
  const commanderId = String(defense.commanderId ?? "");
  const commander = peopleById.get(commanderId);
  const allAssignedIds = this._defenseAssignmentIds(holding);
  const squadsSource = Array.isArray(defense.squads) ? defense.squads : [];
  const squads = squadsSource.map((squad, index) => {
    const memberIds = (Array.isArray(squad.memberIds) ? squad.memberIds : []).slice(0, 4);
    const firstSlotId = String(squad.sergeantId ?? "");
    const squadType = String(squad.type ?? "line") === "militia" ? "line" : String(squad.type ?? "line");
    const { combatants, effective, sergeantBonus, ready } = evaluateDefenseSquad(squad, renderContext.activePeopleById);
    const firstSlotPerson = peopleById.get(firstSlotId);
    const hasSergeant = sergeantBonus > 0;
    const armamentResourceId = DEFENSE_ARMAMENT_IDS.includes(String(squad.armamentResourceId ?? ""))
      ? String(squad.armamentResourceId)
      : "";
    const equipped = Boolean(armamentResourceId);
    const armamentLocked = defenseArmamentInUse(holding, squad);
    const supplyId = militarySupplyResourceForArmament(armamentResourceId);
    const counted = equipped && ready;
    const type = typeDefs[squadType] ?? typeDefs.line;
    return {
      ...squad,
      _index: index,
      squadHash: stableDataHash(squad),
      label: squad.name || `${index + 1}-й ${type.label.toLowerCase()}`,
      typeLabel: type.label,
      typeTag: type.tag,
      typeIcon: type.icon ?? "fa-solid fa-shield-halved",
      typeKey: type.counterTag ?? "infantry",
      typeHint: type.hint,
      typeOptions: Object.entries(typeDefs).map(([value, data]) => ({ value, label: data.label, selected: squadType === value })),
      firstSlotOptions: this._defensePersonOptions(holding, firstSlotId, { soldiersOnly: true, excludedIds: allAssignedIds, squadType, renderContext }),
      firstSlotName: firstSlotPerson?.name ?? "—",
      firstSlotRoleLabel: firstSlotPerson && hasSergeantTraining(firstSlotPerson) ? "Сержант" : "Солдат",
      memberSlots: Array.from({ length: 4 }, (_, slot) => {
        const id = String(memberIds[slot] ?? "");
        const person = peopleById.get(id);
        const excludedForSlot = allAssignedIds.filter((assignedId) => String(assignedId) !== id);
        return { slot, slotNo: slot + 2, id, personName: person?.name ?? "", options: this._defensePersonOptions(holding, id, { soldiersOnly: true, excludedIds: excludedForSlot, squadType, renderContext }) };
      }),
      memberCount: combatants.length,
      effectiveText: this._formatNumber ? this._formatNumber(effective) : String(Math.round(effective * 10) / 10),
      effective,
      hasSergeant,
      equipped,
      armamentLocked,
      armamentHelp: armamentLocked ? DEFENSE_ARMAMENT_IN_USE
        : "Выдача списывает один комплект. От комплекта зависит вид припасов, а сила отряда определяется составом.",
      armamentResourceId,
      armamentLabel: armamentResourceId ? resourceLabel(armamentResourceId) : "Вооружение не выдано",
      armamentOptions: DEFENSE_ARMAMENT_IDS.map((resourceId) => ({
        value: resourceId,
        label: resourceLabel(resourceId),
        supplyLabel: resourceLabel(militarySupplyResourceForArmament(resourceId)),
        disabled: armamentLocked && militarySupplyResourceForArmament(resourceId) !== supplyId,
        selected: resourceId === (armamentResourceId || "armament-simple")
      })),
      counted,
      statusText: counted ? (hasSergeant ? "учитывается, сержант" : "учитывается")
        : (!equipped ? "нет вооружения" : `эффективность < ${DEFENSE_SQUAD_MIN_EFFICIENCY}`),
      statusClass: counted ? "ok" : "warning"
    };
  });
  const countedSquads = squads.filter((s) => s.counted);
  const countedEffective = countedSquads.reduce((sum, s) => sum + s.effective, 0);
  return {
    commanderId,
    commanderName: commander ? `${commander.name || "Без имени"}${renderContext.activePeopleById.has(commanderId) ? "" : " (вне строя)"}` : "—",
    commanderOptions: this._defensePersonOptions(holding, commanderId, { commandersOnly: true, excludedIds: allAssignedIds.filter((id) => String(id) !== commanderId), renderContext }),
    squads,
    hasSquads: squads.length > 0,
    soldierCount,
    countedEffectiveText: this._formatNumber ? this._formatNumber(countedEffective) : String(Math.round(countedEffective * 10) / 10),
    effectiveUnits: countedSquads.length,
    squadTypeSummary: Object.values(typeDefs).map((item) => `${item.label}: ${item.tag}`).join(" · "),
    equipmentCostText: "Одна единица Вооружения закрепляется за одним отрядом из пяти человек до замены, разоружения или расформирования.",
    defenseHelpText: `Командир — взрослый военнослужащий с Разумом 4+ без ранения. Его эффективность от 0 до 5 даёт по +5% за единицу (до +25%). В отряде до пяти мест. К бою готовы отряды с комплектом и эффективностью от ${DEFENSE_SQUAD_MIN_EFFICIENCY} у бойцов в строю. Военное прошлое даёт прибавку к личной эффективности; сержант в первом слоте с военным прошлым и характеристикой 5+ даёт отряду +10%. ${Object.values(typeDefs).map((item) => `${item.label}: ${item.tag}`).join(" · ")}. Комплект определяет тип припасов: простое вооружение требует простых, сложное и элитное — сложных. Подходящие припасы дают готовому отряду +20% эффективности и сохраняют теги «Стрелки» и «Осадные». Один отряд расходует одну единицу за весь бой.`
  };
},

_preparePeopleTabs(holding) {
  const people = holding?.people?.list ?? [];
  const resting = people.filter((person) => isResidentRestingOnShip(person, holding)).length;
  const living = people.filter((person) => !person?.dead && !isResidentRestingOnShip(person, holding)).length;
  const activeCrew = resting > 0 && this.activePeopleTab === "ship-crew";
  const tabs = [{ id: "living", label: "Жители", icon: "fa-solid fa-users", count: living, active: !activeCrew }];
  if (resting) tabs.push({ id: "ship-crew", label: "Экипажи", icon: "fa-solid fa-ship", count: resting, active: activeCrew });
  return tabs;
},

_personMatchesResidentFilters(person) {
  const filters = this.residentFilters ?? {};
  const type = String(filters.type ?? "all");
  const work = String(filters.work ?? "all");
  const home = String(filters.home ?? "all");
  const morale = String(filters.morale ?? "all");

  if (type !== "all" && person.workerTypeLabel !== type) return false;
  if (person.restingOnShip) return true;
  if (work === "free" && !["Без работы", "Свободен", "Ребенок"].includes(person.workLabel)) return false;
  if (work === "assigned" && ["Без работы", "Свободен", "Ребенок"].includes(person.workLabel)) return false;
  if (home === "homeless" && !this._isNoHome(person.homeLabel)) return false;
  if (home === "housed" && this._isNoHome(person.homeLabel)) return false;
  if (morale === "negative" && this._safeNumber(person.moraleValue, 0) >= 0) return false;
  if (morale === "neutral" && this._safeNumber(person.moraleValue, 0) !== 0) return false;
  if (morale === "positive" && this._safeNumber(person.moraleValue, 0) <= 0) return false;
  return true;
},

_cultureOptions(current = "") {
  const selected = String(current ?? "");
  const options = ["", ...CULTURE_NAMES].map((value) => ({
    value,
    label: value || "Не указано",
    selected: value === selected
  }));
  if (selected && !options.some((item) => item.value === selected)) options.push({ value: selected, label: selected, selected: true });
  return options;
},

_beliefOptions(current = "") {
  const selected = String(current ?? "");
  const values = ["", "Ржавый", "Младой", "Тримунэлия", "Рамбар", "Багровая Щука", "Народные святыни", "Скепсис", "Культ предков", "Народные духи", "Культ предков", "Другое"];
  const unique = Array.from(new Set(values));
  const options = unique.map((value) => ({ value, label: value || "Не указано", selected: value === selected }));
  if (selected && !options.some((item) => item.value === selected)) options.push({ value: selected, label: selected, selected: true });
  return options;
},

_residentWorkOptionsContext(holding) {
  const hidden = hiddenBuildingIds(holding);
  const allBuildings = (holding?.buildings?.list ?? []).filter((building) => !hidden.has(String(building.id)));
  const crews = this._constructionCrews(holding);
  const buildingsById = new Map();
  const crewsById = new Map();
  const availableBuildingIds = new Set();
  const buildingRoleNames = new Set();
  const allocatedQdByBuilding = buildingWorkReservations(holding);

  const isGM = Boolean(typeof game !== "undefined" ? game?.user?.isGM : true);
  const targets = buildWorkAllocationTargets(holding);
  const buildingsWithAvailableTarget = new Set(targets
    .filter((target) => target.available && (isGM || target.visibility !== "gm"))
    .map((target) => String(target.sourceId)));

  for (const building of allBuildings) {
    const id = String(building?.id ?? "");
    const name = String(building?.name ?? "").trim();
    if (id) buildingsById.set(id, building);
    if (name) buildingRoleNames.add(name);
    const cap = buildingLaborCapacityQd(building);
    const usedQd = allocatedQdByBuilding.get(id) ?? 0;
    const operational = buildingOperationalState(building).operational;
    if (id && operational && buildingAcceptsWorkers(building) && buildingsWithAvailableTarget.has(id) && (cap === null || usedQd < cap)) {
      availableBuildingIds.add(id);
    }
  }
  for (const crew of crews) {
    const id = String(crew?.id ?? "");
    if (id) crewsById.set(id, crew);
  }

  const targetLabelsByKey = new Map(targets.map((target) => [target.key, target]));

  return { holding, allBuildings, buildingsById, crews, crewsById, availableBuildingIds, buildingRoleNames,
    targetLabelsByKey, hiddenBuildingIds: hidden, buildingOptionsCache: new Map(),
    allocatedQdByBuilding, buildingsWithAvailableTarget };
},

_residentWorkOptionBuildings(context, selected = "", person = null) {
  const key = JSON.stringify([selected, person?.id]);
  if (context.buildingOptionsCache.has(key)) return context.buildingOptionsCache.get(key);
  const ownReservations = person ? buildingWorkReservations({ people: { list: [person] } }) : new Map();
  const buildings = context.allBuildings.filter((building) => {
    const id = String(building?.id ?? "");
    if (!id) return false;
    if (id === selected || context.availableBuildingIds.has(id)) return true;
    const own = ownReservations.get(id) ?? 0;
    const capacity = buildingLaborCapacityQd(building);
    return own > 0 && capacity > 0 && context.buildingsWithAvailableTarget.has(id)
      && (context.allocatedQdByBuilding.get(id) ?? 0) - own < capacity;
  });
  context.buildingOptionsCache.set(key, buildings);
  return buildings;
},

_residentWorkOptionCatalog(context) {
  return [
    ...context.crews.map((crew) => ({
      value: `construction:${crew.id}`,
      label: crew.name || "Стройбригада",
      kind: "crew"
    })),
    ...context.allBuildings.filter((building) => context.availableBuildingIds.has(String(building?.id ?? ""))).map((building) => ({
      value: String(building.id),
      label: building.name || "Без названия",
      kind: "building",
      available: true
    })),
    { value: "soldier", label: "Солдат", kind: "soldier" },
    { value: "other", label: "Другое", kind: "other" }
  ];
},

_residentActiveWorkAllocations(person = {}) {
  return (person?.workAllocations ?? []).filter((row) => String(row?.sourceId ?? "").trim()
    && (Math.max(0, this._safeNumber(row?.normalQd, 0)) + Math.max(0, this._safeNumber(row?.overtimeQd, 0)) > 0));
},

_residentInlineWorkOption(person = {}, workLabel = "", workContext = null) {
  const context = workContext ?? { buildingsById: new Map(), crews: [], crewsById: new Map(), buildingRoleNames: new Set() };
  const selected = String(person?.workAssignment ?? "");
  const role = String(person?.role ?? "").trim();
  const isChild = this._isChildResident(person);
  const canWork = this._canResidentWork(person, context.holding);
  const freeLabel = isChild ? "Ребенок" : "Свободен";
  const free = { value: "", label: freeLabel, freeLabel, canWork };

  if (selected.startsWith("construction-leader:")) {
    const crew = context.crewsById.get(selected.slice("construction-leader:".length));
    if (crew) return { value: selected, label: `Руководитель: ${crew.name || "Стройбригада"}`, freeLabel, canWork };
  }
  if (!canWork) {
    if (selected === "other") return { value: "other", label: "Другое", freeLabel, canWork };
    return free;
  }

  if (selected === "construction") {
    const crew = context.crews.find((entry) => entry?.isDefault) ?? context.crews[0];
    if (crew?.id) return { value: `construction:${crew.id}`, label: crew.name || "Стройбригада", freeLabel, canWork };
    return free;
  }
  if (selected.startsWith("construction:")) {
    const crew = context.crewsById.get(selected.slice("construction:".length));
    if (crew) return { value: selected, label: crew.name || "Стройбригада", freeLabel, canWork };
    return free;
  }
  if (selected === "soldier") return { value: "soldier", label: "Солдат", freeLabel, canWork };
  if (selected === "other") return { value: "other", label: "Другое", freeLabel, canWork };

  const activeAllocations = this._residentActiveWorkAllocations(person);
  const uniqueSources = [...new Set(activeAllocations.map((row) => String(row.sourceId)))];
  if (uniqueSources.length >= 2) {
    return { value: "__mixed__", label: "Смешанная", freeLabel, canWork };
  }
  const effectiveBuildingId = uniqueSources.length === 1 ? uniqueSources[0] : selected;
  const building = context.buildingsById.get(effectiveBuildingId);
  if (building) return { value: effectiveBuildingId, label: building.name || workLabel || "Без названия", freeLabel, canWork };
  if (selected) return free;
  if (/^солдат$/i.test(role)) return { value: "soldier", label: "Солдат", freeLabel, canWork };
  if (role && !["Свободен", "Без работы", "Ребенок", "План QD"].includes(role) && !context.buildingRoleNames.has(role)) {
    return { value: "other", label: "Другое", freeLabel, canWork };
  }
  return free;
},

_workOptions(holding, person = {}, workContext = null) {
  const rawSelected = String(person?.workAssignment ?? "");
  const activeAllocations = rawSelected ? [] : this._residentActiveWorkAllocations(person);
  const uniqueSources = [...new Set(activeAllocations.map((row) => String(row.sourceId)))];
  const isMixed = uniqueSources.length >= 2;
  const selected = isMixed ? "__mixed__" : (uniqueSources.length === 1 ? uniqueSources[0] : rawSelected);
  const role = String(person?.role ?? "").trim();
  const context = workContext ?? this._residentWorkOptionsContext(holding);
  const isChild = this._isChildResident(person);
  const canWork = this._canResidentWork(person, holding);
  const freeLabel = isChild ? "Ребенок" : "Свободен";
  const buildings = canWork ? this._residentWorkOptionBuildings(context, isMixed ? "" : selected, person) : [];
  const crews = canWork ? context.crews : [];
  const leaderCrew = selected.startsWith("construction-leader:")
    ? context.crewsById.get(selected.slice("construction-leader:".length)) : null;
  const options = [
    ...(isMixed ? [{ value: "__mixed__", label: "Смешанная", selected: true }] : []),
    { value: "", label: freeLabel, selected: !selected && (!role || role === "Свободен" || role === "Без работы" || role === "Ребенок" || role === "План QD") },
    // Leadership is appointed in the crew editor; retain the current position here.
    ...(leaderCrew ? [{ value: selected, label: `Руководитель: ${leaderCrew.name || "Стройбригада"}`, selected: true }] : []),
    ...crews.map((crew) => ({
      value: `construction:${crew.id}`,
      label: crew.name || "Стройбригада",
      selected: selected === `construction:${crew.id}` || (selected === "construction" && crew.isDefault)
    })),
    ...buildings.map((building) => ({
      value: String(building.id),
      label: building.name || "Без названия",
      selected: selected === String(building.id)
    }))
  ];
  if (canWork) options.push({ value: "soldier", label: "Солдат", selected: selected === "soldier" || (!selected && /^солдат$/i.test(role)) });
  if (canWork || selected === "other") options.push({ value: "other", label: "Другое", selected: selected === "other" || (!selected && role && !["Свободен", "Без работы", "Ребенок", "План QD"].includes(role) && !/^солдат$/i.test(role) && !context.buildingRoleNames.has(role)) });
  return options;
},

_isCustomWork(person = {}, holding = null, workContext = null) {
  const selected = String(person?.workAssignment ?? "");
  if (selected === "other") return true;
  if (selected) return false;
  if (this._residentActiveWorkAllocations(person).length) return false;
  const role = String(person?.role ?? "").trim();
  if (!role || role === "Свободен" || role === "Без работы" || role === "Ребенок" || role === "План QD") return false;
  const context = workContext ?? this._residentWorkOptionsContext(holding);
  return !context.buildingRoleNames.has(role);
},

_beliefSummary(holding) {
  const people = (holding?.people?.list ?? []).filter((person) => !person?.dead);
  const counts = new Map();
  for (const person of people) {
    const belief = normalizeBelief(person?.belief || "Не указано") || "Не указано";
    counts.set(belief, (counts.get(belief) ?? 0) + 1);
  }
  const total = people.length || 0;
  const entries = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ru"));
  const top = entries[0] ?? ["Нет данных", 0];
  const topPercent = total ? Math.round((top[1] / total) * 100) : 0;
  const label = total && topPercent >= 60 ? top[0] : (total ? "Смешанная" : "Нет данных");
  const tooltip = entries.length
    ? entries.map(([name, count]) => `${name}: ${count}/${total} (${Math.round((count / total) * 100)}%)`).join("\n")
    : "Жителей нет.";
  return { label, tooltip, total, topPercent };
},

_residentFilterOptions(holding) {
  const people = (holding?.people?.list ?? []).filter((person) => !person?.dead);
  const types = Array.from(new Set(people.map((person) => this._workerType(person)).filter(Boolean))).sort((a, b) => a.localeCompare(b, "ru"));
  const currentType = this.residentFilters?.type ?? "all";
  return {
    types: [
      { value: "all", label: "Все типы", selected: currentType === "all" },
      ...types.map((type) => ({ value: type, label: type, selected: currentType === type }))
    ],
    work: [
      { value: "all", label: "Любая работа", selected: (this.residentFilters?.work ?? "all") === "all" },
      { value: "free", label: "Свободные", selected: this.residentFilters?.work === "free" },
      { value: "assigned", label: "Назначенные", selected: this.residentFilters?.work === "assigned" }
    ],
    home: [
      { value: "all", label: "Любое жилье", selected: (this.residentFilters?.home ?? "all") === "all" },
      { value: "housed", label: "С домом", selected: this.residentFilters?.home === "housed" },
      { value: "homeless", label: "Без дома", selected: this.residentFilters?.home === "homeless" }
    ],
    morale: [
      { value: "all", label: "Любое довольство", selected: (this.residentFilters?.morale ?? "all") === "all" },
      { value: "negative", label: "Минус", selected: this.residentFilters?.morale === "negative" },
      { value: "neutral", label: "Ноль", selected: this.residentFilters?.morale === "neutral" },
      { value: "positive", label: "Плюс", selected: this.residentFilters?.morale === "positive" }
    ]
  };
},

_peopleWorkDetails(holding, workContext = null) {
  const details = new Map();
  const buildings = workContext?.allBuildings ?? (holding?.buildings?.list ?? []);
  const buildingsById = workContext?.buildingsById ?? new Map(buildings.map((building) => [String(building.id), building]));
  const crews = workContext?.crews ?? this._constructionCrews(holding);
  const crewsById = workContext?.crewsById ?? new Map(crews.map((crew) => [String(crew.id), crew]));
  const targetLabelsByKey = workContext?.targetLabelsByKey ?? new Map(buildWorkAllocationTargets(holding).map((target) => [target.key, target]));
  for (const person of holding?.people?.list ?? []) {
    if (person?.dead) continue;
    const id = String(person?.id ?? "");
    const selected = String(person?.workAssignment ?? "");
    if (!id) continue;
    if (selected === "construction") {
      const label = crews[0]?.name || "Стройбригада";
      details.set(id, { label, tooltip: label, mixed: false });
    } else if (selected.startsWith("construction-leader:")) {
      const crew = crewsById.get(selected.slice("construction-leader:".length));
      const label = `Руководитель: ${crew?.name || "Стройбригада"}`;
      details.set(id, { label, tooltip: label, mixed: false });
    } else if (selected.startsWith("construction:")) {
      const crewId = selected.split(":")[1] || "";
      const label = crewsById.get(crewId)?.name || "Стройбригада";
      details.set(id, { label, tooltip: label, mixed: false });
    } else if (selected === "soldier") {
      const label = String(person?.role ?? "").trim() || "Солдат";
      details.set(id, { label, tooltip: label, mixed: false });
    } else if (selected === "defenseCommander") {
      const label = String(person?.role ?? "").trim() || "Командир обороны";
      details.set(id, { label, tooltip: label, mixed: false });
    } else if (selected === "other") {
      const label = String(person?.role ?? "").trim() || "Другое";
      details.set(id, { label, tooltip: label, mixed: false });
    } else {
      const activeAllocations = this._residentActiveWorkAllocations(person);
      if (activeAllocations.length) {
        const lines = activeAllocations.map((allocation) => {
          const bName = buildingsById.get(String(allocation.sourceId))?.name || "Здание";
          const target = targetLabelsByKey.get(workAllocationTargetKey(allocation.sourceId, allocation.functionId));
          const fnName = target?.functionLabel || (allocation.functionId === "service" ? "Обслуживание" : String(allocation.functionId || ""));
          const qd = Math.max(0, this._safeNumber(allocation.normalQd, 0));
          const ot = Math.max(0, this._safeNumber(allocation.overtimeQd, 0));
          const qdText = `${qd} QD${ot ? ` + ${ot} OT` : ""}`;
          return fnName ? `${bName} (${fnName}): ${qdText}` : `${bName}: ${qdText}`;
        });
        const uniqueAllocationSources = [...new Set(activeAllocations.map((row) => String(row.sourceId)))];
        if (uniqueAllocationSources.length >= 2) {
          details.set(id, { label: "Смешанная", tooltip: lines.join("\n"), mixed: true });
        } else {
          const label = buildingsById.get(uniqueAllocationSources[0])?.name || "Здание";
          details.set(id, { label, tooltip: lines.join("\n"), mixed: false });
        }
      } else if (person?.role && String(person.role) !== "План QD") {
        const label = String(person.role);
        details.set(id, { label, tooltip: label, mixed: false });
      }
    }
  }
  for (const crew of crews) {
    const name = String(crew?.name ?? "Стройбригада").trim() || "Стройбригада";
    for (const id of crew?.memberIds ?? []) if (id) details.set(String(id), { label: name, tooltip: name, mixed: false });
    if (crew?.leaderId) {
      const label = `Руководитель: ${name}`;
      details.set(String(crew.leaderId), { label, tooltip: label, mixed: false });
    }
  }
  return details;
},

_peopleWorkAssignments(holding, workContext = null) {
  const map = new Map();
  for (const [id, info] of this._peopleWorkDetails(holding, workContext)) map.set(id, info.label);
  return map;
},

_raceLine(person) {
  const race = String(person?.race ?? "").trim();
  const subrace = String(person?.subrace ?? "").trim();
  if (race && subrace && subrace !== "-") return `${race} / ${subrace}`;
  return race || subrace || "—";
},

_ageGroup(person) {
  return ageGroupFromAge(person?.age, person?.race, person?.subrace);
},

_ageLine(person) {
  const age = this._safeNumber(person?.age, null);
  const group = this._ageGroup(person);
  return age === null ? group : `${age} · ${group}`;
},

_isResidentInjured(person = {}) {
  return this._safeNumber(person?.injuredDays, 0) > 0;
},

_isChildResident(person = {}) {
  return String(person?.ageGroup ?? ageGroupFromAge(person?.age, person?.race, person?.subrace) ?? "") === "Ре";
},

_canResidentWork(person = {}, holding = null) {
  if (!person || !isResidentInPopulation(person, holding) || this._isResidentInjured(person)) return false;
  if (!this._isChildResident(person)) return true;
  return this._safeNumber(person?.age, 0) >= this._childWorkThreshold(person);
},

_childWorkThreshold(person = {}) {
  const thresholds = ageThresholdsFor(raceKeyFromResident(person));
  return Math.min(Math.max(0, Math.floor(this._safeNumber(thresholds?.young, 18)) - 1), 12);
},

_isMilitaryResidentLike(person = {}) {
  const text = [person?.role, person?.background, person?.traitsText, person?.status, person?.notes]
    .map((value) => String(value ?? "").toLowerCase()).join(" ");
  return /(солдат|сержант|командир|офицер|страж|ветеран|наемник|наёмник|ополчен|дозор|егерь|разведчик|мушкет|канонир|сап[её]р|тюремщик|охран|guard|soldier|sergeant|officer|veteran|mercenary|ranger|scout|musketeer|gunner|sapper)/i.test(text);
},

_hasSoldierProfession(person = {}) {
  return String(person?.workAssignment ?? "") === "soldier" || /^\s*(?:солдат|сержант)(?:\s|:|$)/iu.test(String(person?.role ?? ""));
},

_isSoldierResident(person = {}) {
  if (this._hasSoldierProfession?.(person)) return true;
  const text = [person?.role, person?.background, person?.traitsText, person?.status, person?.notes]
    .map((value) => String(value ?? "").toLowerCase()).join(" ");
  return /(солдат|страж|гвард|мушкет[её]р|фузил[её]р|егерь|ветеран|наемник|наёмник|канонир|сап[её]р|guard|soldier|musketeer|fusilier|jaeger|rifle|veteran|mercenary|gunner|sapper)/i.test(text);
},

_isSergeantCandidate(person = {}) {
  if (!this._isSoldierResident(person) || this._isResidentInjured(person) || person?.dead) return false;
  return hasSergeantTraining(person);
},

_isSuitableForSquadType(person = {}, squadType = "line") {
  const attrs = person?.attributes ?? {};
  return residentSuitableForSquadType(attrs, squadType);
},

_soldierEfficiency(person = {}, squadType = "line") {
  const attrs = person?.attributes ?? {};
  return residentSoldierEfficiency(attrs, squadType, { militaryBackground: this._isMilitaryBackgroundResident(person) });
},

_attributeSummary(person) {
  return attributeSummary(person?.attributes ?? {});
},

_workerType(person) {
  return workerTypeFromAttributes(person?.attributes ?? {});
},

_workerTypeStyle(person) {
  return workerTypeStyleFromAttributes(person?.attributes ?? {});
},

_personNote(person) {
  const notes = String(person?.notes ?? "").trim();
  const appearance = String(person?.appearance ?? "").trim();
  const background = String(person?.background ?? "").trim();
  const culture = String(person?.culture ?? "").trim();
  const belief = String(person?.belief ?? "").trim();
  const hiddenBits = [];
  if (culture) hiddenBits.push(`Культура: ${culture}`);
  if (belief) hiddenBits.push(`Верование: ${belief}`);
  if (this._safeNumber(person?.injuredDays, 0) > 0) hiddenBits.push(`Ранен: ${this._safeNumber(person.injuredDays, 0)} дн.`);
  if (background) hiddenBits.push(`Прошлое: ${background}`);
  if (appearance) hiddenBits.push(`Внешность: ${appearance}`);
  if (notes) hiddenBits.push(notes);
  return hiddenBits.join("\n");
},

_isNoHome(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return !text || ["без жилья", "без дома", "нет дома", "нет жилья", "—", "-"].includes(text);
},

_homeLabel(person, holding = null, housingIndex = null) {
  if (isResidentRestingOnShip(person, holding) || isResidentAway(person)) return shipForResident(person, holding)?.name || "Корабль";
  if (this._isNoHome(person?.home)) return "Без дома";
  const match = this._findHomeBuilding(holding, person?.home, housingIndex);
  return match?.name ? String(match.name) : String(person?.home ?? "").trim();
},

_housingMorale(person, holding = null, housingIndex = null) {
  if (person?.dead) return { value: 0, reason: "погиб" };
  if (this._isNoHome(person?.home)) return { value: -3, reason: "без дома" };
  const home = this._findHomeBuilding(holding, person?.home, housingIndex);
  if (!home) return { value: -1, reason: "жилье не найдено" };
  let comfort = buildingHousingComfort(holding, home);
  const homeText = `${home?.name ?? ""} ${home?.type ?? ""} ${home?.notes ?? ""} ${home?.effect ?? ""}`;
  if (comfort < 0 && /казарм|barrack/i.test(homeText) && this._isMilitaryResidentLike(person)) comfort = 0;
  const capacity = this._safeNumber(home?.housing?.capacity, 0);
  const occupied = this._housingOccupants(holding, home, housingIndex).length;
  const crowding = capacity > 0 && occupied > capacity ? -1 : 0;
  const parts = [];
  if (comfort) parts.push(`комфорт ${comfort > 0 ? "+" : ""}${comfort}`);
  if (crowding) parts.push("переполнено");
  return { value: comfort + crowding, reason: parts.join(", ") };
},

_homeOptions(holding, currentHome = "", housingIndex = null, hidden = hiddenBuildingIds(holding)) {
  const current = String(currentHome ?? "").trim();
  const byValue = new Map();
  byValue.set("", { value: "", label: "Без дома", selected: this._isNoHome(current) });

  const hasIndexedBuildings = Array.isArray(housingIndex?.residentialBuildings);
  const buildings = hasIndexedBuildings ? housingIndex.residentialBuildings : (holding?.buildings?.list ?? []);
  for (const building of buildings) {
    if (!hasIndexedBuildings && !this._isResidentialBuilding(building)) continue;
    const id = String(building?.id ?? "").trim();
    const name = String(building?.name ?? "").trim();
    if (!id || !name || byValue.has(id) || hidden.has(id)) continue;
    const capacity = this._safeNumber(building?.housing?.capacity, 0);
    const occupied = this._housingOccupants(holding, building, housingIndex).length;
    const isSelected = current === id || current === name;
    if (capacity > 0 && occupied >= capacity && !isSelected) continue;
    const load = capacity > 0 ? ` ${occupied}/${capacity}` : ` ${occupied}/∞`;
    byValue.set(id, { value: id, label: `${name}${load}`, selected: isSelected });
  }

  if (current && !this._isNoHome(current) && !Array.from(byValue.values()).some((item) => item.selected)) {
    byValue.set(current, { value: current, label: `${current} (вне списка)`, selected: true });
  }

  return Array.from(byValue.values());
},

_isResidentialBuilding(building) {
  if (!buildingOperationalState(building).operational) return false;
  if (building?.functions?.housing) return true;

  const text = [
    building?.name,
    building?.type,
    building?.status,
    building?.effect,
    building?.notes
  ].map((value) => String(value ?? "").toLowerCase()).join(" ");

  if (/строится|руин|разруш|снесен|не постро/i.test(text)) return false;
  return /(дом|жиль|жил|палаточ|лагер|казарм|барак|общежит|хижин|комнат|кают)/i.test(text);
},

_residentHousingIndex(holding) {
  const buildingsByKey = new Map();
  const residentialBuildings = [];
  const occupantsByBuildingKey = new Map();

  const buildingKey = (building) => String(building?.id ?? "").trim() || String(building?.name ?? "").trim();
  for (const building of holding?.buildings?.list ?? []) {
    const id = String(building?.id ?? "").trim();
    const name = String(building?.name ?? "").trim();
    if (id && !buildingsByKey.has(id)) buildingsByKey.set(id, building);
    if (name && !buildingsByKey.has(name)) buildingsByKey.set(name, building);
    if (this._isResidentialBuilding(building)) residentialBuildings.push(building);
  }

  for (const person of holding?.people?.list ?? []) {
    if (!isResidentInPopulation(person, holding)) continue;
    const home = String(person?.home ?? "").trim();
    if (!home) continue;
    const building = buildingsByKey.get(home);
    if (!building) continue;
    const key = buildingKey(building);
    if (!key) continue;
    if (!occupantsByBuildingKey.has(key)) occupantsByBuildingKey.set(key, []);
    occupantsByBuildingKey.get(key).push(person);
  }

  return { buildingsByKey, residentialBuildings, occupantsByBuildingKey };
},

_findHomeBuilding(holding, value = "", housingIndex = null) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const indexed = housingIndex?.buildingsByKey?.get(text);
  if (indexed) return indexed;
  return (holding?.buildings?.list ?? []).find((building) => String(building?.id ?? "") === text || String(building?.name ?? "") === text) ?? null;
},

_housingOccupants(holding, building, housingIndex = null) {
  const id = String(building?.id ?? "");
  const name = String(building?.name ?? "");
  const key = String(id).trim() || String(name).trim();
  if (key && housingIndex?.occupantsByBuildingKey) return housingIndex.occupantsByBuildingKey.get(key) ?? [];
  return (holding?.people?.list ?? []).filter((person) => isResidentInPopulation(person, holding) && (String(person?.home ?? "") === id || String(person?.home ?? "") === name));
},

_calculateMorale(holding) {
  if (!holding) return 0;

  const people = holding.people?.list ?? [];
  const special = holding.special?.list ?? [];
  const housingIndex = this._residentHousingIndex(holding);

  const peopleMorale = people.reduce((sum, row) => sum + this._calculatePersonMorale(row, holding, { housingIndex }).total, 0);

  const buildingMorale = this._buildingMoraleSummary(holding).total;

  const specialMorale = special.reduce((sum, row) => sum + specialMoraleModifier(row), 0);

  const gmMorale = this._gmSettlementModifiers?.(holding)?.morale ?? this._safeNumber(holding?.gm?.modifiers?.morale, 0);
  return peopleMorale + buildingMorale + specialMorale + gmMorale + (politicsRuntimeEffects(holding)?.morale ?? 0);
},

_buildingMoraleSummary(holding) {
  const population = (holding?.people?.list ?? []).filter((person) => isResidentInPopulation(person, holding)).length;
  const operationalBuildings = (holding?.buildings?.list ?? []).filter((building) => this._buildingStatus(building).value === "built");
  const groups = new Map();
  const negative = [];
  const leisureGroups = new Map();
  for (const [index, building] of operationalBuildings.entries()) {
    const leisure = building?.service?.leisure;
    const hasLeisure = leisure && typeof leisure === "object" && String(leisure.kind ?? "").trim();
    const raw = hasLeisure ? this._safeNumber(leisure.capacity, 0) : this._safeNumber(building?.moraleDelta, 0);
    if (!raw) continue;
    if (raw < 0) {
      if (buildingConfirmedHarmActive(holding, building)) negative.push({ building, raw, value: raw });
      continue;
    }
    if (hasLeisure) {
      const capacity = buildingConfirmedLeisureCapacity(holding, building);
      if (capacity <= 0) continue;
      const kind = String(leisure.kind).trim().toLocaleLowerCase("ru");
      if (!leisureGroups.has(kind)) leisureGroups.set(kind, []);
      leisureGroups.get(kind).push({ building, raw, capacity, index, kind });
      continue;
    }
    const status = buildingConfirmedSocialStatus(holding, building);
    if (!status.active) continue;
    const templateId = String(building?.templateId ?? "").trim().toLocaleLowerCase("ru");
    const key = templateId ? `template:${templateId}` : `instance:${String(building?.id ?? index)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ building, raw, factor: status.laborFactor ?? 1, index });
  }

  let total = negative.reduce((sum, row) => sum + row.value, 0);
  const sources = negative.map((row) => ({
    id: String(row.building?.id ?? ""),
    name: row.building?.name || "Здание",
    raw: row.raw,
    value: row.value,
    repeated: false,
    coverage: 1,
    negative: true
  }));
  for (const rows of groups.values()) {
    rows.sort((left, right) => String(left.building?.id ?? left.index).localeCompare(String(right.building?.id ?? right.index)));
    const first = rows[0];
    const serviceRows = rows.filter((row) => row.building?.service && typeof row.building.service === "object");
    let coverage = 1;
    let capacity = 0;
    let coverageTarget = population;
    if (serviceRows.length) {
      const coverageKind = String(first.building?.service?.coverageKind ?? "population");
      capacity = serviceRows.reduce((sum, row) => sum + buildingConfirmedServiceCapacity(holding, row.building), 0);
      if (["buildings", "target-buildings"].includes(coverageKind)) {
        const validIds = new Set(operationalBuildings.flatMap((building) => [String(building?.id ?? ""), String(building?.templateId ?? "")]).filter(Boolean));
        const covered = new Set(serviceRows.flatMap((row) => row.building?.service?.coveredBuildingIds ?? []).map(String).filter((id) => validIds.has(id)));
        coverageTarget = Math.max(1, operationalBuildings.length);
        capacity = Math.min(capacity, covered.size);
      }
      coverage = coverageTarget > 0 ? Math.min(1, capacity / coverageTarget) : 1;
    }
    const value = scaleIntegerBuildingEffect(first.raw, serviceRows.length ? coverage : first.factor);
    total += value;
    sources.push({
      id: String(first.building?.id ?? ""),
      name: first.building?.name || "Здание",
      raw: first.raw,
      value,
      repeated: false,
      coverage,
      capacity,
      coverageTarget,
      negative: false
    });
    for (const row of rows.slice(1)) {
      const repeatAllowed = row.building?.repeatSettlementEffects === true;
      const repeatValue = repeatAllowed ? scaleIntegerBuildingEffect(row.raw, row.factor) : 0;
      total += repeatValue;
      sources.push({
        id: String(row.building?.id ?? ""),
        name: row.building?.name || "Здание",
        raw: row.raw,
        value: repeatValue,
        repeated: true,
        repeatAllowed,
        coverage: 0,
        negative: false
      });
    }
  }

  const diversityFactors = [1, 0.75, 0.5];
  for (const rows of leisureGroups.values()) {
    rows.sort((left, right) => right.capacity - left.capacity
      || String(left.building?.id ?? left.index).localeCompare(String(right.building?.id ?? right.index)));
    for (const [index, row] of rows.entries()) {
      const rank = index + 1;
      const diversityFactor = diversityFactors[index] ?? 0.25;
      const value = Math.floor(row.capacity * diversityFactor);
      total += value;
      sources.push({
        id: String(row.building?.id ?? ""),
        name: row.building?.name || "Здание",
        raw: row.raw,
        value,
        repeated: rank > 1,
        repeatAllowed: true,
        coverage: 1,
        capacity: row.capacity,
        coverageTarget: row.capacity,
        negative: false,
        leisure: true,
        leisureKind: row.kind,
        diversityFactor,
        rank
      });
    }
  }
  return { total, population, sources };
},

_controlSummary(holding, rawMorale = null) {
  const raw = rawMorale === null ? this._calculateMorale(holding) : this._safeNumber(rawMorale, 0);
  return settlementControlSummary(holding, { rawMorale: raw });
},

_rationMorale(person, holding = null) {
  if (person?.dead) return { value: 0, tier: "none", reason: "погиб" };
  const row = holding?.gm?.moraleSnapshot?.residents?.[String(person?.id ?? "")]?.ration;
  if (row && typeof row === "object") {
    const tier = String(row?.tier ?? "normal");
    const label = tier === "enhanced" ? "усиленный" : tier === "sparse" ? "скудный" : tier === "hunger" ? "голод" : "обычный";
    return { value: this._safeNumber(row?.value, 0), tier, reason: label + (row.diversityBonus > 0 ? `; разнообразие +${row.diversityBonus}` : "") };
  }
  return { value: 0, tier: "normal", reason: "обычный (до первого расчёта)" };
},

_calculatePersonMorale(person, holding = null, options = {}) {
  if (person?.dead) return { total: 0, breakdown: ["Погиб: довольство не считается"] };
  if (!isResidentInPopulation(person, holding)) return { total: 0, breakdown: ["Экипаж на корабле: довольство поселения не считается"] };
  const housingIndex = options?.housingIndex ?? null;
  const base = this._safeNumber(person?.moraleBase, -1);
  const workManual = this._safeNumber(person?.moraleWork, 0);
  const workAuto = this._workMorale(person, holding);
  const workUnclamped = workManual + workAuto.value;
  const work = Math.max(-3, Math.min(3, Math.sign(workUnclamped) * Math.round(Math.abs(workUnclamped))));
  const workReason = options.showWorkSources !== false ? workAuto.reason : [
    Number.isFinite(workAuto.conditions) ? `условия: ${workAuto.conditions}` : "",
    Number.isFinite(workAuto.pay) ? `оплата: ${workAuto.pay}` : "",
    Number.isFinite(workAuto.overtime) ? `переработка: ${workAuto.overtime}` : ""
  ].filter(Boolean).join(", ");
  const ration = this._rationMorale(person, holding);
  const homeManual = this._safeNumber(person?.moraleHome, 0);
  const homeAuto = this._housingMorale(person, holding, housingIndex);
  const home = homeManual + homeAuto.value;
  const manual = this._safeNumber(person?.moraleManual, 0);
  const traits = this._traitMoraleModifier(person);
  const total = base + ration.value + work + home + traits.value + manual;

  const breakdown = [
    `Итог: ${total}`,
    `База: ${base}`,
    `Питание: ${ration.value > 0 ? "+" : ""}${ration.value} (${ration.reason})`,
    `Работа: ${work}${workReason ? ` (${workReason})` : ""}`,
    `Жилье: ${home}${homeAuto.reason ? ` (${homeAuto.reason})` : ""}`
  ];
  if (traits.value) breakdown.push(`Черты: ${traits.value} (${traits.reasons.join(", ")})`);
  else breakdown.push("Черты: 0");
  if (manual) breakdown.push(`Ручной модификатор: ${manual}`);

  return { total, breakdown };
},

_traitMoraleModifier(person) {
  return traitMorale(person?.traitsText ?? person?.traits);
},

_traitBadges(value) {
  return traitBadges(value);
},

_parseTraits(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value ?? "")
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
},

_moraleState(value) {
  const morale = Number(value ?? 0);
  if (!Number.isFinite(morale)) {
    return { value: "?", label: "Неизвестно", range: "", notes: "Значение довольства не распознано." };
  }

  if (morale < -30) {
    return { value: morale, label: "Бунты", range: "<-30", icon: "fa-solid fa-face-angry", css: "riot", notes: "В конце десятника возможны уход жителей или бунт. Строительство: -3." };
  }

  if (morale <= -15) {
    return { value: morale, label: "Недовольство", range: "-30 до -15", icon: "fa-solid fa-face-frown", css: "bad", notes: "Возможны уход жителей или кражи. Репутация и защищенность снижены. Строительство: -2. Уменьшите эффективность всех производящих зданий дополнительно на 0.3." };
  }

  if (morale < 0) {
    return { value: morale, label: "Апатия", range: "-14 до -1", icon: "fa-solid fa-face-meh", css: "low", notes: "Уменьшите защищенность и репутацию на 1. Уменьшите эффективность Стройбригад наполовину (округляя вверх). Уменьшите эффективность всех производящих зданий на 0.2." };
  }

  if (morale <= 15) {
    return { value: morale, label: "Без штрафов и бонусов", range: "0 до 15", icon: "fa-solid fa-face-smile", css: "neutral", notes: "Точка равновесия поселения." };
  }

  if (morale <= 30) {
    return { value: morale, label: "Надежда", range: "16 до 30", icon: "fa-solid fa-face-grin-stars", css: "hope", notes: "+1к8 раз за партию, +1 к найму, репутация и защищенность выше. Строительство: +1. Увеличьте эффективность всех производящих зданий на 0.2." };
  }

  return { value: morale, label: "Дом", range: ">30", icon: "fa-solid fa-face-laugh-beam", css: "home", notes: "Переброс строительства, снижение оплаты жителей, усиленная репутация и защищенность. Строительство: +2." };
}
};
