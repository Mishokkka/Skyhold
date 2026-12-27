import { clone, makeId, toNumber } from "../../data/utils.js";
import { isResidentInPopulation } from "../../data/resident-presence.js";
import { buildingOperationalState } from "../../core/building-state.js";
import { normalizeEventRegionOptions } from "../../data/random-events.js";
import { combineArrivalWeights, resolveHoldingCountryContext, sampleFamilyDemographics } from "../demographics/resolver.js";
import { generateResidents, weightedPick } from "../../generators/resident-generator.js";
import {
  HIRING_AGENCY_PROFILE_LABELS,
  MAX_ARRIVAL_ARCHIVE,
  MAX_ARRIVAL_GROUPS,
  MAX_ARRIVAL_MEMBERS_PER_GROUP,
  normalizeArrivalGroup,
  normalizeArrivalMember,
  normalizeHiringProfile
} from "../../data/arrivals-state.js";

export const ARRIVAL_BASE_CHANCE = 66;
export const ARRIVAL_MORALE_STEP_CHANCE = 2;
export const ARRIVAL_NO_BEDS_PENALTY = 30;
export const ARRIVAL_DEFAULT_TTL_QD = 40;
export const MAX_REPUTATION_GROUPS_PER_PERIOD = 3;

const MORALE_MIN = -30;
const MORALE_MAX = 30;

function whole(value, fallback = 0) {
  const parsed = Math.floor(toNumber(value, fallback));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function rollPercent(random) {
  return Math.floor(random() * 100) + 1;
}

/**
 * Compute residential bed capacity and vacancy across active operational buildings.
 * Matches assignResidentsToFreeHousing by counting in-population living residents.
 */
export function holdingHousingAvailability(holding = {}) {
  const buildings = Array.isArray(holding?.buildings?.list) ? holding.buildings.list : [];
  const mothballed = holding?.finance?.buildingStates ?? {};
  let totalBeds = 0;
  for (const building of buildings) {
    if (!building || building.visibility === "gm") continue;
    const state = buildingOperationalState(building);
    if (!state.operational) continue;
    if (mothballed?.[String(building.id ?? "")]?.mothballed) continue;
    const capacity = Math.max(0, whole(building?.housing?.capacity, 0));
    if (capacity > 0) totalBeds += capacity;
  }
  const people = Array.isArray(holding?.people?.list) ? holding.people.list : [];
  const occupiedBeds = people.filter((person) => person && person.visibility !== "gm" && isResidentInPopulation(person, holding)).length;
  return {
    totalBeds,
    occupiedBeds,
    freeBeds: totalBeds - occupiedBeds
  };
}

/**
 * Determine whether natural reputation arrivals can reach this holding.
 * Simple worlds without a configured route graph stay open; worlds with a route graph require
 * at least one route link for the holding's region unless the GM allows arrivals without routes.
 */
export function holdingHasOpenArrivalRoute(holding = {}, regionOptions = []) {
  if (holding?.gm?.arrivalsIsolated === true) {
    return { open: false, reason: "Поселение изолировано настройкой ГМа." };
  }
  if (holding?.gm?.arrivalsAllowWithoutRoutes === true) {
    return { open: true, reason: "" };
  }
  const regions = Array.isArray(regionOptions) ? regionOptions : [];
  const linksOf = (region) => region?.marketLinks ?? region?.links ?? [];
  if (!regions.some((region) => linksOf(region).length)) return { open: true, reason: "" };
  const key = (value) => String(value ?? "").trim().toLowerCase();
  const regionId = key(holding?.overview?.region);
  const current = regions.find((region) => [region.value, region.label, ...(region.aliases ?? [])]
    .some((value) => key(value) === regionId));
  if (!regionId || !current) return { open: true, reason: "" };
  const connects = (from, to) => linksOf(from).some((link) =>
    key(typeof link === "string" ? link : link?.regionId ?? link?.to ?? link?.targetId) === key(to.value));
  if (regions.some((other) => other.value && other.value !== current.value
    && (connects(current, other) || connects(other, current)))) return { open: true, reason: "" };
  return { open: false, reason: "У региона поселения нет открытых маршрутов: самотёк отключён." };
}

/**
 * Pure formula for one Reputation 6 arrival roll:
 *   rawChance = 66 + 2 * clamp(morale, -30, 30) - (freeBeds <= 0 ? 30 : 0)
 * Excess above 100% converts into a bonus roll for a family group or specialist upgrade.
 */
export function computeArrivalChance({ morale = 0, freeBeds = 1, routeOpen = true } = {}) {
  const clampedMorale = Math.max(MORALE_MIN, Math.min(MORALE_MAX, Math.trunc(toNumber(morale, 0))));
  if (!routeOpen) {
    return {
      blocked: true,
      morale: clampedMorale,
      freeBeds: whole(freeBeds, 0),
      noBedsPenalty: 0,
      rawChance: 0,
      effectiveChance: 0,
      excessChance: 0
    };
  }
  const beds = whole(freeBeds, 0);
  const noBedsPenalty = beds <= 0 ? ARRIVAL_NO_BEDS_PENALTY : 0;
  const rawChance = ARRIVAL_BASE_CHANCE + (ARRIVAL_MORALE_STEP_CHANCE * clampedMorale) - noBedsPenalty;
  return {
    blocked: false,
    morale: clampedMorale,
    freeBeds: beds,
    noBedsPenalty,
    rawChance,
    effectiveChance: Math.max(0, Math.min(100, rawChance)),
    excessChance: Math.max(0, rawChance - 100)
  };
}

function extractSurname(name = "") {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : "";
}

function applySharedFamilySurname(members = []) {
  if (members.length < 2) return "";
  const surname = extractSurname(members[0]?.name);
  if (!surname) return "";
  for (let i = 1; i < members.length; i += 1) {
    const parts = String(members[i]?.name ?? "").trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      members[i].name = `${parts[0]} ${surname}`;
    } else if (parts.length === 1) {
      members[i].name = `${parts[0]} ${surname}`;
    }
  }
  return surname;
}

