import { clone, isPlainObject, makeId, toBoolean, toNumber } from "./utils.js";
import { normalizePerson } from "./normalizers/resident.js";
import { sanitizeArrivalGroupForPlayer } from "./access-guard.js";
import {
  HIRING_AGENCY_PROFILE_LABELS,
  HIRING_AGENCY_PROFILES,
  normalizeHiringProfile
} from "./hiring-profiles.js";

export {
  HIRING_AGENCY_PROFILE_LABELS,
  HIRING_AGENCY_PROFILES,
  normalizeHiringProfile,
  sanitizeArrivalGroupForPlayer
};

export const ARRIVAL_GROUP_STATUSES = Object.freeze(["draft", "open", "accepted", "rejected", "expired"]);
export const ARRIVAL_GROUP_SOURCES = Object.freeze(["reputation", "hiring-agency", "ship", "gm"]);
export const ARRIVAL_GROUP_KINDS = Object.freeze(["solo", "family", "party"]);
export const ARRIVAL_VOTE_CHOICES = Object.freeze(["accept", "reject", "abstain"]);

export const MAX_ARRIVAL_GROUPS = 40;
export const MAX_ARRIVAL_ARCHIVE = 40;
export const MAX_ARRIVAL_MEMBERS_PER_GROUP = 6;

const STATUS_SET = new Set(ARRIVAL_GROUP_STATUSES);
const SOURCE_SET = new Set(ARRIVAL_GROUP_SOURCES);
const KIND_SET = new Set(ARRIVAL_GROUP_KINDS);
const VOTE_SET = new Set(ARRIVAL_VOTE_CHOICES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function text(value, maxLength = 200) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim().slice(0, maxLength);
}

function whole(value, fallback = 0, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Math.floor(toNumber(value, fallback));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, parsed));
}

function normalizeVotes(rawVotes) {
  const votes = {};
  if (!isPlainObject(rawVotes)) return votes;
  let count = 0;
  for (const [rawUserId, entry] of Object.entries(rawVotes)) {
    const userId = text(rawUserId, 128);
    if (!userId || FORBIDDEN_KEYS.has(userId)) continue;
    const choice = isPlainObject(entry) ? text(entry.choice, 32) : text(entry, 32);
    if (!VOTE_SET.has(choice)) continue;
    const at = isPlainObject(entry) ? text(entry.at, 64) : "";
    votes[userId] = { choice, at };
    count += 1;
    if (count >= 64) break;
  }
  return votes;
}

function normalizeRollMeta(raw) {
  if (!isPlainObject(raw)) return null;
  const upgraded = ["family", "specialist"].includes(String(raw.upgraded ?? "")) ? String(raw.upgraded) : "";
  return {
    successIndex: whole(raw.successIndex, 1, 1, 100),
    d100: raw.d100 === null || raw.d100 === undefined ? null : whole(raw.d100, 1, 1, 100),
    rawChance: Math.max(-100, Math.min(200, Math.trunc(toNumber(raw.rawChance, 66)))),
    effectiveChance: whole(raw.effectiveChance, 66, 0, 100),
    excessChance: whole(raw.excessChance, 0, 0, 100),
    bonusRoll: raw.bonusRoll === null || raw.bonusRoll === undefined ? null : whole(raw.bonusRoll, 1, 1, 100),
    upgraded
  };
}

export function normalizeArrivalMember(raw) {
  const member = isPlainObject(raw) ? clone(raw) : {};
  normalizePerson(member);
  member.visibility = "public";
  if (!member.role) member.role = member.ageGroup === "Ре" ? "Ребенок" : "Свободен";
  member.workAssignment = "";
  member.workAllocations = [];
  member.home = "";
  member.dead = false;
  return member;
}

