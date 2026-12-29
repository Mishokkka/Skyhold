import { escapeHtml } from "../../core/helpers.js";

const MORALE_TONES = new Set(["riot", "bad", "low", "neutral", "hope", "home"]);

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function signed(value) {
  const total = Number(number(value, 0).toFixed(2));
  return `${total > 0 ? "+" : ""}${total}`;
}

function tone(value) {
  const key = String(value ?? "neutral");
  return MORALE_TONES.has(key) ? key : "neutral";
}

function summaryCard({ icon, label, value, note }) {
  return `<article class="fbls-morale-source">
    <i class="${escapeHtml(icon)}" aria-hidden="true"></i>
    <span>${escapeHtml(label)}<small>${escapeHtml(note)}</small></span>
    <strong>${escapeHtml(signed(value))}</strong>
  </article>`;
}

function renderThreshold(row = {}) {
  return `<article class="fbls-morale-level tone-${tone(row.css)}${row.current ? " is-current" : ""}">
    <div class="fbls-morale-level__title">
      <i class="${escapeHtml(row.icon || "fa-solid fa-face-meh")}" aria-hidden="true"></i>
      <strong>${escapeHtml(row.label || "Уровень")}</strong>
      ${row.current ? "<span>Сейчас</span>" : ""}
    </div>
    <b>${escapeHtml(row.range || "—")}</b>
    <p>${escapeHtml(row.notes || "—")} Скорость ремесла и выпуск урожая/надоев: ${signed(row.yieldPercent)}%.</p>
  </article>`;
}

function renderGmDetails(residents = [], buildings = []) {
  const residentRows = residents.map((row) => `<li>
    <span><strong>${escapeHtml(row.name || "Житель")}</strong><small>${escapeHtml((row.breakdown ?? []).join(" · ") || "Нет модификаторов")}</small></span>
    <b>${escapeHtml(signed(row.total))}</b>
  </li>`).join("");
  const buildingRows = buildings.map((row) => {
    let note = "Учтено полностью";
    if (row.leisure) note = `Досуг: мощность ${number(row.capacity)} × ${Math.round(number(row.diversityFactor, 1) * 100)}% = ${Number((number(row.capacity) * number(row.diversityFactor, 1)).toFixed(2))} мест; заведение №${number(row.rank, 1)} своего вида`;
    else if (row.repeated && !row.repeatAllowed) note = "Повторный эффект не учитывается";
    else if (row.repeated) note = row.raw === row.value
      ? "Повторный эффект разрешён"
      : `Повторный эффект разрешён; ${signed(row.raw)} скорректировано до ${signed(row.value)}`;
    else if (row.coverage < 1 && row.coverage >= 0) {
      note = row.coverageTarget > 0
        ? `Охват ${number(row.capacity, 0)} из ${number(row.coverageTarget, 0)}`
        : `Охват ${Math.round(number(row.coverage, 0) * 100)}%`;
    } else if (row.raw !== row.value) note = `${signed(row.raw)} скорректировано до ${signed(row.value)}`;
    return `<li>
      <span><strong>${escapeHtml(row.name || "Здание")}</strong><small>${escapeHtml(note)}</small></span>
      <b>${escapeHtml(signed(row.value))}</b>
    </li>`;
  }).join("");

  return `<details class="fbls-morale-details">
    <summary><i class="fa-solid fa-user-group" aria-hidden="true"></i> Жители по отдельности <span>${residents.length}</span></summary>
    <ul>${residentRows || "<li class=\"is-empty\">Нет живых жителей.</li>"}</ul>
  </details>
  <details class="fbls-morale-details">
    <summary><i class="fa-solid fa-building" aria-hidden="true"></i> Здания по отдельности <span>${buildings.length}</span></summary>
    <ul>${buildingRows || "<li class=\"is-empty\">Нет учитываемых зданий.</li>"}</ul>
  </details>`;
}