function explicitCountryArrivalWeights(countryArrivals) {
  const raw = countryArrivals?.arrivalWeights;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const hasPositive = Object.values(raw).some((value) => Number.isFinite(Number(value)) && Number(value) > 0);
  return hasPositive ? raw : null;
}

function familyWeightsForCountry(morale, countryArrivals) {
  if (!explicitCountryArrivalWeights(countryArrivals)) return null;
  const { settlers, refugees } = combineArrivalWeights({ countryArrivals, morale });
  return { settlers, refugees };
}

function profileForMorale(morale, upgraded, random, countryArrivals) {
  if (upgraded === "specialist") {
    return { arrival: "specialists", ageMode: "adults", traitMode: morale >= 15 ? "soft" : "normal" };
  }
  if (upgraded === "family") {
    const familyWeights = familyWeightsForCountry(morale, countryArrivals);
    const arrival = familyWeights
      ? weightedPick(familyWeights, random)
      : (morale < 0 ? "refugees" : "settlers");
    return { arrival, ageMode: "families", traitMode: morale >= 15 ? "soft" : "normal" };
  }
  if (explicitCountryArrivalWeights(countryArrivals)) {
    const arrival = weightedPick(combineArrivalWeights({ countryArrivals, morale }), random);
    return { arrival, ageMode: "normal", traitMode: morale <= -15 ? "danger" : morale >= 15 ? "soft" : "normal" };
  }
  if (morale < 0) {
    return { arrival: "refugees", ageMode: "normal", traitMode: morale <= -15 ? "danger" : "normal" };
  }
  if (morale >= 15) {
    return { arrival: random() < 0.35 ? "workers" : "settlers", ageMode: "normal", traitMode: "soft" };
  }
  return { arrival: random() < 0.45 ? "workers" : "settlers", ageMode: "normal", traitMode: "normal" };
}

function buildPublicHook({ kind, members, upgraded, morale }) {
  const backgrounds = [...new Set(members.map((m) => String(m.background ?? "").trim()).filter(Boolean))].slice(0, 3);
  const bgText = backgrounds.length ? ` (${backgrounds.join(", ")})` : "";
  if (kind === "family") {
    return `Прибыли вместе и хотят остаться семьёй${bgText}.`;
  }
  if (kind === "party") {
    return `Прибыли одной артелью и просят принять их вместе${bgText}.`;
  }
  if (upgraded === "specialist") {
    return `Опытный специалист, привлечённый славой и условиями поселения${bgText}.`;
  }
  if (morale < 0) {
    return `Ищет пристанище несмотря на слухи о трудных временах${bgText}.`;
  }
  return `Услышал о поселении и ищет работу и кров${bgText}.`;
}

