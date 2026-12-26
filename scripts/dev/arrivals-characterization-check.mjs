import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { mergeHoldingDefaults, normalizeSkyholdData } from "../data/normalizers.js";
import { projectArrivalsForUser } from "../data/arrivals-state.js";
import { readableHeaderHolding, readableWorkHolding } from "../data/access-guard.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";
import { createArrivalsSocketApi } from "../data/arrivals-socket.js";
import { populationReputationBonus } from "../engines/settlement/reputation.js";
import {
  appendArrivalGroups,
  computeArrivalChance,
  expireStaleArrivals,
  holdingHasOpenArrivalRoute,
  holdingHousingAvailability,
  MAX_REPUTATION_GROUPS_PER_PERIOD,
  rollReputationArrivals
} from "../engines/arrivals/engine.js";
import { executeArrivalOperation } from "../apps/arrival-operation-executor.js";
import { prepareTendayRandomEvents } from "../apps/domains/events/gm-events.js";
import { BuildingProductionDomain } from "../apps/domains/building/production-domain.js";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFakeMember(name, background = "крестьянин", extra = {}) {
  return {
    id: `gen-${name.toLowerCase().replace(/[^a-zа-я0-9]+/gi, "-")}`,
    name,
    sex: "М",
    race: "Человек",
    age: 26,
    ageGroup: "Вз",
    background,
    ...extra
  };
}

function makeStore(initialData) {
  let state = normalizeSkyholdData(clone(initialData));
  const SKIP = Symbol("skip");
  return {
    get: () => state,
    skipTransaction: (value) => ({ [SKIP]: true, value }),
    async updateHolding(holdingId, updater) {
      const draft = clone(state);
      const holding = draft.holdings.find((row) => row.id === holdingId);
      if (!holding) return null;
      const out = await updater(holding, draft);
      if (out && out[SKIP]) return out.value;
      draft.meta.revision = Number(draft.meta.revision || 0) + 1;
      state = normalizeSkyholdData(draft);
      return out;
    }
  };
}

