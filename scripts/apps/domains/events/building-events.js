import { canReadConstructionCrew, canReadResident } from "../../../data/access-guard.js";
import { constructionCrewEligibility } from "../../../engines/economy/construction-stages.js";
// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { SkyholdData } from "../../../data/store.js";
import { traitBadges } from "../../../generators/trait-definitions.js";
import { openBuildingWindow } from "../../lazy-apps.js";
import { escapeHtml, rollD6Pool } from "../../../core/helpers.js";
import { assignResidentsToFreeHousing } from "../../../engines/housing/assignment.js";
import { rememberApplicationFocusReturn, restoreApplicationFocus } from "../../common/window-focus-keeper.js";
import { createHoldingChatMessage, foundryChatSpeaker } from "../../../integrations/foundry-runtime.js";

function hasTraitValue(person = {}, name = "") {
  const target = String(name ?? "").trim().toLowerCase();
  if (!target) return false;
  return traitBadges(person?.traitsText ?? person?.traits).some((trait) => String(trait.name ?? "").trim().toLowerCase() === target);
}

function builderRerollMonthKey(holding = {}) {
  const key = String(holding?.gm?.calendaria?.lastDateKey ?? "").trim();
  const match = key.match(/^(-?\d+)\D+(\d+)/);
  if (match) return `${match[1]}-${match[2]}`;
  const date = new Date();
  return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}`;
}

function rawCrewForPrepared(holding = {}, crew = {}) {
  const id = String(crew?.id ?? "");
  if (!Array.isArray(holding.constructionCrews)) holding.constructionCrews = [];
  return holding.constructionCrews.find((item) => String(item.id ?? "") === id) ?? null;
}

function applyBuilderRerollIfAvailable(holding = {}, crew = {}, dicePool = 1, firstRolls = []) {
  const leader = crew?.leader ?? null;
  if (!leader || !hasTraitValue(leader, "Builder")) return { rolls: firstRolls, used: false, note: "" };
  const rawCrew = rawCrewForPrepared(holding, crew);
  if (!rawCrew) return { rolls: firstRolls, used: false, note: "" };
  const monthKey = builderRerollMonthKey(holding);
  if (String(rawCrew.builderRerollMonth ?? "") === monthKey) return { rolls: firstRolls, used: false, note: `Builder уже использован в этом месяце (${monthKey}).` };
  const secondRolls = rollD6Pool(Math.max(1, dicePool));
  const firstSuccesses = firstRolls.filter((value) => value >= 6).length;
  const secondSuccesses = secondRolls.filter((value) => value >= 6).length;
  rawCrew.builderRerollMonth = monthKey;
  rawCrew.builderRerollLastLeaderId = String(leader.id ?? "");
  rawCrew.builderRerollLastAt = new Date().toISOString();
  if (secondSuccesses > firstSuccesses) return { rolls: secondRolls, used: true, note: `Builder: ${leader.name || "лидер"} перебросил кубы строительства за ${monthKey}. Было ${firstSuccesses}, стало ${secondSuccesses}.` };
  return { rolls: firstRolls, used: true, note: `Builder: ${leader.name || "лидер"} перебросил кубы строительства за ${monthKey}, но оставлен первый результат (${firstSuccesses} против ${secondSuccesses}).` };
}

function diceTextHtml(rolls = []) {
  return rolls.map((roll) => roll === 6 ? `<strong>${roll}</strong>` : String(roll)).join(", ");
}

export const BuildingEventActions = {
  click: {
    "open-building-editor": "_onOpenBuildingEditor",
    "auto-assign-housing": "_onAutoAssignHousing",
    "roll-construction-crew": "_onRollConstructionCrew"
  },
  publicClick: [
    "open-building-editor",
    "auto-assign-housing"
  ]
};

export const BuildingEventDomain = {

async _onOpenBuildingEditor(event) {
  if (event.target?.closest?.("button, input, textarea, select, a")) return;
  const buildingId = event.currentTarget?.dataset?.id;
  if (!buildingId) return;
  const focus = rememberApplicationFocusReturn(this, event.currentTarget);
  return openBuildingWindow({ holdingId: this.activeHoldingId, buildingId,
    returnTo: () => restoreApplicationFocus({ _applicationFocusReturn: focus }, { root: this.element }) });
},

_autoAssignResidentsToHousing(holding) {
  return assignResidentsToFreeHousing(holding, {
    isResidentialBuilding: (building) => this._isResidentialBuilding(building)
  });
},

async _onAutoAssignHousing(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;
  try {
    const result = await this._updateActiveHolding((holding) => {
      return this._autoAssignResidentsToHousing(holding);
    }, { reason: "building:auto-assign-housing" });
    if (!result) return;
    this.activeTab = "buildings";
    this.requestRender();
    ui.notifications.info(result.message);
  } catch (error) {
    console.error("FBL Skyhold | Failed to auto-assign housing", error);
    ui.notifications.error("Не удалось автораспределить жителей по домам. Подробности в консоли.");
  }
},

async _onRollConstructionCrew(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this._canEditBuildings()) return;

  const crewId = event.currentTarget?.dataset?.crewId || null;
  const result = await this._updateActiveHolding((holding) => {
    const crew = this._constructionCrew(holding, crewId);
    const gate = constructionCrewEligibility({ holding, crewId: crew.id, crew });
    if (!gate.ok || !crew.leaderReady || !(crew.count >= 2 && crew.dice > 0)) {
      return SkyholdData.skipTransaction({ ok: false, message: crew.rollBlockedReason || gate.message || "Для броска нужны доступный руководитель и положительный пул костей." });
    }
    const player = { isGM: false };
    const gmOnly = !canReadConstructionCrew(holding, crew, player)
      || [...crew.members, crew.leader].filter(Boolean).some((person) => !canReadResident(person, player));

    const dicePool = Math.max(1, crew.dice);
    const firstRolls = rollD6Pool(dicePool);
    const reroll = applyBuilderRerollIfAvailable(holding, crew, dicePool, firstRolls);
    const rolls = reroll.rolls;
    const successes = rolls.filter((value) => value >= 6).length;
    const details = crew.members.map((person) => `<li>${escapeHtml(person.name)}: ${person.contribution}к6${person.contributionReasons ? ` — ${escapeHtml(person.contributionReasons)}` : ""}</li>`).join("");
    const chat = {
      ok: true,
      holdingName: holding.name || "Владение",
      holdingVisibility: holding.visibility,
      gmOnly,
      crewName: crew.name || "Стройбригада",
      rawDice: crew.rawDice,
      moraleMod: crew.moraleMod,
      moraleReason: crew.moraleReason,
      dice: crew.dice,
      diceText: diceTextHtml(rolls),
      successes,
      rerollNote: reroll.note,
      details
    };
    return reroll.used ? chat : SkyholdData.skipTransaction(chat);
  }, { reason: "building:roll-construction-crew" });

  if (!result?.ok) {
    if (result?.message) ui.notifications.warn(result.message);
    return;
  }

  await createHoldingChatMessage({ visibility: result.holdingVisibility }, {
    speaker: foundryChatSpeaker({ alias: result.holdingName }),
    content: `
      <div class="fbls-chat-card">
        <h3>${escapeHtml(result.crewName)}</h3>
        <p><strong>Пул:</strong> ${result.rawDice}к6, довольство ${result.moraleMod > 0 ? "+" : ""}${result.moraleMod} (${escapeHtml(result.moraleReason)}) = ${result.dice}к6</p>
        <p><strong>Кости:</strong> ${result.diceText}</p>
        <p><strong>Успехи:</strong> ${result.successes}</p>
        ${result.rerollNote ? `<p><strong>Builder:</strong> ${escapeHtml(result.rerollNote)}</p>` : ""}
        ${result.details ? `<ul>${result.details}</ul>` : ""}
      </div>
    `
  }, { gmOnly: result.gmOnly });
}
};
