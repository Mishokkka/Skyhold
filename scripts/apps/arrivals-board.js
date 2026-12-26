import { SkyholdData, emitArrivalsPublished, requestArrivalOperation } from "../data/store.js";
import { activeSkyholdGm } from "../data/authority.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import {
  MAX_ARRIVAL_MEMBERS_PER_GROUP,
  projectArrivalsForUser,
  summarizeArrivalVotes
} from "../data/arrivals-state.js";
import { clone, makeId } from "../data/utils.js";
import { escapeHtml } from "../core/helpers.js";
import { holdingHousingAvailability } from "../engines/arrivals/engine.js";
import { foundryDialogV2 } from "../integrations/foundry-runtime.js";

const SOURCE_LABELS = Object.freeze({
  reputation: "Слухи (Репутация)",
  "hiring-agency": "Агентство Найма",
  ship: "С корабля",
  gm: "Добавлено ГМом"
});

const KIND_LABELS = Object.freeze({
  solo: "Одиночка",
  family: "Семья",
  party: "Артель"
});

const ARCHIVE_STATUS_META = Object.freeze({
  accepted: { label: "Принято", css: "is-accepted" },
  rejected: { label: "Отклонено", css: "is-rejected" },
  expired: { label: "Истёк срок", css: "is-expired" }
});

function resolveUserName(userId) {
  const user = globalThis.game?.users?.get?.(userId);
  return String(user?.name ?? "").trim() || "Участник";
}

function formatExpiry(expiresAtQd, currentQd) {
  const expires = Math.max(0, Math.floor(Number(expiresAtQd) || 0));
  if (!expires) return { text: "Бессрочно", expired: false };
  const remainingQd = expires - Math.max(0, Math.floor(Number(currentQd) || 0));
  if (remainingQd <= 0) return { text: "Срок истёк", expired: true };
  const days = Math.max(0.25, Math.round((remainingQd / 4) * 4) / 4);
  return { text: `Ожидают ещё ${days} дн.`, expired: false };
}

function formatAttributes(attributes = {}) {
  const s = Number(attributes?.strength) || 2;
  const a = Number(attributes?.agility) || 2;
  const w = Number(attributes?.wits) || 2;
  const e = Number(attributes?.empathy) || 2;
  return `СИЛ ${s} · ЛОВ ${a} · РАЗ ${w} · ЭМП ${e}`;
}

function formatRollMeta(meta = null) {
  if (!meta || typeof meta !== "object") return "";
  const parts = [`Успех #${meta.successIndex ?? 1}`];
  if (meta.d100 === null || meta.d100 === undefined) {
    parts.push(`гарант. ${meta.effectiveChance ?? 100}%`);
  } else {
    parts.push(`d100 ${meta.d100} / ${meta.effectiveChance ?? 66}%`);
  }
  if ((Number(meta.excessChance) || 0) > 0) {
    const upgradeLabel = meta.upgraded === "family" ? " → семья"
      : meta.upgraded === "specialist" ? " → специалист" : "";
    parts.push(`бонус ${meta.excessChance}%${upgradeLabel}`);
  }
  return parts.join(" · ");
}