export async function checkArrivalsCharacterization() {
  // 1. Pure formula: 66% + 2*morale - 30% (if no free beds); excess > 100% triggers bonus roll.
  assert.deepEqual(computeArrivalChance({ morale: 0, freeBeds: 5, routeOpen: true }), {
    blocked: false, morale: 0, freeBeds: 5, noBedsPenalty: 0, rawChance: 66, effectiveChance: 66, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: 30, freeBeds: 5, routeOpen: true }), {
    blocked: false, morale: 30, freeBeds: 5, noBedsPenalty: 0, rawChance: 126, effectiveChance: 100, excessChance: 26
  });
  assert.deepEqual(computeArrivalChance({ morale: -30, freeBeds: 5, routeOpen: true }), {
    blocked: false, morale: -30, freeBeds: 5, noBedsPenalty: 0, rawChance: 6, effectiveChance: 6, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: 0, freeBeds: 0, routeOpen: true }), {
    blocked: false, morale: 0, freeBeds: 0, noBedsPenalty: 30, rawChance: 36, effectiveChance: 36, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: -30, freeBeds: 0, routeOpen: true }), {
    blocked: false, morale: -30, freeBeds: 0, noBedsPenalty: 30, rawChance: -24, effectiveChance: 0, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: 30, freeBeds: 10, routeOpen: false }), {
    blocked: true, morale: 30, freeBeds: 10, noBedsPenalty: 0, rawChance: 0, effectiveChance: 0, excessChance: 0
  });

  // 2. Housing availability & route connectivity checks.
  const holding = mergeHoldingDefaults({
    id: "hold-1",
    name: "Лапута",
    visibility: "public",
    overview: { region: "laputa-sky" },
    buildings: {
      list: [
        { id: "house-1", name: "Дом 1", constructionStatus: "built", lifecycle: "active", condition: "intact", housing: { capacity: 10 } },
        { id: "house-moth", name: "Законсервирован", constructionStatus: "built", lifecycle: "active", condition: "intact", housing: { capacity: 20 } },
        { id: "house-ruin", name: "Руины", constructionStatus: "built", lifecycle: "active", condition: "destroyed", housing: { capacity: 20 } }
      ]
    },
    finance: { buildingStates: { "house-moth": { mothballed: true } } },
    people: {
      list: [
        { id: "p1", name: "Алёша", dead: false },
        { id: "p2", name: "Борис", dead: false },
        { id: "p3", name: "Погибший", dead: true },
        { id: "sailor", name: "Матрос", dead: false, shipAssignment: { shipId: "ship-1", away: true } }
      ]
    },
    special: { ships: { list: [{ id: "ship-1", navigationMode: "world", status: "away" }] } }
  });
  assert.deepEqual(holdingHousingAvailability(holding), { totalBeds: 10, occupiedBeds: 2, freeBeds: 8 },
    "housing availability counts only operational non-mothballed buildings and in-population living residents");

  const isolatedGraph = [
    { value: "laputa-sky", label: "Лапута", links: [] },
    { value: "port-a", label: "Порт А", links: [{ to: "port-b", distanceKm: 120 }] },
    { value: "port-b", label: "Порт Б", links: [{ to: "port-a", distanceKm: 120 }] }
  ];
  assert.equal(holdingHasOpenArrivalRoute(holding, []).open, true, "simple worlds without route graph allow arrivals");
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, false, "isolated region in configured graph blocks natural arrivals");
  holding.gm.arrivalsAllowWithoutRoutes = true;
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, true, "GM override enables arrivals without routes");
  holding.gm.arrivalsAllowWithoutRoutes = false;
  isolatedGraph[0].links = [{ to: "port-a", distanceKm: 180 }];
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, true, "linked region allows arrivals");

  // 3. Roll engine: guaranteed arrival + family upgrade on excess > 100%, consolidation <= 3 group cards, expiry.
  let genSeq = 0;
  const deterministicGenerator = ({ quantity, arrival }) => Array.from({ length: quantity }, (_, idx) => {
    genSeq += 1;
    return makeFakeMember(`Имя${genSeq} Келлер${idx}`, arrival === "specialists" ? "инженер" : "плотник");
  });
  // Morale +30, freeBeds 8 -> rawChance 126 (100% guaranteed + 26% bonus).
  // 5 successes -> family upgrade on first (bonusRoll 10 <= 26, random 0.1 < 0.5 -> family),
  // specialist upgrade on second (bonusRoll 15 <= 26, random 0.8 >= 0.5 -> specialist),
  // remaining 3 solo arrivals -> consolidated into at most MAX_REPUTATION_GROUPS_PER_PERIOD (3) cards.
  const d100Queue = [10, 15, 90, 90, 90];
  const randQueue = [0.1, 0.2, 0.8, 0.2, 0.2, 0.2, 0.2, 0.2];
  const rolled = rollReputationArrivals(holding, {
    successes: 5,
    morale: 30,
    regionOptions: isolatedGraph,
    currentQd: 40,
    periodKey: "p-1",
    d100: () => d100Queue.shift() ?? 90,
    random: () => randQueue.shift() ?? 0.4,
    generateMembers: deterministicGenerator
  });
  assert.equal(rolled.outcomes.filter((row) => row.arrived).length, 5, "no legacy 1-newcomer cap: all 5 successes arrive");
  assert.equal(rolled.groups.length, MAX_REPUTATION_GROUPS_PER_PERIOD, "anti-fatigue cap consolidates excess solos into <= 3 group cards");
  assert.equal(rolled.groups[0].kind, "family");
  assert.equal(rolled.groups[0].indivisible, true, "families are indivisible");
  assert.equal(rolled.groups[0].members.length, 2);
  assert.ok(rolled.groups[0].members.every((member) => member.name.endsWith("Келлер0")), "family members share surname");
  assert.equal(rolled.groups[1].rollMeta.upgraded, "specialist");
  assert.equal(rolled.groups[1].members[0].background, "инженер");
  assert.equal(rolled.groups[2].kind, "party", "excess solo arrivals merge into an indivisible party");
  assert.equal(rolled.groups[2].indivisible, true);
  assert.equal(rolled.groups[2].members.length, 3);
  assert.equal(rolled.outcomes[2].groupId, rolled.groups[2].id);
  assert.equal(rolled.outcomes[3].groupId, rolled.groups[2].id, "merged outcome points to its exact target party group");
  assert.equal(rolled.outcomes[4].groupId, rolled.groups[2].id);
  assert.equal(rolled.groups.every((group) => group.status === "draft"), true, "rolled groups start in GM draft");
  assert.equal(rolled.groups[0].expiresAtQd, 80, "default TTL is 1 tenday (40 QD)");

  // Low-bed housing warning
  const crowdedHolding = clone(holding);
  crowdedHolding.buildings.list = [];
  const crowdedRoll = rollReputationArrivals(crowdedHolding, {
    successes: 1,
    morale: 20, // 66 + 40 - 30 = 76%
    currentQd: 40,
    d100: () => 50,
    random: () => 0.4,
    generateMembers: deterministicGenerator
  });
  assert.equal(crowdedRoll.odds.noBedsPenalty, 30);
  assert.equal(crowdedRoll.odds.effectiveChance, 76);
  assert.equal(crowdedRoll.groups.length, 1);
  assert.match(crowdedRoll.groups[0].housingNote, /Свободных мест жилья нет/);

  // Expiration moves stale draft/open groups into arrivalArchive
  appendArrivalGroups(holding, rolled.groups);
  holding.people.arrivals[0].status = "open";
  const expired = expireStaleArrivals(holding, 80);
  assert.equal(expired.expiredGroups.length, 3);
  assert.equal(expired.openExpiredCount, 1);
  assert.equal(holding.people.arrivals.length, 0);
  assert.equal(holding.people.arrivalArchive.length, 3);
  assert.equal(holding.people.arrivalArchive[0].status, "expired");

  // 4. Hidden GM resident privacy in population reputation: GM-only residents never boost public reputation
  const repHolding = mergeHoldingDefaults({
    id: "rep-hold",
    visibility: "public",
    people: {
      list: [
        ...Array.from({ length: 24 }, (_, i) => ({ id: `pub-${i}`, name: `Публичный ${i}`, visibility: "public" })),
        { id: "gm-spy", name: "Скрытый агент", visibility: "gm" }
      ]
    }
  });
  assert.equal(populationReputationBonus(repHolding).bonus, 0, "GM-only hidden resident must not push population tier to +1");
  assert.equal(populationReputationBonus(readableHeaderHolding(repHolding, { id: "pl", isGM: false })).bonus, 0,
    "player header projection matches GM on excluding hidden GM residents");

  // Overflow beyond 3 parties of 3 members (10 solos) must not bloat a party to 4 or leave arrived=true with empty groupId
  const overflowRoll = rollReputationArrivals(holding, {
    successes: 10,
    morale: 17, // rawChance = 100%, excess = 0% (all solo)
    regionOptions: isolatedGraph,
    currentQd: 40,
    d100: () => 50,
    random: () => 0.4,
    generateMembers: deterministicGenerator
  });
  assert.equal(overflowRoll.groups.length, MAX_REPUTATION_GROUPS_PER_PERIOD);
  assert.ok(overflowRoll.groups.every((group) => group.members.length <= 3), "parties stay capped at 3 members");
  assert.equal(overflowRoll.outcomes[9].arrived, false, "10th solo beyond 3x3 capacity is explicitly marked not arrived");
  assert.equal(overflowRoll.outcomes[9].groupId, "");
  assert.match(overflowRoll.outcomes[9].blockedReason, /предел заявок/);

  // appendArrivalGroups preserves existing pending groups when queue reaches MAX_ARRIVAL_GROUPS (40)
  const fullQueueHolding = mergeHoldingDefaults({
    id: "full-q",
    people: {
      arrivals: Array.from({ length: 40 }, (_, i) => ({
        id: `existing-${i}`,
        title: `Ожидающий ${i}`,
        status: "open",
        members: [makeFakeMember(`Гость ${i}`)]
      }))
    }
  });
  const appendRes = appendArrivalGroups(fullQueueHolding, [{
    id: "overflow-new",
    title: "Лишний",
    status: "draft",
    members: [makeFakeMember("Лишний гость")]
  }]);
  assert.equal(appendRes.added.length, 0);
  assert.deepEqual(appendRes.droppedIds, ["overflow-new"]);
  assert.equal(fullQueueHolding.people.arrivals[0].id, "existing-0", "full queue must never evict existing pending groups");

  // 5. Step 2: Authoritative executor, privacy projection, player-write-guard, replay, and indivisible admission.
  const baseData = normalizeSkyholdData(clone(DEFAULT_SKYHOLD_DATA));
  baseData.holdings[0].visibility = "public";
  baseData.holdings[0].gm.playersCanEditResidents = true;
  baseData.holdings[0].gm.calendaria = { ...(baseData.holdings[0].gm.calendaria ?? {}), lastQd: 40 };
  const store = makeStore(baseData);
  const gmUser = { id: "gm-1", isGM: true, active: true };
  const player1 = { id: "player-1", isGM: false, active: true };
  const player2 = { id: "player-2", isGM: false, active: true };
  const users = new Map([[gmUser.id, gmUser], [player1.id, player1], [player2.id, player2]]);
  const getUser = (id) => (id ? users.get(id) : gmUser);
  const exec = (raw, { userId = gmUser.id, remote = false } = {}) => executeArrivalOperation(raw, { store, getUser, userId, remote });

  // Direct player patch to people.arrivals / arrivalArchive is rejected even when playersCanEditResidents=true
  const directDraft = clone(store.get());
  directDraft.holdings[0].people.arrivals = [{ id: "hacked", title: "Hack", members: [makeFakeMember("Хакер")] }];
  assert.equal(validatePlayerPatch(store.get(), buildPlayerPatch(store.get(), directDraft), player1.id).ok, false,
    "players cannot mutate people.arrivals via generic patch");

  // GM adds a custom indivisible story family in draft with a secret
  const addCmd = {
    operationId: "arr-add-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: {
      kind: "family",
      indivisible: true,
      title: "Семья беглых мастеров",
      publicHook: "Прилетели на попутном барке и просят работы.",
      gmSecret: "Скрываются от Гильдии Локтя.",
      members: [
        makeFakeMember("Виктор Громов", "плотник"),
        makeFakeMember("Анна Громова", "пекарь"),
        makeFakeMember("Митя Громов", "", { age: 9, ageGroup: "Ре" })
      ]
    }
  };
  const added = await exec(addCmd);
  assert.equal(added.ok, true);
  assert.equal(added.status, "draft");
  const familyGroupId = added.groupId;

  // Replay of exact add-custom does not duplicate the group
  const addReplay = await exec(addCmd);
  assert.equal(addReplay.ok, true);
  assert.equal(addReplay.replay, true);
  assert.equal(store.get().holdings[0].people.arrivals.length, 1);

  // Reused operationId with changed payload is rejected as conflict
  const addConflict = await exec({ ...addCmd, payload: { ...addCmd.payload, title: "Подмена" } });
  assert.equal(addConflict.ok, false);
  assert.equal(addConflict.conflict, true);

  // Explicit duplicate group id & >128-char ID are rejected cleanly
  const dupId = await exec({
    operationId: "arr-dup-id",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: { id: familyGroupId, title: "Дубль", members: [makeFakeMember("Дубликат")] }
  });
  assert.equal(dupId.ok, false);
  assert.equal(dupId.invalid, true);
  const longId = await exec({
    operationId: "arr-long-id",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: { id: "a".repeat(129), title: "Слишком длинный ID", members: [makeFakeMember("Длинный")] }
  });
  assert.equal(longId.ok, false);
  assert.equal(longId.invalid, true);

  // Oversized UTF-8 Cyrillic GM payload (>32000 UTF-8 bytes even if <32000 UTF-16 code units) is rejected
  const utf8Oversized = await exec({
    operationId: "arr-utf8-big",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: { title: "Кириллица", members: [makeFakeMember("Анна", "пекарь", { notes: "я".repeat(17000) })] }
  });
  assert.equal(utf8Oversized.ok, false);
  assert.equal(utf8Oversized.invalid, true);

  // Editing group with 7 members is rejected without silently truncating
  const tooManyEdit = await exec({
    operationId: "arr-edit-7",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "edit",
    payload: { groupId: familyGroupId, members: Array.from({ length: 7 }, (_, i) => makeFakeMember(`Участник ${i}`)) }
  });
  assert.equal(tooManyEdit.ok, false);
  assert.equal(tooManyEdit.invalid, true);
  assert.equal(store.get().holdings[0].people.arrivals[0].members.length, 3, "failed oversized edit leaves group intact");

  // Privacy: player cannot see draft group or gmSecret, and cannot probe/vote on draft
  assert.equal(projectArrivalsForUser(store.get().holdings[0], player1).groups.length, 0, "players do not see draft groups");
  assert.equal(readableWorkHolding(store.get().holdings[0], player1).people.arrivals.length, 0, "readableWorkHolding strips draft groups");
  assert.equal(projectArrivalsForUser(store.get().holdings[0], gmUser).groups[0].gmSecret, "Скрываются от Гильдии Локтя.");
  const voteDraft = await exec({
    operationId: "arr-vote-draft",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "accept" }
  }, { userId: player1.id, remote: true });
  const voteMissing = await exec({
    operationId: "arr-vote-missing",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: "does-not-exist", choice: "accept" }
  }, { userId: player1.id, remote: true });
  assert.equal(voteDraft.ok, false);
  assert.equal(voteDraft.reason, voteMissing.reason, "voting on draft returns same opaque reason as missing group");

  // Player cannot publish, edit, decide, dismiss, or spoof remote GM
  for (const forbiddenAction of ["publish", "edit", "add-custom", "decide", "dismiss", "expire"]) {
    const res = await exec({
      operationId: `arr-forb-${forbiddenAction}`,
      holdingId: store.get().holdings[0].id,
      expectedRevision: store.get().meta.revision,
      action: forbiddenAction,
      payload: { groupId: familyGroupId }
    }, { userId: player1.id, remote: true });
    assert.equal(res.ok, false, `player must not execute ${forbiddenAction}`);
    assert.equal(res.forbidden, true);
  }
  const spoofGm = await exec({
    operationId: "arr-spoof-gm",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "publish",
    payload: { groupId: familyGroupId }
  }, { userId: gmUser.id, remote: true });
  assert.equal(spoofGm.ok, false);
  assert.equal(spoofGm.forbidden, true, "remote GM spoofing must be rejected");

  // Oversized player vote payload is rejected
  const hugeVote = await exec({
    operationId: "arr-huge-vote",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "accept", junk: "x".repeat(600) }
  }, { userId: player1.id, remote: true });
  assert.equal(hugeVote.ok, false);
  assert.equal(hugeVote.invalid, true);

  // GM edits draft and publishes it for players
  const edited = await exec({
    operationId: "arr-edit-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "edit",
    payload: { groupId: familyGroupId, publicHook: "Просят кров и обещают починить мельницу." }
  });
  assert.equal(edited.ok, true);
  const published = await exec({
    operationId: "arr-pub-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "publish",
    payload: { groupId: familyGroupId, openForPlayers: true }
  });
  assert.equal(published.ok, true);
  assert.deepEqual(published.publishedIds, [familyGroupId]);

  // Player sees published group WITHOUT gmSecret or rollMeta
  const playerView = projectArrivalsForUser(store.get().holdings[0], player1);
  assert.equal(playerView.openCount, 1);
  assert.equal(playerView.groups[0].title, "Семья беглых мастеров");
  assert.equal(playerView.groups[0].gmSecret, undefined, "gmSecret must never be exposed to players");
  assert.equal(playerView.groups[0].rollMeta, undefined);
  assert.equal(readableWorkHolding(store.get().holdings[0], player1).people.arrivals[0].gmSecret, undefined);

  // Players vote on open group; stale revision rejected; another user cannot replay player1's operationId
  const vote1Cmd = {
    operationId: "arr-vote-p1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "accept" }
  };
  const v1 = await exec(vote1Cmd, { userId: player1.id, remote: true });
  assert.equal(v1.ok, true);
  assert.equal(v1.voteSummary.accept, 1);
  const v1Replay = await exec(vote1Cmd, { userId: player1.id, remote: true });
  assert.equal(v1Replay.replay, true);
  const v1OtherUser = await exec(vote1Cmd, { userId: player2.id, remote: true });
  assert.equal(v1OtherUser.ok, false);
  assert.equal(v1OtherUser.conflict, true, "another user cannot replay player1's operationId");

  const staleVote = await exec({
    operationId: "arr-vote-stale",
    holdingId: store.get().holdings[0].id,
    expectedRevision: 0,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "reject" }
  }, { userId: player2.id, remote: true });
  assert.equal(staleVote.ok, false);
  assert.equal(staleVote.conflict, true);

  const v2 = await exec({
    operationId: "arr-vote-p2",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "reject" }
  }, { userId: player2.id, remote: true });
  assert.equal(v2.ok, true);
  assert.deepEqual({ accept: v2.voteSummary.accept, reject: v2.voteSummary.reject }, { accept: 1, reject: 1 });

  // GM accepts the indivisible family: all 3 members admitted atomically, group archived as accepted
  const residentsBefore = store.get().holdings[0].people.list.length;
  const accepted = await exec({
    operationId: "arr-decide-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "decide",
    payload: { groupId: familyGroupId, decision: "accept", note: "Приняты большинством голосов." }
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.addedResidentIds.length, 3, "indivisible 3-person family is admitted together");
  assert.equal(store.get().holdings[0].people.list.length, residentsBefore + 3);
  assert.equal(store.get().holdings[0].people.arrivals.length, 0);
  assert.equal(store.get().holdings[0].people.arrivalArchive.length, 1);
  assert.equal(store.get().holdings[0].people.arrivalArchive[0].status, "accepted");
  assert.match(store.get().holdings[0].people.list.at(-1).notes, /Прибыли вместе: Семья беглых мастеров/);
  assert.equal(projectArrivalsForUser(store.get().holdings[0], player1).archive.length, 0, "arrivalArchive stays GM-only");

  // 6. Socket transport check: player vote round-trip + GM broadcast notice filtering
  const previousGame = globalThis.game;
  try {
    const gmAdd2 = await exec({
      operationId: "arr-add-2",
      holdingId: store.get().holdings[0].id,
      expectedRevision: store.get().meta.revision,
      action: "add-custom",
      payload: {
        publish: true,
        title: "Одинокий кузнец",
        members: [makeFakeMember("Торстен Молот", "кузнец")]
      }
    });
    assert.equal(gmAdd2.ok, true);
    const soloGroupId = gmAdd2.groupId;

    const sentPayloads = [];
    const gmSocketApi = createArrivalsSocketApi({
      getData: () => store.get(),
      executeArrivalOperation: (op, ctx) => executeArrivalOperation(op, { store, getUser, ...ctx })
    });
    const notices = [];
    const playerSocketApi = createArrivalsSocketApi({
      getData: () => store.get(),
      executeArrivalOperation: () => { throw new Error("player must not execute locally"); },
      onArrivalsPublished: (notice) => notices.push(notice),
      writeTimeoutMs: 50
    });

    globalThis.game = {
      user: player1,
      users: Object.assign([...users.values()], { get: (id) => users.get(id) }),
      socket: {
        emit: (_channel, payload) => {
          sentPayloads.push(payload);
          if (payload.type === "playerArrivalOperationRequest") {
            Promise.resolve().then(async () => {
              const prev = globalThis.game.user;
              globalThis.game.user = gmUser;
              await gmSocketApi.handleArrivalsPayload(payload, player1.id);
              globalThis.game.user = prev;
            });
          } else if (payload.type === "playerArrivalOperationResponse") {
            Promise.resolve().then(async () => {
              const prev = globalThis.game.user;
              globalThis.game.user = player1;
              await playerSocketApi.handleArrivalsPayload(payload, gmUser.id);
              globalThis.game.user = prev;
            });
          }
        }
      }
    };

    const socketVote = await playerSocketApi.requestArrivalOperation({
      operationId: "socket-vote-1",
      holdingId: store.get().holdings[0].id,
      expectedRevision: store.get().meta.revision,
      action: "vote",
      payload: { groupId: soloGroupId, choice: "accept" }
    });
    assert.equal(socketVote.ok, true);
    assert.equal(socketVote.voteSummary.accept, 1);

    // Lost response after emit resolves as OUTCOME_UNKNOWN (not silent TIMEOUT/AUTHORITY_OFFLINE)
    const silentSocket = { emit() {} };
    const savedSocket = globalThis.game.socket;
    globalThis.game.socket = silentSocket;
    await assert.rejects(
      playerSocketApi.requestArrivalOperation({
        operationId: "socket-lost-1",
        holdingId: store.get().holdings[0].id,
        expectedRevision: store.get().meta.revision,
        action: "vote",
        payload: { groupId: soloGroupId, choice: "abstain" }
      }),
      (err) => err?.code === "outcome-unknown" && err?.retryable === true
    );
    globalThis.game.socket = savedSocket;

    // Non-GM arrivalsPublishedNotice is ignored; GM notice triggers listener
    await playerSocketApi.handleArrivalsPayload({ type: "arrivalsPublishedNotice", holdingId: "h", groupIds: ["g1"], gmId: player2.id }, player2.id);
    assert.equal(notices.length, 0, "non-GM arrivalsPublishedNotice must be ignored");
    await playerSocketApi.handleArrivalsPayload({ type: "arrivalsPublishedNotice", holdingId: "h", groupIds: ["g1"], gmId: gmUser.id }, gmUser.id);
    assert.equal(notices.length, 1, "GM arrivalsPublishedNotice notifies player listener");

    // 7. Tenday events integration: prepareTendayRandomEvents expires old groups & attaches new drafts
    const tendayHolding = mergeHoldingDefaults({
      id: "tenday-arr",
      people: {
        list: Array.from({ length: 25 }, (_, i) => ({ id: `r-${i}`, name: `Житель ${i}` })),
        arrivals: [{
          id: "old-open",
          status: "open",
          title: "Старая группа",
          createdAtQd: 0,
          expiresAtQd: 40,
          members: [makeFakeMember("Старый гость")]
        }]
      },
      gm: { calendaria: { lastQd: 40 }, modifiers: { reputation: 0 } }
    });
    const fakeApp = {
      ...BuildingProductionDomain,
      _safeNumber: (v, f = 0) => (Number.isFinite(Number(v)) ? Number(v) : f),
      _buildingStatus: () => ({ value: "built" }),
      _gmSettlementModifiers: () => ({ reputation: 0 }),
      _calculateMorale: () => 20
    };
    const tendayRes = prepareTendayRandomEvents(fakeApp, tendayHolding, { periods: 1, operationId: "td-1", morale: 20 });
    assert.equal(tendayRes.expiredArrivalGroups.length, 1, "prepareTendayRandomEvents expires stale arrival groups");
    assert.ok(tendayRes.warnings.some((w) => w.includes("Не дождались решения")), "expired open group adds warning");
    assert.equal(tendayHolding.people.arrivalArchive.some((g) => g.id === "old-open" && g.status === "expired"), true);
  } finally {
    globalThis.game = previousGame;
  }

  return { checked: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkArrivalsCharacterization();
  console.log("FBL Skyhold arrivals characterization: population tiers, formula, groups, privacy, executor and socket passed.");
}