function groupTitleFor(kind, members, surname = "") {
  if (members.length === 1) {
    const solo = members[0];
    return solo.background ? `${solo.name || "Прибывший"} · ${solo.background}` : (solo.name || "Прибывший житель");
  }
  if (kind === "family") {
    return surname ? `Семья ${surname} (${members.length} чел.)` : `Семья переселенцев (${members.length} чел.)`;
  }
  return `Артель переселенцев (${members.length} чел.)`;
}

function buildHousingNote(memberCount, freeBeds) {
  if (freeBeds >= memberCount) return "";
  if (freeBeds <= 0) {
    return `Свободных мест жилья нет (нужно: ${memberCount}). При принятии поселению понадобится жильё.`;
  }
  return `Свободно мест жилья: ${freeBeds}, нужно: ${memberCount}. Не всем хватит коек.`;
}

/**
 * Roll Reputation arrival outcomes for all 6s rolled in a tenday (or manual GM check)
 * and generate draft candidate groups (solo, indivisible family, or merged party).
 */
export function rollReputationArrivals(holding = {}, {
  successes = 0,
  morale = 0,
  regionOptions = [],
  currentQd = 0,
  periodKey = "",
  ttlQd = ARRIVAL_DEFAULT_TTL_QD,
  createdAt = new Date().toISOString(),
  data = null,
  isGM = false,
  random = Math.random,
  d100 = null,
  generateMembers = null
} = {}) {
  const count = Math.max(0, whole(successes, 0));
  const housing = holdingHousingAvailability(holding);
  if (!regionOptions?.length && data?.catalog?.eventRegions) regionOptions = normalizeEventRegionOptions(data.catalog.eventRegions);
  const route = holdingHasOpenArrivalRoute(holding, regionOptions);
  const odds = computeArrivalChance({ morale, freeBeds: housing.freeBeds, routeOpen: route.open });
  const roll100 = typeof d100 === "function" ? d100 : () => rollPercent(random);
  const localCountry = data ? resolveHoldingCountryContext({ data, holding, isGM }).localCountry : null;
  const makeMembers = typeof generateMembers === "function" ? generateMembers : generateResidents;

  const outcomes = [];
  const rawGroups = [];
  for (let index = 1; index <= count; index += 1) {
    if (odds.blocked || odds.effectiveChance <= 0) {
      outcomes.push({
        index,
        arrived: false,
        arrivalRoll: null,
        rawChance: odds.rawChance,
        effectiveChance: odds.effectiveChance,
        excessChance: odds.excessChance,
        bonusRoll: null,
        upgraded: "",
        blockedReason: odds.blocked ? route.reason : "Шанс прихода снижен до 0%."
      });
      continue;
    }

    const guaranteed = odds.effectiveChance >= 100;
    const roll = guaranteed ? null : roll100();
    const arrived = guaranteed || roll <= odds.effectiveChance;
    let bonusRoll = null;
    let upgraded = "";
    if (arrived && odds.excessChance > 0) {
      bonusRoll = roll100();
      if (bonusRoll <= odds.excessChance) {
        upgraded = random() < 0.5 ? "family" : "specialist";
      }
    }

    if (!arrived) {
      outcomes.push({
        index,
        arrived: false,
        arrivalRoll: roll,
        rawChance: odds.rawChance,
        effectiveChance: odds.effectiveChance,
        excessChance: odds.excessChance,
        bonusRoll: null,
        upgraded: "",
        blockedReason: ""
      });
      continue;
    }

    if (upgraded === "family") {
      const familyWeights = familyWeightsForCountry(odds.morale, localCountry?.arrivals);
      if (familyWeights && !(familyWeights.settlers > 0 || familyWeights.refugees > 0)) {
        upgraded = "";
      }
    }

    const profile = profileForMorale(odds.morale, upgraded, random, localCountry?.arrivals);
    const quantity = upgraded === "family" ? (random() < 0.55 ? 2 : 3) : 1;
    const family = upgraded === "family";
    const demographics = family && data ? sampleFamilyDemographics({ data, holding, isGM, random }) : null;
    const generated = (makeMembers({ holding, quantity, ...profile, data, isGM, random, family, demographics }) ?? [])
      .slice(0, MAX_ARRIVAL_MEMBERS_PER_GROUP)
      .map((entry) => normalizeArrivalMember(entry));
    if (!generated.length) {
      outcomes.push({
        index,
        arrived: false,
        arrivalRoll: roll,
        rawChance: odds.rawChance,
        effectiveChance: odds.effectiveChance,
        excessChance: odds.excessChance,
        bonusRoll,
        upgraded,
        blockedReason: ""
      });
      continue;
    }
    const kind = upgraded === "family" && generated.length > 1 ? "family" : "solo";
    const surname = kind === "family" ? applySharedFamilySurname(generated) : "";
    rawGroups.push({
      index,
      successIndices: [index],
      kind,
      surname,
      upgraded,
      rollMeta: {
        successIndex: index,
        d100: roll,
        rawChance: odds.rawChance,
        effectiveChance: odds.effectiveChance,
        excessChance: odds.excessChance,
        bonusRoll,
        upgraded
      },
      members: generated
    });
    outcomes.push({
      index,
      arrived: true,
      arrivalRoll: roll,
      rawChance: odds.rawChance,
      effectiveChance: odds.effectiveChance,
      excessChance: odds.excessChance,
      bonusRoll,
      upgraded,
      blockedReason: ""
    });
  }

  // Anti-fatigue consolidation: keep at most MAX_REPUTATION_GROUPS_PER_PERIOD group cards per roll.
  // Upgraded families/specialists get card slots first; ordinary solos fill remaining card slots
  // individually and ONLY excess solos beyond the 3-card budget merge into ordinary parties (<= 3).
  const ordinary = (item) => item.kind === "solo" && item.upgraded !== "specialist";
  const priorityItems = rawGroups.filter((item) => !ordinary(item));
  const soloItems = rawGroups.filter(ordinary);
  const consolidated = [];
  const overflowIndices = new Set();

  for (const item of priorityItems) {
    if (consolidated.length < MAX_REPUTATION_GROUPS_PER_PERIOD) consolidated.push(item);
    else for (const idx of item.successIndices) overflowIndices.add(idx);
  }

  const soloTargets = [];
  for (const item of soloItems) {
    if (consolidated.length < MAX_REPUTATION_GROUPS_PER_PERIOD) {
      consolidated.push(item);
      soloTargets.push(item);
      continue;
    }
    const mergeTarget = soloTargets.find((target) => target.members.length + item.members.length <= 3);
    if (mergeTarget) {
      mergeTarget.members.push(...item.members);
      mergeTarget.successIndices.push(...item.successIndices);
      if (mergeTarget.kind === "solo") mergeTarget.kind = "party";
    } else {
      for (const idx of item.successIndices) overflowIndices.add(idx);
    }
  }

  const nowQd = Math.max(0, whole(currentQd, 0));
  const expiresAtQd = ttlQd > 0 ? nowQd + whole(ttlQd, ARRIVAL_DEFAULT_TTL_QD) : 0;
  const groupIdBySuccess = new Map();
  const groups = consolidated.map((item) => {
    const id = makeId("arr", 16);
    const labelSuffix = item.successIndices.length > 1
      ? `успехи ${item.successIndices.map((idx) => `#${idx}`).join(", ")}`
      : `успех #${item.index}`;
    const group = normalizeArrivalGroup({
      id,
      source: "reputation",
      sourceLabel: `Слухи (Репутация, ${labelSuffix})`,
      kind: item.kind,
      indivisible: item.members.length > 1,
      title: groupTitleFor(item.kind, item.members, item.surname),
      publicHook: buildPublicHook({ kind: item.kind, members: item.members, upgraded: item.upgraded, morale: odds.morale }),
      gmSecret: "",
      housingNote: buildHousingNote(item.members.length, housing.freeBeds),
      status: "draft",
      createdAtQd: nowQd,
      expiresAtQd,
      periodKey,
      createdAt,
      rollMeta: item.rollMeta,
      members: item.members,
      votes: {}
    });
    if (group) {
      for (const idx of item.successIndices) groupIdBySuccess.set(idx, group.id);
    }
    return group;
  }).filter(Boolean);

  // Attach resulting groupId back to outcomes; mark overflowed items consistently as not arrived.
  for (const outcome of outcomes) {
    if (!outcome.arrived) continue;
    if (overflowIndices.has(outcome.index) || !groupIdBySuccess.has(outcome.index)) {
      outcome.arrived = false;
      outcome.groupId = "";
      outcome.blockedReason = "Достигнут предел заявок прибывших за десятник.";
      continue;
    }
    outcome.groupId = groupIdBySuccess.get(outcome.index);
  }

  return {
    odds,
    housing,
    route,
    outcomes,
    groups
  };
}