function mapMember(member = {}) {
  const race = String(member.race ?? "Человек").trim() || "Человек";
  const subrace = String(member.subrace ?? "").trim();
  const traits = String(member.traitsText ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return {
    id: String(member.id ?? ""),
    name: String(member.name ?? "Без имени").trim() || "Без имени",
    sex: String(member.sex ?? "").trim() || "—",
    ageLine: `${Number(member.age) || 0} (${String(member.ageGroup ?? "Вз")})`,
    raceLine: subrace && subrace !== "-" ? `${race} (${subrace})` : race,
    background: String(member.background ?? "").trim() || "—",
    attributesText: formatAttributes(member.attributes),
    traits,
    hasTraits: traits.length > 0,
    appearance: String(member.appearance ?? "").trim(),
    notes: String(member.notes ?? "").trim()
  };
}

function buildVotersLine(voteSummary) {
  const buckets = { accept: [], reject: [], abstain: [] };
  for (const entry of voteSummary?.voters ?? []) {
    if (buckets[entry.choice]) buckets[entry.choice].push(resolveUserName(entry.userId));
  }
  const parts = [];
  if (buckets.accept.length) parts.push(`За: ${buckets.accept.join(", ")}`);
  if (buckets.reject.length) parts.push(`Против: ${buckets.reject.join(", ")}`);
  if (buckets.abstain.length) parts.push(`Воздержались: ${buckets.abstain.join(", ")}`);
  return parts.join(" · ");
}

function liveHousingWarning(memberCount, freeBeds) {
  if (freeBeds >= memberCount) return "";
  if (freeBeds <= 0) return `Свободных коек нет (нужно: ${memberCount}). При принятии поселению понадобится жильё.`;
  return `Свободно коек: ${freeBeds}, нужно: ${memberCount}. Не всем хватит жилья.`;
}

export function buildArrivalsBoardContext(holding, {
  user = globalThis.game?.user,
  revision = 0,
  showArchive = false,
  busy = false,
  error = "",
  canRetry = false,
  inTenday = false,
  outcomesLocked = false
} = {}) {
  const isGM = Boolean(user?.isGM);
  const actorId = String(user?.id ?? "").trim();
  const projected = projectArrivalsForUser(holding, user);
  const housing = holdingHousingAvailability(holding);
  const currentQd = Math.max(0, Math.floor(Number(holding?.gm?.calendaria?.lastQd) || 0));
  const hasAuthority = isGM || Boolean(globalThis.game?.socket && activeSkyholdGm());

  const mapGroup = (group) => {
    const isDraft = group.status === "draft";
    const isOpen = group.status === "open";
    const voteSummary = group.voteSummary ?? summarizeArrivalVotes(group);
    const myVote = actorId && group.votes?.[actorId]?.choice ? String(group.votes[actorId].choice) : "";
    const memberCount = Array.isArray(group.members) ? group.members.length : 0;
    const indivisible = Boolean(group.indivisible && memberCount > 1);
    const expiry = formatExpiry(group.expiresAtQd, currentQd);
    const housingWarning = liveHousingWarning(memberCount, housing.freeBeds);
    const gmSecret = isGM ? String(group.gmSecret ?? "").trim() : "";
    const rollMetaText = isGM ? formatRollMeta(group.rollMeta) : "";
    const canVote = isOpen && !busy && Boolean(actorId) && hasAuthority;
    return {
      id: String(group.id ?? ""),
      title: String(group.title ?? "Прибывшие"),
      source: String(group.source ?? "reputation"),
      sourceBadge: String(group.sourceLabel ?? "").trim() || SOURCE_LABELS[group.source] || "Прибывшие",
      kind: String(group.kind ?? "solo"),
      kindLabel: KIND_LABELS[group.kind] || "Одиночка",
      isDraft,
      isOpen,
      indivisible,
      indivisibleLabel: indivisible
        ? (group.kind === "family" ? "Семья · принимаются только вместе" : "Группа · принимаются только вместе")
        : "",
      publicHook: String(group.publicHook ?? "").trim(),
      gmSecret,
      hasGmSecret: Boolean(gmSecret),
      rollMetaText,
      hasRollMeta: Boolean(rollMetaText),
      housingWarning,
      hasHousingWarning: Boolean(housingWarning),
      expiresText: expiry.text,
      expired: expiry.expired,
      memberCount,
      members: (group.members ?? []).map(mapMember),
      votes: voteSummary,
      votersLine: buildVotersLine(voteSummary),
      myVote,
      votedAccept: myVote === "accept",
      votedReject: myVote === "reject",
      votedAbstain: myVote === "abstain",
      canVote,
      voteDisabledTitle: !hasAuthority
        ? "Для голосования нужен активный ГМ и подключение к сети."
        : (busy ? "Выполняется сохранение..." : "")
    };
  };

  const mapped = projected.groups.map(mapGroup);
  const draftGroups = isGM ? mapped.filter((group) => group.isDraft) : [];
  const openGroups = mapped.filter((group) => group.isOpen);
  const expiredCount = isGM ? mapped.filter((group) => group.expired).length : 0;
  const archiveGroups = isGM
    ? [...projected.archive].reverse().map((group) => {
      const statusMeta = ARCHIVE_STATUS_META[group.status] ?? { label: String(group.status ?? ""), css: "is-expired" };
      const members = Array.isArray(group.members) ? group.members : [];
      return {
        id: String(group.id ?? ""),
        title: String(group.title ?? "Прибывшие"),
        sourceBadge: String(group.sourceLabel ?? "").trim() || SOURCE_LABELS[group.source] || "Прибывшие",
        statusLabel: statusMeta.label,
        statusClass: statusMeta.css,
        memberCount: members.length,
        memberNames: members.map((member) => String(member?.name ?? "").trim()).filter(Boolean).join(", "),
        decisionNote: String(group.decisionNote ?? "").trim(),
        gmSecret: String(group.gmSecret ?? "").trim()
      };
    })
    : [];

  return {
    holdingId: String(holding?.id ?? ""),
    holdingName: String(holding?.name ?? "Поселение"),
    revision: Number(revision ?? 0),
    isGM,
    isPlayer: !isGM,
    canManage: isGM,
    busy: Boolean(busy),
    inTenday: Boolean(inTenday),
    outcomesLocked: Boolean(outcomesLocked),
    error: String(error ?? "").trim(),
    hasError: Boolean(String(error ?? "").trim()),
    canRetry: Boolean(canRetry && !busy),
    authorityUnavailable: !isGM && !hasAuthority,
    housing: {
      ...housing,
      shortage: housing.freeBeds <= 0,
      label: `Койки: ${housing.occupiedBeds} / ${housing.totalBeds} · свободно ${housing.freeBeds}`
    },
    draftGroups,
    openGroups,
    draftCount: draftGroups.length,
    openCount: openGroups.length,
    totalPendingCount: isGM ? draftGroups.length + openGroups.length : openGroups.length,
    hasDrafts: draftGroups.length > 0,
    hasOpen: openGroups.length > 0,
    hasAnyGroups: draftGroups.length > 0 || openGroups.length > 0,
    expiredCount,
    hasExpired: expiredCount > 0,
    archiveGroups,
    archiveCount: archiveGroups.length,
    hasArchive: isGM && archiveGroups.length > 0,
    showArchive: Boolean(isGM && showArchive),
    emptyTitle: isGM ? "Очередь прибывших пуста" : "Сейчас нет открытых заявок",
    emptyText: isGM
      ? "Новые заявки появятся после броска Репутации, месячной работы Агентства Найма или через кнопку «Добавить сюжетного»."
      : "Когда ГМ опубликует прибывших на голосование, они появятся здесь."
  };
}

function serializeMembersToLines(members = []) {
  return (Array.isArray(members) ? members : []).map((member) => [
    String(member?.name ?? "").trim(),
    String(member?.background ?? "").trim(),
    Number.isFinite(Number(member?.age)) ? String(Math.floor(Number(member.age))) : "",
    String(member?.race ?? "").trim(),
    String(member?.traitsText ?? "").trim()
  ].join(" | ")).join("\n");
}

export function syncPendingArrivalRetry(host, holding, user = globalThis.game?.user) {
  const pending = host?._pendingArrivalRetry;
  if (!pending || host?._arrivalsBusy || !holding) return false;
  if (String(pending.holdingId ?? "") !== String(holding.id ?? "")) return false;
  if (pending.action !== "vote") return false;
  const actorId = String(user?.id ?? "").trim();
  const groupId = String(pending.payload?.groupId ?? "").trim();
  const desired = String(pending.payload?.choice ?? "").trim();
  if (!actorId || !groupId) return false;
  const group = (holding.people?.arrivals ?? []).find((entry) => String(entry?.id ?? "") === groupId && entry.status === "open");
  if (!group) {
    host._pendingArrivalRetry = null;
    host._arrivalsError = "";
    return true;
  }
  const actual = String(group.votes?.[actorId]?.choice ?? "");
  const reflected = desired === "clear" ? !actual : actual === desired;
  if (!reflected) return false;
  host._pendingArrivalRetry = null;
  host._arrivalsError = "";
  return true;
}

export function parseArrivalMemberLines(rawText = "", existingMembers = []) {
  const lines = String(rawText ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length || lines.length > MAX_ARRIVAL_MEMBERS_PER_GROUP) {
    return { ok: false, reason: `Укажите от 1 до ${MAX_ARRIVAL_MEMBERS_PER_GROUP} прибывших (по одному в строке).` };
  }
  const existing = Array.isArray(existingMembers) ? existingMembers : [];
  const parsedRows = lines.map((line, index) => {
    const parts = line.split("|").map((part) => part.trim());
    return { index, parts, name: parts[0] ?? "" };
  });
  const missingName = parsedRows.find((row) => !row.name);
  if (missingName) return { ok: false, reason: `Строка ${missingName.index + 1}: укажите имя прибывшего.` };

  // Match existing members by normalized name first so deleting or reordering rows never transfers
  // another character's ID, sex, attributes, appearance, or notes. Fall back to positional matching
  // only for 1-to-1 renames when the group size is unchanged.
  const usedExisting = new Set();
  const matchedByRow = new Map();
  for (const row of parsedRows) {
    const targetName = row.name.toLocaleLowerCase("ru");
    const matchIndex = existing.findIndex((member, idx) => !usedExisting.has(idx)
      && String(member?.name ?? "").trim().toLocaleLowerCase("ru") === targetName);
    if (matchIndex >= 0) {
      usedExisting.add(matchIndex);
      matchedByRow.set(row.index, existing[matchIndex]);
    }
  }
  if (parsedRows.length === existing.length) {
    for (const row of parsedRows) {
      if (!matchedByRow.has(row.index) && !usedExisting.has(row.index) && existing[row.index]) {
        usedExisting.add(row.index);
        matchedByRow.set(row.index, existing[row.index]);
      }
    }
  }

  const members = [];
  for (const row of parsedRows) {
    const { parts, name } = row;
    const prior = matchedByRow.has(row.index) ? clone(matchedByRow.get(row.index)) : {};
    const background = parts[1] !== undefined && parts[1] !== "" ? parts[1] : (prior.background || "переселенец");
    const hasPriorAge = prior.age !== undefined && prior.age !== null && prior.age !== "";
    const parsedAge = parts[2] !== undefined && parts[2] !== "" ? Number(parts[2]) : (hasPriorAge ? Number(prior.age) : NaN);
    const age = Number.isFinite(parsedAge) && parsedAge >= 0 ? Math.min(120, Math.floor(parsedAge)) : 28;
    const race = parts[3] !== undefined && parts[3] !== "" ? parts[3] : (prior.race || "Человек");
    const traitsText = parts[4] !== undefined ? parts[4] : String(prior.traitsText ?? "");
    members.push({
      ...prior,
      name,
      background,
      age,
      race,
      traitsText
    });
  }
  return { ok: true, members };
}

function arrivalFormHtml({
  mode = "add",
  title = "",
  kind = "solo",
  indivisible = true,
  publicHook = "",
  gmSecret = "",
  membersText = "",
  showResetVotes = false
} = {}) {
  const kindOptions = [
    ["solo", "Одиночка"],
    ["family", "Семья"],
    ["party", "Артель / группа"]
  ].map(([value, label]) => `<option value="${value}" ${kind === value ? "selected" : ""}>${label}</option>`).join("");
  return `
    <div class="fbls-arrivals-dialog-form fbls-stack">
      <label class="fbls-field">
        <span>Заголовок карточки (необязательно)</span>
        <input type="text" name="title" value="${escapeHtml(title)}" maxlength="160" placeholder="Оставьте пустым — заполнится из имени" />
      </label>
      <div class="fbls-arrivals-dialog-row">
        <label class="fbls-field">
          <span>Тип группы</span>
          <select name="kind">${kindOptions}</select>
        </label>
        <label class="fbls-field fbls-arrivals-checkbox">
          <input type="checkbox" name="indivisible" ${indivisible ? "checked" : ""} />
          <span>Неделимая группа (для 2+ чел.)</span>
        </label>
      </div>
      <label class="fbls-field">
        <span>Публичный повод / описание (видно игрокам)</span>
        <textarea name="publicHook" rows="2" maxlength="1000" placeholder="Кто они и зачем пришли в поселение">${escapeHtml(publicHook)}</textarea>
      </label>
      <label class="fbls-field">
        <span>Секрет ГМа (скрыто от игроков)</span>
        <textarea name="gmSecret" rows="2" maxlength="1000" placeholder="Скрытые мотивы, связь с фракцией, сюжетный крючок">${escapeHtml(gmSecret)}</textarea>
      </label>
      <label class="fbls-field">
        <span>Участники (1–${MAX_ARRIVAL_MEMBERS_PER_GROUP}, по одному в строке: Имя | Прошлое | Возраст | Раса | Черты)</span>
        <textarea name="membersLines" rows="4" placeholder="Марта Келлер | кузнец | 32 | Человек | Трудолюбивый">${escapeHtml(membersText)}</textarea>
      </label>
      ${mode === "add" ? `
        <div class="fbls-arrivals-dialog-row">
          <label class="fbls-field fbls-arrivals-checkbox">
            <input type="checkbox" name="publish" />
            <span>Сразу опубликовать на голосование</span>
          </label>
          <label class="fbls-field fbls-arrivals-checkbox">
            <input type="checkbox" name="openForPlayers" />
            <span>Показать окно игрокам</span>
          </label>
        </div>
      ` : ""}
      ${showResetVotes ? `
        <label class="fbls-field fbls-arrivals-checkbox">
          <input type="checkbox" name="resetVotes" />
          <span>Сбросить текущие голоса игроков</span>
        </label>
      ` : ""}
    </div>
  `;
}

async function promptArrivalGroupForm(config = {}) {
  const DialogV2 = foundryDialogV2();
  if (!DialogV2?.prompt) return null;
  return DialogV2.prompt({
    classes: ["fbl-skyhold", "fbl-skyhold-arrival-dialog"],
    window: { title: config.dialogTitle || "Группа прибывших" },
    content: arrivalFormHtml(config),
    ok: {
      label: config.okLabel || "Сохранить",
      icon: "fa-solid fa-check",
      callback: (_event, button) => {
        const form = button.form;
        return {
          title: String(form?.elements?.namedItem?.("title")?.value ?? "").trim(),
          kind: String(form?.elements?.namedItem?.("kind")?.value ?? "solo").trim(),
          indivisible: Boolean(form?.elements?.namedItem?.("indivisible")?.checked),
          publicHook: String(form?.elements?.namedItem?.("publicHook")?.value ?? "").trim(),
          gmSecret: String(form?.elements?.namedItem?.("gmSecret")?.value ?? "").trim(),
          membersLines: String(form?.elements?.namedItem?.("membersLines")?.value ?? ""),
          publish: Boolean(form?.elements?.namedItem?.("publish")?.checked),
          openForPlayers: Boolean(form?.elements?.namedItem?.("openForPlayers")?.checked),
          resetVotes: Boolean(form?.elements?.namedItem?.("resetVotes")?.checked)
        };
      }
    },
    rejectClose: false
  });
}

async function promptDecisionDialog(group, decision, housing) {
  const DialogV2 = foundryDialogV2();
  if (!DialogV2?.prompt) return { note: "" };
  const isAccept = decision === "accept";
  const count = group?.members?.length ?? 0;
  const warning = isAccept ? liveHousingWarning(count, housing.freeBeds) : "";
  const indivisibleNote = group?.indivisible && count > 1
    ? `<p class="fbls-muted-text">Неделимая группа: все ${count} чел. будут ${isAccept ? "приняты" : "отклонены"} вместе.</p>`
    : "";
  return DialogV2.prompt({
    classes: ["fbl-skyhold", "fbl-skyhold-arrival-dialog"],
    window: { title: isAccept ? "Принять прибывших в поселение" : "Отклонить заявку прибывших" },
    content: `
      <div class="fbls-arrivals-dialog-form fbls-stack">
        <p><strong>${escapeHtml(group?.title || "Прибывшие")}</strong> (${count} чел.)</p>
        ${indivisibleNote}
        ${warning ? `<p class="fbls-callout warning">${escapeHtml(warning)}</p>` : ""}
        <label class="fbls-field">
          <span>Комментарий в архив (необязательно)</span>
          <input type="text" name="note" maxlength="400" placeholder="${isAccept ? "Например: поселены в казарме" : "Например: нет коек или не прошли проверку"}" />
        </label>
      </div>
    `,
    ok: {
      label: isAccept ? "Принять в поселение" : "Отклонить",
      icon: isAccept ? "fa-solid fa-user-check" : "fa-solid fa-user-xmark",
      callback: (_event, button) => ({
        note: String(button.form?.elements?.namedItem?.("note")?.value ?? "").trim()
      })
    },
    rejectClose: false
  });
}

async function confirmDismissDialog(group) {
  const DialogV2 = foundryDialogV2();
  if (!DialogV2?.confirm) return true;
  return Boolean(await DialogV2.confirm({
    classes: ["fbl-skyhold", "fbl-skyhold-arrival-dialog"],
    window: { title: "Удалить заявку прибывших" },
    content: `<p>Удалить «<strong>${escapeHtml(group?.title || "Прибывшие")}</strong>» без записи в архив?</p>`,
    yes: { label: "Удалить", icon: "fa-solid fa-trash" },
    no: { label: "Отмена" },
    rejectClose: false
  }));
}

function currentHoldingAndRevision(holdingId) {
  const data = SkyholdData.view();
  const holding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === String(holdingId ?? "")) ?? null;
  return { data, holding, revision: Number(data?.meta?.revision ?? 0) };
}

