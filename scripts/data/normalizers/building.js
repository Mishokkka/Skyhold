import { normalizeThresholdMode } from "../labor-budget.js";
import { normalizeResourceId } from "../../core/resources.js";
import { normalizeBuildingProduction } from "../../engines/production/operations.js";
import { LEGACY_BUILDING_FIELDS } from "../building-legacy-fields.js";
import { inferBuildingSpecialKind, isMedicalBuilding, SPECIAL_BUILDING_KINDS } from "../../core/building-specials.js";
import { normalizeBuildingOperationalState } from "../../core/building-state.js";
import { BROAD_WORKER_TYPE_MAP, CANONICAL_WORKER_TYPES, LEGACY_WORKER_TYPE_MAP } from "../worker-types.js";
import { isPlainObject, makeId, toBoolean, toNumber } from "../utils.js";
import { normalizeBuildingWorkerProfile } from "../../engines/workers/building-qualification.js";
import { normalizeBuildingLabor } from "../labor-model.js";
import { residentActiveQd } from "../labor-primitives.js";
import { syncResidentLaborRole } from "../labor-role.js";
import { normalizeHiringProfile } from "../hiring-profiles.js";

function isReservedFastiAssignment(value = "") {
  const assigned = String(value ?? "").trim();
  return ["soldier", "defenseCommander", "sheriff", "other"].includes(assigned)
    || assigned.startsWith("construction")
    || assigned.startsWith("ship:");
}

function floorNonNegativeQuantity(value, fallback = 0) {
  return Math.max(0, Math.floor(toNumber(value, fallback)));
}

function ceilNonNegativeQuantity(value, fallback = 0) {
  return Math.max(0, Math.ceil(toNumber(value, fallback)));
}

function normalizeWorkerTypeName(name = "") {
  const raw = String(name ?? "").trim();
  if (!raw) return "";
  const broad = BROAD_WORKER_TYPE_MAP[raw.toLowerCase()];
  if (broad) return broad;
  if (CANONICAL_WORKER_TYPES.has(raw)) return raw;
  return LEGACY_WORKER_TYPE_MAP[raw] ?? "";
}

export function normalizeWorkerTypeSet(value = "", effects = {}) {
  const list = [];
  const nextEffects = {};
  const sourceEffects = isPlainObject(effects) ? effects : {};
  for (const part of String(value ?? "").split(/[,;\n]/).map((item) => item.trim()).filter(Boolean)) {
    const name = normalizeWorkerTypeName(part);
    if (!name) continue;
    if (!list.includes(name)) list.push(name);
    const raw = sourceEffects[part] ?? sourceEffects[name];
    const current = nextEffects[name];
    const parsed = raw === undefined ? 0.5 : toNumber(raw, 0.5);
    nextEffects[name] = current === undefined ? parsed : Math.max(current, parsed);
  }
  for (const name of list) if (nextEffects[name] === undefined) nextEffects[name] = 0.5;
  return { line: list.join(", "), effects: nextEffects };
}

function ensureUniqueRowIds(rows = [], prefix = "row") {
  const used = new Set();
  return rows.map((row, index) => {
    const base = String(row?.id || `${prefix}-${index + 1}`);
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(id);
    return id === row?.id ? row : { ...row, id };
  });
}

function guessConstructionStatus(status) {
  const text = String(status ?? "").toLowerCase();
  if (/разруш|destroy|ruin/.test(text)) return "destroyed";
  if (/сильно\s*повреж|тяжел|heavy|severe/.test(text)) return "heavilyDamaged";
  if (/повреж|damage/.test(text)) return "damaged";
  if (/постро|работ|готов|active|built/.test(text)) return "built";
  if (/стро|ремонт|repair|construction|building/.test(text)) return "building";
  if (/пауза|paused/.test(text)) return "paused";
  if (/план|проект|planned/.test(text)) return "planned";
  return "built";
}