/**
 * Expire pending draft/open arrival groups whose expiresAtQd has passed,
 * archiving them into holding.people.arrivalArchive.
 */
export function expireStaleArrivals(holding, currentQd, { at = new Date().toISOString() } = {}) {
  if (!holding?.people || !Array.isArray(holding.people.arrivals)) {
    return { expiredGroups: [], openExpiredCount: 0 };
  }
  const nowQd = Math.max(0, whole(currentQd, 0));
  const remaining = [];
  const expiredGroups = [];
  let openExpiredCount = 0;
  for (const group of holding.people.arrivals) {
    if (!group) continue;
    const active = group.status === "draft" || group.status === "open";
    const expiresAt = Math.max(0, whole(group.expiresAtQd, 0));
    if (active && expiresAt > 0 && nowQd >= expiresAt) {
      if (group.status === "open") openExpiredCount += 1;
      const archived = normalizeArrivalGroup({
        ...clone(group),
        status: "expired",
        decidedAt: at,
        decisionNote: group.decisionNote || "Не дождались решения и покинули поселение."
      }, { archive: true });
      if (archived) expiredGroups.push(archived);
    } else {
      remaining.push(group);
    }
  }
  if (expiredGroups.length) {
    holding.people.arrivals = remaining.slice(-MAX_ARRIVAL_GROUPS);
    const archive = Array.isArray(holding.people.arrivalArchive) ? holding.people.arrivalArchive : [];
    holding.people.arrivalArchive = [...archive, ...expiredGroups].slice(-MAX_ARRIVAL_ARCHIVE);
  }
  return { expiredGroups, openExpiredCount };
}

