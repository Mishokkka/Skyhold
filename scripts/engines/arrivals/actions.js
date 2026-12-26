import { clone, isPlainObject, makeId, toNumber } from "../../data/utils.js";
import { normalizePerson } from "../../data/normalizers/resident.js";
import {
  ARRIVAL_VOTE_CHOICES,
  MAX_ARRIVAL_ARCHIVE,
  MAX_ARRIVAL_GROUPS,
  MAX_ARRIVAL_MEMBERS_PER_GROUP,
  normalizeArrivalGroup,
  normalizeArrivalMember,
  summarizeArrivalVotes
} from "../../data/arrivals-state.js";
import { ARRIVAL_DEFAULT_TTL_QD, expireStaleArrivals, holdingHousingAvailability } from "./engine.js";

const VOTE_SET = new Set(ARRIVAL_VOTE_CHOICES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function ensureArrivalArrays(holding) {
  holding.people ??= { notes: "", list: [], arrivals: [], arrivalArchive: [] };
  if (!Array.isArray(holding.people.list)) holding.people.list = [];
  if (!Array.isArray(holding.people.arrivals)) holding.people.arrivals = [];
  if (!Array.isArray(holding.people.arrivalArchive)) holding.people.arrivalArchive = [];
}

function uniqueResidentId(existingIds, preferredId) {
  let id = String(preferredId ?? "").trim() || makeId("person");
  while (existingIds.has(id)) id = makeId("person");
  existingIds.add(id);
  return id;
}

function refreshHousingNote(holding, group) {
  const { freeBeds } = holdingHousingAvailability(holding);
  const need = group.members.length;
  if (freeBeds >= need) group.housingNote = "";
  else if (freeBeds <= 0) group.housingNote = `Свободных мест жилья нет (нужно: ${need}). При принятии поселению понадобится жильё.`;
  else group.housingNote = `Свободно мест жилья: ${freeBeds}, нужно: ${need}. Не всем хватит коек.`;
}

/**
 * Pure domain mutator for authoritative arrival actions.
 * Caller is responsible for permission checks, revision checks, and idempotency.
 */
export function applyArrivalOperation(holding, {
  action = "",
  payload = {},
  user = null,
  currentQd = 0,
  now = new Date().toISOString()
} = {}) {
  ensureArrivalArrays(holding);
  const isGM = Boolean(user?.isGM);
  const actorId = String(user?.id ?? "").trim();
  const qd = Math.max(0, Math.floor(toNumber(currentQd, holding?.gm?.calendaria?.lastQd ?? 0)));

  if (action === "vote") {
    if (!actorId || FORBIDDEN_KEYS.has(actorId)) {
      return { ok: false, reason: "Не удалось определить пользователя для голосования." };
    }
    const groupId = String(payload?.groupId ?? "").trim();
    const choice = String(payload?.choice ?? "").trim();
    if (!groupId) return { ok: false, reason: "Не указана группа прибывших." };
    if (choice !== "clear" && !VOTE_SET.has(choice)) {
      return { ok: false, reason: "Некорректный вариант голоса." };
    }
    const group = holding.people.arrivals.find((entry) => entry?.id === groupId && entry.status === "open");
    // Deliberately identical message whether draft or missing so non-GMs cannot probe draft IDs.
    if (!group) return { ok: false, reason: "Группа прибывших недоступна для голосования." };
    if (!isPlainObject(group.votes)) group.votes = {};
    if (choice === "clear") {
      delete group.votes[actorId];
    } else {
      group.votes[actorId] = { choice, at: now };
    }
    const summary = summarizeArrivalVotes(group);
    return {
      ok: true,
      action,
      groupId: group.id,
      choice,
      voteSummary: summary,
      summary: choice === "clear"
        ? `Голос снят: ${group.title}`
        : `Голос учтён (${choice}): ${group.title}`
    };
  }

  if (!isGM) {
    return { ok: false, reason: "Только ГМ может выполнять это действие с прибывшими." };
  }

  if (action === "publish") {
    const requestedIds = Array.isArray(payload?.groupIds)
      ? payload.groupIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : (payload?.groupId ? [String(payload.groupId).trim()] : []);
    const targets = requestedIds.length
      ? holding.people.arrivals.filter((entry) => requestedIds.includes(entry.id) && entry.status === "draft")
      : holding.people.arrivals.filter((entry) => entry.status === "draft");
    if (!targets.length) {
      return { ok: false, reason: "Нет черновиков прибывших для публикации игрокам." };
    }
    const ttlQd = payload?.ttlQd === undefined ? ARRIVAL_DEFAULT_TTL_QD : Math.max(0, Math.floor(toNumber(payload.ttlQd, ARRIVAL_DEFAULT_TTL_QD)));
    const publishedIds = [];
    for (const group of targets) {
      group.status = "open";
      group.publishedAt = now;
      if (!group.expiresAtQd && ttlQd > 0) group.expiresAtQd = qd + ttlQd;
      else if (group.expiresAtQd > 0 && group.expiresAtQd <= qd && ttlQd > 0) group.expiresAtQd = qd + ttlQd;
      refreshHousingNote(holding, group);
      publishedIds.push(group.id);
    }
    return {
      ok: true,
      action,
      publishedIds,
      openForPlayers: payload?.openForPlayers === true,
      summary: `Опубликовано групп прибывших для голосования: ${publishedIds.length}.`
    };
  }

  if (action === "add-custom") {
    if (holding.people.arrivals.length >= MAX_ARRIVAL_GROUPS) {
      return { ok: false, reason: "Очередь прибывших заполнена. Сначала примите или отклоните ожидающие группы." };
    }
    const rawMembers = Array.isArray(payload?.members) ? payload.members : (isPlainObject(payload?.member) ? [payload.member] : []);
    if (!rawMembers.length || rawMembers.length > MAX_ARRIVAL_MEMBERS_PER_GROUP) {
      return { ok: false, reason: `Укажите от 1 до ${MAX_ARRIVAL_MEMBERS_PER_GROUP} участников группы.` };
    }
    const members = rawMembers.map((entry) => normalizeArrivalMember(entry));
    if (members.some((member) => !String(member.name ?? "").trim())) {
      return { ok: false, reason: "Укажите имя каждому прибывшему." };
    }
    const publishNow = payload?.publish === true;
    const ttlQd = payload?.ttlQd === undefined ? ARRIVAL_DEFAULT_TTL_QD : Math.max(0, Math.floor(toNumber(payload.ttlQd, ARRIVAL_DEFAULT_TTL_QD)));
    const kind = ["solo", "family", "party"].includes(String(payload?.kind ?? ""))
      ? String(payload.kind)
      : (members.length > 1 ? "party" : "solo");
    const requestedId = String(payload?.id ?? "").trim();
    if (requestedId.length > 128) {
      return { ok: false, reason: "Идентификатор группы прибывших не может превышать 128 символов." };
    }
    const group = normalizeArrivalGroup({
      id: requestedId || makeId("arr", 16),
      source: ["reputation", "hiring-agency", "ship", "gm"].includes(String(payload?.source ?? "")) ? String(payload.source) : "gm",
      sourceLabel: String(payload?.sourceLabel ?? "").trim() || "Добавлено ГМом",
      kind,
      indivisible: members.length > 1 ? payload?.indivisible !== false : false,
      title: String(payload?.title ?? "").trim(),
      publicHook: String(payload?.publicHook ?? "").trim(),
      gmSecret: String(payload?.gmSecret ?? "").trim(),
      status: publishNow ? "open" : "draft",
      createdAtQd: qd,
      expiresAtQd: ttlQd > 0 ? qd + ttlQd : 0,
      periodKey: String(payload?.periodKey ?? "").trim(),
      createdAt: now,
      publishedAt: publishNow ? now : "",
      members,
      votes: {}
    });
    if (!group) return { ok: false, reason: "Не удалось сформировать группу прибывших." };
    if (holding.people.arrivals.some((entry) => entry?.id === group.id)) {
      return { ok: false, reason: "Группа прибывших с таким идентификатором уже существует." };
    }
    refreshHousingNote(holding, group);
    holding.people.arrivals.push(group);
    return {
      ok: true,
      action,
      groupId: group.id,
      status: group.status,
      openForPlayers: publishNow && payload?.openForPlayers === true,
      summary: `Добавлена группа прибывших: ${group.title}.`
    };
  }

  if (action === "edit") {
    const groupId = String(payload?.groupId ?? "").trim();
    const index = holding.people.arrivals.findIndex((entry) => entry?.id === groupId);
    if (index < 0) return { ok: false, reason: "Группа прибывших не найдена." };
    const existing = holding.people.arrivals[index];
    if (!["draft", "open"].includes(existing.status)) {
      return { ok: false, reason: "Изменять можно только активный черновик или открытую группу." };
    }
    if (payload?.members !== undefined) {
      if (!Array.isArray(payload.members) || payload.members.length < 1 || payload.members.length > MAX_ARRIVAL_MEMBERS_PER_GROUP) {
        return { ok: false, reason: `В группе должно быть от 1 до ${MAX_ARRIVAL_MEMBERS_PER_GROUP} участников.` };
      }
    }
    const nextMembers = Array.isArray(payload?.members)
      ? payload.members.map((entry) => normalizeArrivalMember(entry))
      : existing.members;
    if (!nextMembers.length) return { ok: false, reason: "В группе должен оставаться хотя бы один житель." };
    if (nextMembers.some((member) => !String(member.name ?? "").trim())) {
      return { ok: false, reason: "Укажите имя каждому участнику группы." };
    }
    const updated = normalizeArrivalGroup({
      ...clone(existing),
      ...(payload?.title !== undefined ? { title: payload.title } : {}),
      ...(payload?.publicHook !== undefined ? { publicHook: payload.publicHook } : {}),
      ...(payload?.gmSecret !== undefined ? { gmSecret: payload.gmSecret } : {}),
      ...(payload?.kind !== undefined ? { kind: payload.kind } : {}),
      ...(payload?.indivisible !== undefined ? { indivisible: payload.indivisible } : {}),
      ...(payload?.expiresAtQd !== undefined ? { expiresAtQd: payload.expiresAtQd } : {}),
      members: nextMembers,
      votes: payload?.resetVotes === true ? {} : existing.votes
    });
    if (!updated) return { ok: false, reason: "Некорректные данные группы прибывших." };
    refreshHousingNote(holding, updated);
    holding.people.arrivals[index] = updated;
    return {
      ok: true,
      action,
      groupId: updated.id,
      summary: `Обновлена группа прибывших: ${updated.title}.`
    };
  }

  if (action === "decide") {
    const groupId = String(payload?.groupId ?? "").trim();
    const decision = String(payload?.decision ?? "").trim();
    if (!["accept", "reject"].includes(decision)) {
      return { ok: false, reason: "Укажите решение: accept или reject." };
    }
    const index = holding.people.arrivals.findIndex((entry) => entry?.id === groupId);
    if (index < 0) return { ok: false, reason: "Группа прибывших не найдена." };
    const group = holding.people.arrivals[index];
    if (!["draft", "open"].includes(group.status)) {
      return { ok: false, reason: "По этой группе решение уже принято." };
    }
    const decisionNote = String(payload?.note ?? "").trim().slice(0, 400);
    const addedResidentIds = [];
    if (decision === "accept") {
      // Indivisible groups are always admitted together; every member is normalized into holding.people.list.
      const existingIds = new Set(holding.people.list.map((person) => String(person?.id ?? "")).filter(Boolean));
      const groupTag = group.members.length > 1
        ? `Прибыли вместе: ${group.title}`
        : "";
      for (const rawMember of group.members) {
        const resident = clone(rawMember);
        resident.id = uniqueResidentId(existingIds, resident.id);
        if (groupTag && !String(resident.notes ?? "").includes(groupTag)) {
          resident.notes = [String(resident.notes ?? "").trim(), groupTag].filter(Boolean).join(" · ");
        }
        normalizePerson(resident);
        holding.people.list.push(resident);
        addedResidentIds.push(resident.id);
      }
    }
    holding.people.arrivals.splice(index, 1);
    if (decision === "accept") {
      for (const pendingGroup of holding.people.arrivals) refreshHousingNote(holding, pendingGroup);
    }
    const archived = normalizeArrivalGroup({
      ...clone(group),
      status: decision === "accept" ? "accepted" : "rejected",
      decidedAt: now,
      decidedBy: actorId,
      decisionNote
    }, { archive: true });
    if (archived) {
      holding.people.arrivalArchive = [...holding.people.arrivalArchive, archived].slice(-MAX_ARRIVAL_ARCHIVE);
    }
    return {
      ok: true,
      action,
      decision,
      groupId: group.id,
      addedResidentIds,
      summary: decision === "accept"
        ? `Принята группа «${group.title}» (жителей: ${addedResidentIds.length}).`
        : `Отклонена группа «${group.title}».`
    };
  }

  if (action === "dismiss") {
    const groupId = String(payload?.groupId ?? "").trim();
    const index = holding.people.arrivals.findIndex((entry) => entry?.id === groupId);
    if (index < 0) return { ok: false, reason: "Группа прибывших не найдена." };
    const [removed] = holding.people.arrivals.splice(index, 1);
    return {
      ok: true,
      action,
      groupId: removed.id,
      summary: `Удалена заявка прибывших: ${removed.title}.`
    };
  }

  if (action === "expire") {
    const expired = expireStaleArrivals(holding, qd, { at: now });
    return {
      ok: true,
      action,
      expiredCount: expired.expiredGroups.length,
      summary: expired.expiredGroups.length
        ? `Закрыто просроченных заявок прибывших: ${expired.expiredGroups.length}.`
        : "Просроченных заявок прибывших нет."
    };
  }

  return { ok: false, reason: "Неизвестное действие со списком прибывших." };
}
