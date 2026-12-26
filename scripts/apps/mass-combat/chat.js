import { escapeHtml } from "../../core/helpers.js";
import { asInt, asNumber } from "./rules.js";
import { damageTrack, lossTrack, objectiveTrack } from "./tracks.js";

export function shortDiceLine(rolls = [], successes = 0) {
  const count = Array.isArray(rolls) ? rolls.length : 0;
  const n = asInt(successes, 0);
  const word = n === 1 ? "успех" : (n >= 2 && n <= 4 ? "успеха" : "успехов");
  return `${n} ${word}${count ? ` из ${count}к6` : ""}`;
}

function rollList(rolls = []) {
  if (!Array.isArray(rolls) || !rolls.length) return "-";
  return rolls.map((value) => Number(value) === 6 ? `<b>${value}</b>` : String(value)).join(", ");
}

function compactCounters(calc = {}) {
  const rows = Array.isArray(calc.counterRows) ? calc.counterRows : [];
  if (!rows.length) return "";
  return `<p class="fbls-battle-chat-counters"><strong>Контры:</strong> ${rows.slice(0, 4).map((row) => escapeHtml(row.text ?? "")).join("; ")}${rows.length > 4 ? `; ещё ${rows.length - 4}` : ""}.</p>`;
}

export function compactSources(calc = {}) {
  return (calc.sourceCards ?? [])
    .filter((row) => asNumber(row.defender, 0) || asNumber(row.attacker, 0))
    .map((row) => `<span title="${escapeHtml(row.hint ?? "")}"><i class="${escapeHtml(row.icon ?? "fa-solid fa-circle")}"></i> ${escapeHtml(row.label)} <b>${escapeHtml(row.defenderText)} / ${escapeHtml(row.attackerText)}</b></span>`)
    .join("");
}

export function roundChatContent(holding, state, calc, result, { publicOnly = false } = {}) {
  const title = state.title || `Битва за владение: ${holding.name || "владение"}`;
  const breachLine = calc.breachThreshold > 0 ? `${asInt(state.breachProgress, 0)}/${calc.breachThreshold}` : "-";
  const defenderLossTrack = lossTrack("Защитники", state.defenderLossSteps ?? state.defenderLosses, calc.defenderUnits);
  const attackerLossTrack = lossTrack("Нападающие", state.attackerLossSteps ?? state.attackerLosses, calc.attackerUnits);
  const currentDamageTrack = damageTrack(holding, state, calc);
  const currentObjectiveTrack = objectiveTrack(state, calc.scale);
  const sources = compactSources(calc);
  const casualtyText = publicOnly ? result.publicCasualtyText : result.casualtyText;
  const damageText = publicOnly ? result.publicDamageText : result.damageText;
  const dice = (rolls, successes) => publicOnly ? `<span>${asInt(successes, 0)} успехов</span>`
    : `<span>${shortDiceLine(rolls, successes)}</span><em>${rollList(rolls)}</em>`;
  return `
    <div class="fbls-chat-card fbls-battle-chat">
      <h3>${escapeHtml(title)} · раунд ${result.round}</h3>
      <p><strong>Угроза раунда:</strong> ${escapeHtml(calc.roundThreat?.label ?? "Штурм")} · цель: ${escapeHtml(state.objective || "не задана")} · ${escapeHtml(calc.scale.label)}</p>
      <div class="fbls-battle-chat-pools">
        <div><strong>Защитники</strong><b>${calc.defenderPool}к6</b>${dice(result.defenderRolls, result.defenderSuccesses)}</div>
        <div><strong>${escapeHtml(state.enemyName || "Нападающие")}</strong><b>${calc.attackerPool}к6</b>${dice(result.attackerRolls, result.attackerSuccesses)}</div>
      </div>
      ${sources ? `<p class="fbls-battle-chat-sources">${sources}</p>` : ""}
      ${compactCounters(calc)}
      <p><strong>Сила удара:</strong> по защитникам ${asInt(result.defenderImpact ?? result.defenderLossDelta, 0)}, по врагу ${asInt(result.attackerImpact ?? result.attackerLossDelta, 0)}. Итоговые потери меняются методами, планами и масштабом.</p>
      <p><strong>Итог:</strong> ${result.margin > 0 ? "+" : ""}${result.margin}. ${escapeHtml(result.result)}</p>
      <p><strong>Сдвиги:</strong> потери З +${result.defenderLossDelta}, В +${result.attackerLossDelta}; урон +${result.settlementDamageDelta}; брешь +${result.breachDelta}; часы цели ${result.objectiveDelta > 0 ? "+" : ""}${result.objectiveDelta}.</p>
      ${result.terminal?.finished ? `<p><strong>${escapeHtml(result.terminal.label)}:</strong> ${escapeHtml(result.terminal.reason)}</p>` : ""}
      ${casualtyText ? `<p><strong>Потери жителей:</strong> ${escapeHtml(casualtyText)}</p>` : ""}
      ${damageText ? `<p><strong>Повреждения:</strong> ${escapeHtml(damageText)}</p>` : ""}
      <p class="fbls-battle-chat-foot"><strong>Треки:</strong> З ${asInt(state.defenderLossSteps ?? state.defenderLosses, 0)}/${defenderLossTrack.threshold}; В ${asInt(state.attackerLossSteps ?? state.attackerLosses, 0)}/${attackerLossTrack.threshold}; урон ${asInt(state.settlementDamage, 0)}/${currentDamageTrack.threshold}; брешь ${breachLine}; цель ${asInt(state.objectiveProgress, 0)}/${currentObjectiveTrack.threshold}.</p>
    </div>
  `;
}