/**
 * Append newly generated arrival groups onto holding.people.arrivals without duplicating IDs
 * and without silently evicting existing pending groups when the queue is full.
 * Returns { added, droppedIds } so callers can update outcomes and warn the GM cleanly.
 */
export function appendArrivalGroups(holding, groups = []) {
  if (!holding || !Array.isArray(groups) || !groups.length) return { added: [], droppedIds: [] };
  holding.people ??= { notes: "", list: [], arrivals: [], arrivalArchive: [] };
  if (!Array.isArray(holding.people.arrivals)) holding.people.arrivals = [];
  const existing = new Set(holding.people.arrivals.map((group) => String(group?.id ?? "")));
  const added = [];
  const droppedIds = [];
  for (const raw of groups) {
    const group = normalizeArrivalGroup(raw);
    if (!group || existing.has(group.id)) continue;
    if (holding.people.arrivals.length >= MAX_ARRIVAL_GROUPS) {
      droppedIds.push(group.id);
      continue;
    }
    existing.add(group.id);
    holding.people.arrivals.push(group);
    added.push(group);
  }
  return { added, droppedIds };
}

const HIRING_WEIGHTS = { workers: 45, settlers: 35, specialists: 20, crew: 10, refugees: 0 };

function hiringIntersectionWeights(countryArrivals) {
  const raw = explicitCountryArrivalWeights(countryArrivals);
  if (!raw) return null;
  const intersection = Object.fromEntries(Object.entries(HIRING_WEIGHTS).map(([key, base]) => {
    const weight = Number(raw[key]);
    return [key, base * (Number.isFinite(weight) && weight > 0 ? weight : 0)];
  }));
  return intersection;
}

function hiringProfileGeneratorConfig(profile, random, countryArrivals) {
  if (profile === "any") {
    const intersection = hiringIntersectionWeights(countryArrivals);
    if (intersection) {
      const picked = weightedPick(intersection, random);
      if (!picked) return null;
      profile = picked;
    }
  }
  if (profile === "workers") return { arrival: "workers", ageMode: "adults", traitMode: "normal" };
  if (profile === "settlers") return { arrival: "settlers", ageMode: "normal", traitMode: "normal" };
  if (profile === "specialists") return { arrival: "specialists", ageMode: "adults", traitMode: "soft" };
  if (profile === "crew") return { arrival: "crew", ageMode: "adults", traitMode: "normal" };
  const roll = random();
  const arrival = roll < 0.45 ? "workers" : (roll < 0.8 ? "settlers" : "specialists");
  return { arrival, ageMode: arrival === "specialists" ? "adults" : "normal", traitMode: arrival === "specialists" ? "soft" : "normal" };
}

/**
 * Generate 1-2 targeted monthly draft arrival groups from a working Hiring Agency.
 * Strictly idempotent per (agency.id, monthIndex) across active queue and archive,
 * and never inserts residents directly into holding.people.list.
 */