async function submitArrivalOperation(host, { holdingId, action, payload = {}, operationId = "", expectedRevision = null }) {
  if (host._arrivalsBusy) return null;
  host._arrivalsBusy = true;
  host._arrivalsError = "";
  host.requestRender?.({ focus: false });
  const opId = String(operationId || makeId("arrival", 20));
  const revision = Number.isSafeInteger(expectedRevision) ? expectedRevision : currentHoldingAndRevision(holdingId).revision;
  try {
    const result = await requestArrivalOperation({
      operationId: opId,
      holdingId,
      expectedRevision: revision,
      action,
      payload
    });
    if (!result?.ok) {
      host._pendingArrivalRetry = null;
      host._arrivalsError = String(result?.reason || "Действие со списком прибывших не выполнено.");
      return result;
    }
    host._pendingArrivalRetry = null;
    host._arrivalsError = "";
    return result;
  } catch (error) {
    if (error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN) {
      host._pendingArrivalRetry = { operationId: opId, holdingId, expectedRevision: revision, action, payload };
      host._arrivalsError = String(error.message || "Ответ ГМа не получен: исход неизвестен. Нажмите «Повторить проверку» или обновите окно.");
    } else if (error?.code === COMMAND_ERROR.CONFLICT) {
      host._pendingArrivalRetry = null;
      host._arrivalsError = "";
      globalThis.ui?.notifications?.warn?.(error.message || "Данные поселения обновились — повторите действие.");
    } else {
      host._pendingArrivalRetry = null;
      host._arrivalsError = String(error?.message || "Не удалось выполнить действие со списком прибывших.");
    }
    return null;
  } finally {
    host._arrivalsBusy = false;
    host.requestRender?.({ focus: false });
  }
}