export function normalizeArrivalGroup(raw, { archive = false } = {}) {
  if (!isPlainObject(raw)) return null;
  const rawMembers = Array.isArray(raw.members) ? raw.members : [];
  const seenMemberIds = new Set();
  const members = rawMembers
    .filter((entry) => isPlainObject(entry))
    .slice(0, MAX_ARRIVAL_MEMBERS_PER_GROUP)
    .map((entry) => {
      const normalized = normalizeArrivalMember(entry);
      while (seenMemberIds.has(normalized.id)) normalized.id = makeId("person");
      seenMemberIds.add(normalized.id);
      return normalized;
    });
  if (!members.length) return null;

  const source = SOURCE_SET.has(String(raw.source ?? "")) ? String(raw.source) : "reputation";
  const rawKind = KIND_SET.has(String(raw.kind ?? "")) ? String(raw.kind) : (members.length > 1 ? "party" : "solo");
  const kind = members.length === 1 ? "solo" : (rawKind === "solo" ? "party" : rawKind);
  let status = STATUS_SET.has(String(raw.status ?? "")) ? String(raw.status) : (archive ? "expired" : "draft");
  if (archive && !["accepted", "rejected", "expired"].includes(status)) status = "expired";

  const defaultTitle = members.length === 1
    ? (members[0].name || "Прибывший житель")
    : (kind === "family" ? `Семья (${members.length} чел.)` : `Группа прибывших (${members.length} чел.)`);

  return {
    id: text(raw.id, 128) || makeId("arr", 16),
    source,
    sourceLabel: text(raw.sourceLabel, 160),
    kind,
    indivisible: members.length > 1 ? toBoolean(raw.indivisible, true) : false,
    title: text(raw.title, 160) || defaultTitle,
    publicHook: text(raw.publicHook, 1000),
    gmSecret: text(raw.gmSecret, 1000),
    housingNote: text(raw.housingNote, 300),
    status,
    createdAtQd: whole(raw.createdAtQd, 0),
    expiresAtQd: whole(raw.expiresAtQd, 0),
    periodKey: text(raw.periodKey, 80),
    createdAt: text(raw.createdAt, 64),
    publishedAt: text(raw.publishedAt, 64),
    decidedAt: text(raw.decidedAt, 64),
    decidedBy: text(raw.decidedBy, 128),
    decisionNote: text(raw.decisionNote, 400),
    rollMeta: normalizeRollMeta(raw.rollMeta),
    members,
    votes: normalizeVotes(raw.votes)
  };
}

export function normalizeArrivalsList(rows = []) {
  const source = Array.isArray(rows) ? rows : [];
  const seen = new Set();
  const normalized = [];
  for (const row of source) {
    const group = normalizeArrivalGroup(row, { archive: false });
    if (!group || seen.has(group.id)) continue;
    seen.add(group.id);
    normalized.push(group);
  }
  return normalized.slice(-MAX_ARRIVAL_GROUPS);
}

export function normalizeArrivalArchive(rows = []) {
  const source = Array.isArray(rows) ? rows : [];
  const seen = new Set();
  const normalized = [];
  for (const row of source) {
    const group = normalizeArrivalGroup(row, { archive: true });
    if (!group || seen.has(group.id)) continue;
    seen.add(group.id);
    normalized.push(group);
  }
  return normalized.slice(-MAX_ARRIVAL_ARCHIVE);
}

export function summarizeArrivalVotes(group = {}) {
  const votes = isPlainObject(group?.votes) ? group.votes : {};
  let accept = 0;
  let reject = 0;
  let abstain = 0;
  const voters = [];
  for (const [userId, entry] of Object.entries(votes)) {
    const choice = isPlainObject(entry) ? entry.choice : entry;
    if (!VOTE_SET.has(choice)) continue;
    if (choice === "accept") accept += 1;
    else if (choice === "reject") reject += 1;
    else abstain += 1;
    voters.push({ userId, choice, at: isPlainObject(entry) ? String(entry.at ?? "") : "" });
  }
  return { accept, reject, abstain, total: voters.length, voters };
}

export function projectArrivalsForUser(holding, user = globalThis.game?.user) {
  if (!holding || typeof holding !== "object") {
    return { groups: [], archive: [], openCount: 0, draftCount: 0 };
  }
  const isGM = Boolean(user?.isGM);
  if (!isGM && holding.visibility === "gm") {
    return { groups: [], archive: [], openCount: 0, draftCount: 0 };
  }
  const rawGroups = Array.isArray(holding.people?.arrivals) ? holding.people.arrivals : [];
  if (isGM) {
    const groups = rawGroups.map((group) => ({ ...clone(group), voteSummary: summarizeArrivalVotes(group) }));
    const archive = Array.isArray(holding.people?.arrivalArchive) ? clone(holding.people.arrivalArchive) : [];
    return {
      groups,
      archive,
      openCount: groups.filter((group) => group.status === "open").length,
      draftCount: groups.filter((group) => group.status === "draft").length
    };
  }
  const groups = rawGroups
    .map((group) => sanitizeArrivalGroupForPlayer(group))
    .filter(Boolean)
    .map((group) => ({ ...group, voteSummary: summarizeArrivalVotes(group) }));
  return {
    groups,
    archive: [],
    openCount: groups.length,
    draftCount: 0
  };
}