export function normalizeBuilding(building, options = {}) {
  const hadWorkerProfile = isPlainObject(building?.workerProfile);
  building.id = String(building.id || makeId("building"));
  building.templateId = String(building.templateId ?? "");
  building.name = String(building.name ?? "Новый объект");
  building.type = String(building.type ?? "Постройка");
  building.status = String(building.status ?? "Построено");
  delete building.location;
  building.effect = String(building.effect ?? "");
  if (!isPlainObject(building.audio)) building.audio = {};
  {
    const legacyTrack = String(building.audio.track ?? building.audio.src ?? building.soundTrack ?? building.audioTrack ?? "");
    let mode = String(building.audio.mode ?? building.audio.type ?? "").trim();
    if (!["file", "playlist-sound", "playlist"].includes(mode)) {
      if (building.audio.playlistId && building.audio.soundId) mode = "playlist-sound";
      else if (building.audio.playlistId) mode = "playlist";
      else mode = "file";
    }
    building.audio.mode = mode;
    building.audio.track = String(building.audio.track ?? legacyTrack);
    building.audio.src = String(building.audio.src ?? (mode === "file" ? legacyTrack : ""));
    building.audio.playlistId = String(building.audio.playlistId ?? "");
    building.audio.soundId = String(building.audio.soundId ?? "");
    building.audio.volume = Math.min(1, Math.max(0, toNumber(building.audio.volume, 0.45)));
    building.audio.loop = toBoolean(building.audio.loop, true);
  }
  for (const field of LEGACY_BUILDING_FIELDS) delete building[field];
  building.production ??= { version: 2, operations: [] };

  const rawFunctions = isPlainObject(building.functions) ? building.functions : {};
  const hadFunctionFlag = {};
  for (const key of ["production", "income", "defense", "housing", "storage", "culture"]) {
    hadFunctionFlag[key] = Object.prototype.hasOwnProperty.call(rawFunctions, key);
  }
  if (!isPlainObject(building.functions)) building.functions = {};
  for (const key of ["production", "income", "defense", "housing", "storage", "culture"]) building.functions[key] = toBoolean(building.functions[key], false);
  building.marketAccessLevel = Math.max(0, Math.min(4, Math.floor(toNumber(building.marketAccessLevel, 0))));
  delete building.functions.special;
  delete building.functions.trade;

  if (!Array.isArray(building.contents)) building.contents = [];
  building.contents = building.contents.map((item) => ({
    id: String(item?.id || makeId("content")),
    name: String(item?.name ?? item?.label ?? "Содержимое"),
    qty: floorNonNegativeQuantity(item?.qty ?? item?.quantity ?? item?.count, 0),
    capacity: Math.max(0, toNumber(item?.capacity ?? item?.max ?? 0)),
    notes: String(item?.notes ?? "")
  }));

  if (!isPlainObject(building.storage)) building.storage = {};
  building.storage.capacity = Math.max(0, toNumber(building.storage.capacity ?? building.storageCapacity ?? 0, 0));
  building.storage.security = Math.max(0, toNumber(building.storage.security ?? building.storageSecurity ?? 0, 0));
  building.storage.quality = Math.max(0, toNumber(building.storage.quality ?? building.storageQuality ?? 0, 0));
  const shelfLifeMultiplierFallback = String(building.templateId ?? building.id ?? "") === "root-cellar" ? 2 : 1;
  building.storage.shelfLifeMultiplier = Math.max(1, toNumber(
    Object.hasOwn(building.storage, "shelfLifeMultiplier") ? building.storage.shelfLifeMultiplier : shelfLifeMultiplierFallback,
    shelfLifeMultiplierFallback
  ));
  building.storage.profileLabel = String(building.storage.profileLabel ?? "").trim();
  building.storage.profileResourceIds = (Array.isArray(building.storage.profileResourceIds)
    ? building.storage.profileResourceIds
    : String(building.storage.profileResourceIds ?? "").split(/[,;\n]/))
    .map((value) => String(value ?? "").trim()).filter(Boolean);
  building.storage.profileCategoryTags = (Array.isArray(building.storage.profileCategoryTags)
    ? building.storage.profileCategoryTags
    : String(building.storage.profileCategoryTags ?? "").split(/[,;\n]/))
    .map((value) => String(value ?? "").trim()).filter(Boolean);
  building.storage.profileMarketTags = (Array.isArray(building.storage.profileMarketTags)
    ? building.storage.profileMarketTags
    : String(building.storage.profileMarketTags ?? "").split(/[,;\n]/))
    .map((value) => String(value ?? "").trim()).filter(Boolean);
  building.storage.autoReceive = toBoolean(building.storage.autoReceive, false);
  building.storage.profilePerishableFood = toBoolean(building.storage.profilePerishableFood, false);
  building.storage.profileCapacityMultiplier = Math.max(0.01, Math.min(1, toNumber(building.storage.profileCapacityMultiplier, 1)));
  building.storage.profileRequiresStaff = toBoolean(building.storage.profileRequiresStaff, false);

  if (!isPlainObject(building.housing)) building.housing = {};
  building.housing.capacity = Math.max(0, toNumber(building.housing.capacity ?? building.housingCapacity ?? 0, 0));
  building.housing.comfort = toNumber(building.housing.comfort ?? building.housingComfort ?? 0, 0);
  building.housing.staffedComfort = toNumber(building.housing.staffedComfort, building.housing.comfort);
  building.housing.quality = Math.max(0, toNumber(building.housing.quality ?? building.housingQuality ?? 0, 0));
  building.housing.notes = String(building.housing.notes ?? "");


  if (!isPlainObject(building.defense)) building.defense = {};
  building.defense.base = toNumber(building.defense.base, 0);
  building.defense.perStep = toNumber(building.defense.perStep, 0);
  building.defense.workerStep = toNumber(building.defense.workerStep, 0);
  building.defense.combatTag = String(building.defense.combatTag ?? "garrison").trim() || "garrison";
  if (!hadFunctionFlag.defense && (building.defense.base || building.defense.perStep || /стен|башн|гарнизон|оборон|форт|дозор|арсенал|воен|казарм/i.test(`${building.type} ${building.name} ${building.effect}`))) building.functions.defense = true;
  building.reputation = toNumber(building.reputation, 0);
  building.moraleDelta = toNumber(building.moraleDelta, 0);
  building.workerMoraleDelta = toNumber(building.workerMoraleDelta, 0);
  building.developmentStage = Math.max(0, Math.min(7, Math.floor(toNumber(building.developmentStage, 0))));
  building.requiresConstructionCenter = toBoolean(building.requiresConstructionCenter, building.developmentStage >= 4);
  building.repeatSettlementEffects = toBoolean(building.repeatSettlementEffects, false);
  building.siteRequirementsText = String(building.siteRequirementsText ?? "");
  building.activationConditionText = String(building.activationConditionText ?? "");
  if (!isPlainObject(building.activation)) building.activation = {};
  building.overtimeAllowed = building.overtimeAllowed === true;
  building.activation.thresholdMode = normalizeThresholdMode(building.activation.thresholdMode);
  building.activation.minWorkers = floorNonNegativeQuantity(building.activation.minWorkers, 0);
  building.activation.minOperationalQd = floorNonNegativeQuantity(
    building.activation.minOperationalQd ?? building.minOperationalQd,
    0
  );
  building.activation.requiresMeaningfulResult = toBoolean(building.activation.requiresMeaningfulResult, false);
  building.minOperationalQd = building.activation.minOperationalQd;
  if (!Array.isArray(building.upgradesFromTemplateIds)) building.upgradesFromTemplateIds = [];
  building.upgradesFromTemplateIds = [...new Set(building.upgradesFromTemplateIds
    .map((id) => String(id ?? "").trim())
    .filter(Boolean))];
  if (isPlainObject(building.service)) {
    building.service.capacity = floorNonNegativeQuantity(building.service.capacity, 0);
    building.service.capacityBase = floorNonNegativeQuantity(building.service.capacityBase, 0);
    building.service.capacityPerWorker = floorNonNegativeQuantity(building.service.capacityPerWorker, 0);
    building.service.capacityPerWorkerStep = floorNonNegativeQuantity(building.service.capacityPerWorkerStep, 0);
    building.service.workerStep = Math.max(1, floorNonNegativeQuantity(building.service.workerStep, 1));
    building.service.maximumCapacity = floorNonNegativeQuantity(building.service.maximumCapacity, 0);
    building.service.coverageKind = ["population", "buildings", "target-buildings", "patients"]
      .includes(String(building.service.coverageKind ?? ""))
      ? String(building.service.coverageKind)
      : "population";
    if (!Array.isArray(building.service.coveredBuildingIds)) building.service.coveredBuildingIds = [];
    building.service.coveredBuildingIds = [...new Set(building.service.coveredBuildingIds
      .map((id) => String(id ?? "").trim())
      .filter(Boolean))];
    if (isPlainObject(building.service.leisure)) {
      const leisure = building.service.leisure;
      leisure.kind = String(leisure.kind ?? "").trim();
      leisure.capacity = floorNonNegativeQuantity(leisure.capacity, 0);
      leisure.qdPerCapacity = Math.max(0.01, toNumber(leisure.qdPerCapacity, 1));
      if (Object.hasOwn(leisure, "minWorkers")) leisure.minWorkers = floorNonNegativeQuantity(leisure.minWorkers, 0);
      leisure.functionId = ["culture", "income", "production", "defense", "storage"]
        .includes(String(leisure.functionId ?? "")) ? String(leisure.functionId) : "culture";
    } else {
      delete building.service.leisure;
    }
  } else {
    delete building.service;
  }
  if (isPlainObject(building.control)) {
    for (const key of ["generalPerWorker", "generalFlat", "unrestOnlyPerWorker", "unrestOnlyFlat", "maximum", "capacity"]) {
      building.control[key] = floorNonNegativeQuantity(building.control[key], 0);
    }
    const ceiling = building.control.ceiling === null || building.control.ceiling === "" ? NaN : Number(building.control.ceiling);
    building.control.ceiling = Number.isFinite(ceiling) ? Math.max(-1000, Math.min(0, Math.floor(ceiling))) : null;
  } else {
    delete building.control;
  }
  // Reasons are derived from current workers, QD, finance and dependencies.
  delete building.blockReasons;
  building.upkeep = toNumber(building.upkeep, 0);
  building.wageDailyCopper = floorNonNegativeQuantity(building.wageDailyCopper, 0);
  building.baseUpkeepMonthlyCopper = floorNonNegativeQuantity(building.baseUpkeepMonthlyCopper, 0);
  building.operatingUpkeepMonthlyCopper = floorNonNegativeQuantity(building.operatingUpkeepMonthlyCopper, 0);
  delete building.maintenance;
  building.notes = String(building.notes ?? "");

  if (!isPlainObject(building.religion)) building.religion = {};
  building.religion.religious = toBoolean(building.religion.religious ?? building.religious, false);
  building.religion.faith = String(building.religion.faith ?? building.religion.name ?? building.faith ?? building.religionFaith ?? "");
  building.religion.customFaith = String(building.religion.customFaith ?? building.religion.custom ?? building.religion.other ?? "");
  building.religion.notes = String(building.religion.notes ?? building.religion.description ?? "");
  if (!hadFunctionFlag.culture && building.religion.religious) building.functions.culture = true;

  if (!Array.isArray(building.materialCosts)) {
    const raw = String(building.rawMaterials ?? "").trim();
    building.materialCosts = raw ? [{ id: makeId("mat"), name: raw, qty: 0 }] : [];
  }
  building.materialCosts = ensureUniqueRowIds(building.materialCosts.map((item) => {
    const name = String(item?.name ?? item?.material ?? "Материал");
    return {
      id: String(item?.id || makeId("mat")),
      resourceId: normalizeResourceId(item?.resourceId, item?.resource, item?.resourceKey, name),
      resourceGroup: String(item?.resourceGroup ?? "").trim(),
      name,
      qty: ceilNonNegativeQuantity(item?.qty ?? item?.quantity ?? item?.count, 0)
    };
  }), "mat");

  if (!Array.isArray(building.requiredBuildingIds)) {
    const legacy = Array.isArray(building.requiredBuildings) ? building.requiredBuildings : [];
    building.requiredBuildingIds = legacy.map((item) => String(item?.id ?? item ?? "")).filter(Boolean);
  }
  building.requiredBuildingIds = building.requiredBuildingIds.map((id) => String(id ?? "").trim());
  if (!Array.isArray(building.requiredAnyBuildingIds)) building.requiredAnyBuildingIds = [];
  building.requiredAnyBuildingIds = building.requiredAnyBuildingIds.map((id) => String(id ?? "").trim());
  if (isPlainObject(building.prerequisiteModes)) {
    building.prerequisiteModes = Object.fromEntries(Object.entries(building.prerequisiteModes)
      .filter(([id, mode]) => String(id).trim() && ["construction", "service"].includes(mode))
      .map(([id, mode]) => [String(id).trim(), mode]));
  }

  if (!isPlainObject(building.requirements)) building.requirements = {};
  building.requirements.food = toNumber(building.requirements.food, 0);
  building.requirements.technology = toNumber(building.requirements.technology, 0);
  building.requirements.culture = toNumber(building.requirements.culture, 0);
  building.requirements.war = toNumber(building.requirements.war, 0);

  if (!isPlainObject(building.bonuses)) building.bonuses = {};
  building.bonuses.food = toNumber(building.bonuses.food, 0);
  building.bonuses.technology = toNumber(building.bonuses.technology, 0);
  building.bonuses.culture = toNumber(building.bonuses.culture, 0);
  building.bonuses.war = toNumber(building.bonuses.war, 0);

  building.workersMin = 0;
  building.workersMax = floorNonNegativeQuantity(building.workersMax, floorNonNegativeQuantity(building.workerProfile?.workersMax));
  const specialKind = inferBuildingSpecialKind(building);
  if (specialKind) {
    if (!isPlainObject(building.special)) building.special = {};
    building.special.kind = specialKind;
    if (!isPlainObject(building.special.data)) building.special.data = {};
  }
  if (specialKind === "fasti-shop") {
    building.workersMin = 0;
    building.workersMax = 0;
    building.labor = { version: 2, capacityQd: 0 };
    building.workerAdmissionOverrideIds = [];
    const shopId = String(building.id ?? "").trim();
    const shopName = String(building.name ?? "").trim();
    const otherBuildings = Array.isArray(options?.buildings) ? options.buildings.filter((other) => other !== building) : [];
    const sharesId = (value) => otherBuildings.some((other) => String(other?.id ?? "").trim() === value);
    const sharesName = (value) => otherBuildings.some((other) => String(other?.name ?? "").trim() === value);
    const uniqueShopId = Boolean(shopId) && !sharesId(shopId);
    const unambiguousLegacyId = uniqueShopId && !isReservedFastiAssignment(shopId) && !sharesName(shopId);
    const unambiguousLegacyName = Boolean(shopName)
      && !isReservedFastiAssignment(shopName)
      && !sharesId(shopName) && !sharesName(shopName);
    for (const person of Array.isArray(options?.people) ? options.people : []) {
      let removedAllocation = false;
      if (uniqueShopId && Array.isArray(person?.workAllocations)) {
        const before = person.workAllocations.length;
        person.workAllocations = person.workAllocations.filter((row) => String(row?.sourceId ?? "").trim() !== shopId);
        removedAllocation = person.workAllocations.length !== before;
      }
      const assigned = String(person?.workAssignment ?? "").trim();
      const matchesId = unambiguousLegacyId && assigned === shopId;
      const matchesName = unambiguousLegacyName && assigned === shopName;
      if (matchesId || matchesName) {
        person.workAssignment = "";
        if (residentActiveQd(person) > 0) {
          syncResidentLaborRole(person, { isChild: person.ageGroup === "Ре", clearServiceRole: true });
        } else {
          person.role = person.ageGroup === "Ре" ? "Ребенок" : "Свободен";
        }
      } else if (removedAllocation) {
        syncResidentLaborRole(person, { isChild: person.ageGroup === "Ре" });
      }
    }
    const shop = building.special.data;
    shop.unlockCostCopper = Math.max(1, Math.floor(toNumber(shop.unlockCostCopper, 399990)));
    shop.contributedCopper = Math.max(0, Math.min(shop.unlockCostCopper, Math.floor(toNumber(shop.contributedCopper, 0))));
    shop.unlocked = toBoolean(shop.unlocked, false) || shop.contributedCopper >= shop.unlockCostCopper;
    shop.gallery = Array.isArray(shop.gallery) ? shop.gallery.map((value) => String(value ?? "")).filter(Boolean).slice(0, 12) : [];
    shop.contributionLog = Array.isArray(shop.contributionLog) ? shop.contributionLog.slice(-100).map((entry) => ({
      id: String(entry?.id ?? makeId("fasti-log")),
      operationId: String(entry?.operationId ?? ""),
      userId: String(entry?.userId ?? ""),
      userName: String(entry?.userName ?? ""),
      amountCopper: Math.max(0, Math.floor(toNumber(entry?.amountCopper, 0))),
      at: String(entry?.at ?? "")
    })) : [];
  }
  if (isMedicalBuilding(building)) {
    const def = SPECIAL_BUILDING_KINDS.medical;
    const existingMedical = isPlainObject(building.medical) ? building.medical : {};
    building.medical = {
      ...existingMedical,
      enabled: toBoolean(existingMedical.enabled, true),
      patientsPerEfficiency: Math.max(1, toNumber(existingMedical.patientsPerEfficiency, def.patientsPerEfficiency) || def.patientsPerEfficiency),
      maxPatients: Math.max(0, toNumber(existingMedical.maxPatients ?? existingMedical.capacity, def.defaultMaxPatients) || def.defaultMaxPatients)
    };



    if (!building.workerRole) building.workerRole = def.workerRole;
  }
  delete building.workersAssigned;
  delete building.assignedWorkerIds;
  // Catalog loading must not discover new admission rules by ID/name. An
  // explicit neutral profile also prevents consumers from falling back to the
  // newer built-in profile later.
  const workerProfile = normalizeBuildingWorkerProfile(
    !hadWorkerProfile && options?.preserveTemplateMechanics ? { source: "legacy" } : building.workerProfile, building
  );
  if (workerProfile) building.workerProfile = { ...workerProfile, workersMin: 0 };
  else delete building.workerProfile;
  building.labor = normalizeBuildingLabor(building.labor, building);
  if (!Array.isArray(building.workerAdmissionOverrideIds)) building.workerAdmissionOverrideIds = [];
  building.workerAdmissionOverrideIds = [...new Set(building.workerAdmissionOverrideIds.map((id) => String(id ?? "")).filter(Boolean))];
  delete building.workerPrimaryAttribute;
  delete building.primaryWorkerAttribute;
  delete building.suitableWorkerTypes;
  delete building.workerTypeEffects;
  delete building.workerTypes;
  building.workerRole = String(building.workerRole ?? "");
  building.modifiers = String(building.modifiers ?? "");
  building.buildDifficulty = toNumber(building.buildDifficulty, 0);
  building.buildTarget = Math.max(1, toNumber(building.buildTarget, 6));
  building.buildProgress = Math.max(0, toNumber(building.buildProgress, 0));
  building.constructionStatus = String(building.constructionStatus ?? guessConstructionStatus(building.status));
  if (!["planned", "building", "paused", "damaged", "heavilyDamaged", "destroyed", "built"].includes(building.constructionStatus)) building.constructionStatus = guessConstructionStatus(building.status);
  building.battleDamage = Math.max(0, toNumber(building.battleDamage, 0));
  building.repairTarget = Math.max(0, toNumber(building.repairTarget, 0));
  building.repairProgress = Math.max(0, toNumber(building.repairProgress, 0));
  building.repairOf = String(building.repairOf ?? "");
  building.constructionCrewId = String(building.constructionCrewId ?? building.crewId ?? "");
  if (String(building.templateId || building.id) === "hiring-agency" || Object.hasOwn(building, "hiringProfile")) {
    building.hiringProfile = normalizeHiringProfile(building.hiringProfile);
  }
  normalizeBuildingOperationalState(building);
  building.production = normalizeBuildingProduction(building);
}