export async function handleArrivalsBoardAction(host, action, element, { holdingId } = {}) {
  const id = String(holdingId || host?.holdingId || "").trim();
  if (!id) return false;
  const isGM = Boolean(globalThis.game?.user?.isGM);

  if (action === "arrival-retry") {
    const pending = host._pendingArrivalRetry;
    if (!pending || String(pending.holdingId ?? "") !== id) return true;
    await submitArrivalOperation(host, pending);
    return true;
  }

  if (action === "arrival-toggle-archive") {
    if (!isGM) return true;
    host.showArrivalArchive = !host.showArrivalArchive;
    host.requestRender?.({ focus: false });
    return true;
  }

  if (host._arrivalsBusy) return true;

  if (action === "arrival-vote") {
    const groupId = String(element?.dataset?.groupId ?? "").trim();
    const choice = String(element?.dataset?.choice ?? "").trim();
    const current = String(element?.dataset?.currentVote ?? "").trim();
    if (!groupId || !choice) return true;
    const nextChoice = current === choice ? "clear" : choice;
    await submitArrivalOperation(host, {
      holdingId: id,
      action: "vote",
      payload: { groupId, choice: nextChoice }
    });
    return true;
  }

  if (!isGM) return false;

  if (action === "arrival-publish") {
    const publishAll = element?.dataset?.publishAll === "1";
    const groupId = String(element?.dataset?.groupId ?? "").trim();
    const notify = element?.dataset?.notifyPlayers === "1";
    const result = await submitArrivalOperation(host, {
      holdingId: id,
      action: "publish",
      payload: {
        ...(publishAll ? {} : { groupId }),
        openForPlayers: notify
      }
    });
    if (result?.ok) {
      if (notify && Array.isArray(result.publishedIds) && result.publishedIds.length) {
        emitArrivalsPublished({ holdingId: id, groupIds: result.publishedIds });
        globalThis.ui?.notifications?.info?.(`Опубликовано групп: ${result.publishedIds.length}. Игрокам отправлено уведомление.`);
      } else {
        globalThis.ui?.notifications?.info?.(result.summary || "Опубликовано для голосования.");
      }
    }
    return true;
  }

  if (action === "arrival-notify-players") {
    const { holding } = currentHoldingAndRevision(id);
    const openIds = (holding?.people?.arrivals ?? [])
      .filter((group) => group?.status === "open")
      .map((group) => String(group.id));
    if (!openIds.length) {
      globalThis.ui?.notifications?.warn?.("Сначала опубликуйте хотя бы одну заявку для игроков.");
      return true;
    }
    const sent = emitArrivalsPublished({ holdingId: id, groupIds: openIds });
    if (sent) globalThis.ui?.notifications?.info?.("Игрокам отправлено приглашение открыть голосование по прибывшим.");
    else globalThis.ui?.notifications?.warn?.("Socket недоступен: уведомление игрокам не отправлено.");
    return true;
  }

  if (action === "arrival-decide") {
    const groupId = String(element?.dataset?.groupId ?? "").trim();
    const decision = String(element?.dataset?.decision ?? "").trim();
    if (!groupId || !["accept", "reject"].includes(decision)) return true;
    const { holding } = currentHoldingAndRevision(id);
    const group = (holding?.people?.arrivals ?? []).find((row) => String(row?.id ?? "") === groupId);
    if (!group) return true;
    const answer = await promptDecisionDialog(group, decision, holdingHousingAvailability(holding));
    if (!answer) return true;
    const result = await submitArrivalOperation(host, {
      holdingId: id,
      action: "decide",
      payload: { groupId, decision, note: answer.note }
    });
    if (result?.ok) globalThis.ui?.notifications?.info?.(result.summary || "Решение применено.");
    return true;
  }

  if (action === "arrival-dismiss") {
    const groupId = String(element?.dataset?.groupId ?? "").trim();
    if (!groupId) return true;
    const { holding } = currentHoldingAndRevision(id);
    const group = (holding?.people?.arrivals ?? []).find((row) => String(row?.id ?? "") === groupId);
    if (!group) return true;
    const confirmed = await confirmDismissDialog(group);
    if (!confirmed) return true;
    const result = await submitArrivalOperation(host, {
      holdingId: id,
      action: "dismiss",
      payload: { groupId }
    });
    if (result?.ok) globalThis.ui?.notifications?.info?.(result.summary || "Заявка удалена.");
    return true;
  }

  if (action === "arrival-expire") {
    const result = await submitArrivalOperation(host, {
      holdingId: id,
      action: "expire",
      payload: {}
    });
    if (result?.ok) globalThis.ui?.notifications?.info?.(result.summary || "Просроченные заявки проверены.");
    return true;
  }

  if (action === "arrival-add-custom") {
    const form = await promptArrivalGroupForm({
      mode: "add",
      dialogTitle: "Добавить сюжетного прибывшего или группу",
      okLabel: "Добавить",
      kind: "solo",
      indivisible: true
    });
    if (!form) return true;
    const parsed = parseArrivalMemberLines(form.membersLines);
    if (!parsed.ok) {
      host._arrivalsError = parsed.reason;
      host.requestRender?.({ focus: false });
      return true;
    }
    const publishNow = Boolean(form.publish || form.openForPlayers);
    const result = await submitArrivalOperation(host, {
      holdingId: id,
      action: "add-custom",
      payload: {
        title: form.title,
        kind: parsed.members.length > 1 ? (form.kind === "solo" ? "party" : form.kind) : "solo",
        indivisible: parsed.members.length > 1 ? form.indivisible : false,
        publicHook: form.publicHook,
        gmSecret: form.gmSecret,
        source: "gm",
        sourceLabel: "Добавлено ГМом",
        publish: publishNow,
        openForPlayers: Boolean(form.openForPlayers),
        members: parsed.members
      }
    });
    if (result?.ok) {
      if (form.openForPlayers && result.groupId) {
        emitArrivalsPublished({ holdingId: id, groupIds: [result.groupId] });
      }
      globalThis.ui?.notifications?.info?.(result.summary || "Группа добавлена.");
    }
    return true;
  }

  if (action === "arrival-edit") {
    const groupId = String(element?.dataset?.groupId ?? "").trim();
    if (!groupId) return true;
    const { holding } = currentHoldingAndRevision(id);
    const group = (holding?.people?.arrivals ?? []).find((row) => String(row?.id ?? "") === groupId);
    if (!group) return true;
    const voteSummary = summarizeArrivalVotes(group);
    const form = await promptArrivalGroupForm({
      mode: "edit",
      dialogTitle: `Изменить заявку: ${group.title}`,
      okLabel: "Сохранить",
      title: group.title,
      kind: group.kind,
      indivisible: (group.members?.length ?? 0) > 1 ? group.indivisible : true,
      publicHook: group.publicHook,
      gmSecret: group.gmSecret,
      membersText: serializeMembersToLines(group.members),
      showResetVotes: group.status === "open" && voteSummary.total > 0
    });
    if (!form) return true;
    const parsed = parseArrivalMemberLines(form.membersLines, group.members);
    if (!parsed.ok) {
      host._arrivalsError = parsed.reason;
      host.requestRender?.({ focus: false });
      return true;
    }
    const result = await submitArrivalOperation(host, {
      holdingId: id,
      action: "edit",
      payload: {
        groupId,
        title: form.title,
        kind: parsed.members.length > 1 ? (form.kind === "solo" ? "party" : form.kind) : "solo",
        indivisible: parsed.members.length > 1 ? form.indivisible : false,
        publicHook: form.publicHook,
        gmSecret: form.gmSecret,
        resetVotes: form.resetVotes,
        members: parsed.members
      }
    });
    if (result?.ok) globalThis.ui?.notifications?.info?.(result.summary || "Группа обновлена.");
    return true;
  }

  return false;
}