export function renderMoraleDialog(context = {}) {
  const rawMorale = number(context.rawMorale, 0);
  const state = context.state ?? {};
  const control = context.control ?? {};
  const sources = context.sources ?? {};
  const special = number(control.unrestOnlyControl);
  const dice = number(control.unrestDice);
  const risk = dice ? `${dice}к6 · ${number(control.unrestRiskPercent)}%` : "Нет риска";
  const pressure = number(control.unrestPressure, Math.ceil(Math.max(0, -number(control.disorderMorale, rawMorale)) / 5));
  let specialText = "";
  if (special < 0) specialText = `Специальный Контроль добавляет ${Math.abs(special)}к6 · `;
  else if (special > 0 && pressure <= 0) specialText = `Специальный Контроль (до ${special}к6) не потребовался · `;
  else if (special > 0) {
    const removed = Math.max(0, pressure - dice);
    const amount = removed < special ? `${removed} из ${special}` : special;
    const limited = rawMorale <= -30 && sources.population && dice === 1 && pressure <= special;
    specialText = `Специальный Контроль снимает ${amount}к6${limited ? " (при Бунтах остаётся минимум 1)" : ""} · `;
  }
  const forecast = signed(sources.population ? state.yieldPercent : 0);
  const yieldText = context.isGm
    ? `<span>Выпуск по прошлому десятнику (скорость ремесла, урожай и надои)</span>
       <strong>${signed(sources.population ? context.yieldPercent : 0)}%</strong>
       <span>При текущем уровне (прогноз): ${forecast}%</span>`
    : `<span>Выпуск при текущем уровне (прогноз)</span>
       <strong>${forecast}%</strong>
       <span>В расчёте десятника применяется итог прошлого десятника (скорость ремесла, урожай и надои)</span>`;
  const unrest = rawMorale >= 0 ? "<p>Беспорядки не ожидаются</p>" : `
      <div class="fbls-morale-control__facts">
        <span>Довольство <b>${rawMorale}</b></span> → <span>Защита <b>+${number(control.institutionalProtection)}</b></span> →
        <span>Для проверки <b>${number(control.disorderMorale, rawMorale)}</b></span>
      </div>
      <p>${specialText}Беспорядки: <b>${risk}</b></p>
      ${rawMorale <= -30 && sources.population ? "<strong>Бунты: остаётся минимум 1к6</strong>" : ""}
      <p class="fbls-morale-control__note">Контроль сдерживает выступления, но не делает жителей счастливее и не возвращает выпуск.</p>`;

  const sourceCards = [
    summaryCard({ icon: "fa-solid fa-people-group", label: "Люди", value: sources.people, note: `${number(sources.population, 0)} чел. · среднее × 10` }),
    summaryCard({ icon: "fa-solid fa-utensils", label: "Еда", value: sources.food, note: "рацион и разнообразие до +9" }),
    summaryCard({ icon: "fa-solid fa-music", label: "Досуг", value: sources.leisure, note: `потолок ${number(sources.caps?.leisureCap, 12)}` }),
    summaryCard({ icon: "fa-solid fa-building", label: "Службы", value: sources.services, note: `потолок ${number(sources.caps?.servicesCap, 10)}` }),
    summaryCard({ icon: "fa-solid fa-skull", label: "Вред", value: sources.harm, note: "без потолка" }),
    summaryCard({ icon: "fa-solid fa-crown", label: "Политика", value: sources.politics, note: "действующие эффекты" }),
    summaryCard({ icon: "fa-solid fa-wand-magic-sparkles", label: "Особое / ГМ", value: sources.specialAndGm, note: "особые и ручные эффекты" })
  ].join("");

  const levels = (context.levels ?? []).map(renderThreshold).join("");
  const gmDetails = context.isGm
    ? `<section class="fbls-morale-section fbls-morale-gm" aria-label="Подробности для ГМ">
        <header><span><i class="fa-solid fa-eye" aria-hidden="true"></i> Только ГМ</span><small>Источники показаны без изменения данных.</small></header>
        ${renderGmDetails(context.residents ?? [], context.buildings ?? [])}
      </section>`
    : "";

  return `<div class="fbls-morale-dialog__scroll">
    <section class="fbls-morale-hero tone-${tone(state.css)}" aria-label="Текущее довольство">
      <div class="fbls-morale-hero__value"><i class="${escapeHtml(state.icon || "fa-solid fa-face-smile")}" aria-hidden="true"></i><strong>${escapeHtml(String(rawMorale))}</strong></div>
      <div class="fbls-morale-hero__copy">
        <small>${escapeHtml(context.holdingName || "Поселение")}</small>
        <h2>${escapeHtml(state.label || "Довольство")}</h2>
        <p>${escapeHtml(state.notes || "—")}</p>
      </div>
      <span class="fbls-morale-hero__range">${escapeHtml(state.range || "—")}</span>
    </section>

    <section class="fbls-morale-section" aria-label="Из чего складывается довольство">
      <header><span><i class="fa-solid fa-chart-simple" aria-hidden="true"></i> Из чего складывается</span><small>Сумма всех действующих источников</small></header>
      <div class="fbls-morale-sources">${sourceCards}</div>
      <div class="fbls-morale-equation">
        ${yieldText}
      </div>
    </section>

    <section class="fbls-morale-section" aria-label="Проверка беспорядков">
      <header><span><i class="fa-solid fa-scale-balanced" aria-hidden="true"></i> Проверка беспорядков</span></header>
      ${unrest}
    </section>

    <section class="fbls-morale-section" aria-label="Шкала довольства">
      <header><span><i class="fa-solid fa-gauge-high" aria-hidden="true"></i> Шкала уровней</span><small>Текущий уровень выделен</small></header>
      <div class="fbls-morale-levels">${levels}</div>
    </section>
    ${gmDetails}
  </div>`;
}

export function moraleDialogOptions(holding = {}, content = "") {
  return {
    classes: ["fbl-skyhold", "fbl-skyhold-morale-dialog"],
    window: { title: `Довольство — ${holding?.name || "Поселение"}` },
    position: { width: 760 },
    content,
    // DialogV2 requires an action even when this read-only window hides its footer.
    buttons: [{ action: "close", label: "Закрыть" }],
    rejectClose: false
  };
}