export function generateHiringAgencyArrivals(holding = {}, agency = {}, {
  monthIndex = 1,
  periodKey = "",
  currentQd = 0,
  ttlQd = ARRIVAL_DEFAULT_TTL_QD,
  createdAt = new Date().toISOString(),
  data = null,
  isGM = false,
  random = Math.random,
  generateMembers = null
} = {}) {
  const profile = normalizeHiringProfile(agency?.hiringProfile);
  const profileLabel = HIRING_AGENCY_PROFILE_LABELS[profile] ?? HIRING_AGENCY_PROFILE_LABELS.any;
  const agencyId = String(agency?.id ?? "hiring-agency").trim() || "hiring-agency";
  const safeAgencyId = agencyId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "agency";
  const agencyName = String(agency?.name ?? "").trim() || "Агентство Найма";
  const month = Math.max(1, whole(monthIndex, 1));
  const idPrefix = `hiring:${safeAgencyId}:m${month}:`;
  const housing = holdingHousingAvailability(holding);

  const existing = [
    ...(Array.isArray(holding?.people?.arrivals) ? holding.people.arrivals : []),
    ...(Array.isArray(holding?.people?.arrivalArchive) ? holding.people.arrivalArchive : [])
  ];
  if (existing.some((group) => String(group?.id ?? "").startsWith(idPrefix))) {
    return { profile, profileLabel, housing, groups: [], skippedDuplicate: true };
  }

  const localCountry = data ? resolveHoldingCountryContext({ data, holding, isGM }).localCountry : null;
  if (profile === "any") {
    const intersection = hiringIntersectionWeights(localCountry?.arrivals);
    if (intersection && !Object.values(intersection).some((weight) => weight > 0)) {
      return { profile, profileLabel, housing, groups: [], skippedDuplicate: false, emptyRegionPool: true };
    }
  }
  const makeMembers = typeof generateMembers === "function" ? generateMembers : generateResidents;
  const groupCount = random() < 0.45 ? 2 : 1;
  const nowQd = Math.max(0, whole(currentQd, 0));
  const expiresAtQd = ttlQd > 0 ? nowQd + whole(ttlQd, ARRIVAL_DEFAULT_TTL_QD) : 0;
  const groups = [];

  for (let index = 1; index <= groupCount; index += 1) {
    const config = hiringProfileGeneratorConfig(profile, random, localCountry?.arrivals);
    if (!config) continue;
    const isFamily = profile === "settlers" && random() < 0.25;
    const quantity = isFamily ? 2 : 1;
    const generated = (makeMembers({
      holding, data, isGM, random,
      family: isFamily,
      demographics: isFamily && data ? sampleFamilyDemographics({ data, holding, isGM, random }) : null,
      quantity,
      arrival: config.arrival,
      ageMode: isFamily ? "families" : config.ageMode,
      traitMode: config.traitMode
    }) ?? []).slice(0, MAX_ARRIVAL_MEMBERS_PER_GROUP).map((entry) => normalizeArrivalMember(entry));
    if (!generated.length) continue;

    const kind = isFamily && generated.length > 1 ? "family" : (generated.length > 1 ? "party" : "solo");
    const surname = kind === "family" ? applySharedFamilySurname(generated) : "";
    const backgrounds = [...new Set(generated.map((member) => String(member.background ?? "").trim()).filter(Boolean))].slice(0, 3);
    const bgText = backgrounds.length ? ` (${backgrounds.join(", ")})` : "";
    const hidden = agency?.visibility === "gm";
    const sourceLabel = `${agencyName} · ${profileLabel}`;
    const publicHook = hidden ? "Заявка на частный наём." : kind === "family"
      ? `Семья подобрана через ${agencyName} по профилю «${profileLabel}»${bgText}.`
      : `Кандидат подобран через ${agencyName} по профилю «${profileLabel}»${bgText}.`;

    const group = normalizeArrivalGroup({
      id: `${idPrefix}${index}`,
      source: "hiring-agency",
      sourceLabel: hidden ? "Частный наём" : sourceLabel,
      kind,
      indivisible: generated.length > 1,
      title: groupTitleFor(kind, generated, surname),
      publicHook,
      gmSecret: hidden ? sourceLabel : "",
      housingNote: buildHousingNote(generated.length, housing.freeBeds),
      status: "draft",
      createdAtQd: nowQd,
      expiresAtQd,
      periodKey: String(periodKey ?? "").trim(),
      createdAt,
      members: generated,
      votes: {}
    });
    if (group) groups.push(group);
  }

  return { profile, profileLabel, housing, groups, skippedDuplicate: false };
}
