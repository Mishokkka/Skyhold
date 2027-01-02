// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { raiseApplicationWindow } from "../../common/window-focus-keeper.js";
import { createHolding } from "../../../data/holding-factory.js";
import { prepareOverviewJump } from "../../common/overview-links.js";
import { SkyholdData } from "../../../data/store.js";
import { daysOffConflictSummary } from "../../../data/labor-budget.js";
import { findReadableHoldingEntry, readableHeaderHolding } from "../../../data/access-guard.js";
import { normalizeBelief } from "../../../generators/resident-rules.js";
import { SkyholdCrewEditor } from "../../editors/crew-editor.js";
import { openArrivalsApp, openMarketApp, openBankApp, openMassCombatApp, openPoliticsApp, openPoliticsBalanceEditor } from "../../lazy-apps.js";
import { escapeHtml, fieldValue, rollD6Pool } from "../../../core/helpers.js";
import { createHoldingChatMessage, foundryChatSpeaker, foundryDialogV2, renderFoundryFilePicker } from "../../../integrations/foundry-runtime.js";
import { filterStorageSearchRows } from "../../../engines/storage/search.js";

function createStorageSearchResultButton(row = {}) {
  const documentRef = globalThis.document;
  if (!documentRef?.createElement) return null;
  const button = documentRef.createElement("button");
  button.type = "button";
  button.dataset.action = "storage-search-result";
  button.dataset.storageSubtab = String(row.subtab ?? "resources");
  button.dataset.roomId = String(row.roomId ?? "outdoors");
  button.dataset.storageTargetId = String(row.id ?? "");

  const icon = documentRef.createElement("i");
  icon.className = String(row.icon ?? "fa-solid fa-box");
  const text = documentRef.createElement("span");
  const title = documentRef.createElement("strong");
  title.textContent = String(row.title ?? "");
  const meta = documentRef.createElement("small");
  meta.textContent = `${String(row.roomLabel ?? "")} · ${String(row.meta ?? "")}`;
  text.append(title, meta);
  const arrow = documentRef.createElement("i");
  arrow.className = "fa-solid fa-arrow-right";
  button.append(icon, text, arrow);
  return button;
}

export function normalizeGmTab(value) {
  return ["management", "settlement", "world", "maintenance"].includes(value) ? value : "management";
}

export const NavigationEventActions = {
  click: {
    "gm-subtab": "_onSwitchGmTab",
    "people-subtab": "_onPeopleSubtab",
    tab: "_onTabClick",
    "special-subtab": "_onSpecialSubtab",
    "open-market": "_onOpenMarket",
    "open-banks": "_onOpenBanks",
    "open-arrivals": "_onOpenArrivals",
    "open-politics": "_onOpenPolitics",
    "open-politics-balance": "_onOpenPoliticsBalance",
    "roll-holding-stat": "_onRollHoldingStat",
    "show-morale-help": "_onShowMoraleHelp",
    "open-crew-editor": "_onOpenCrewEditor",
    "storage-subtab": "_onStorageSubtab",
    "storage-room-tab": "_onStorageRoomTab",
    "storage-search-result": "_onStorageSearchResult",
    "create-holding": "_onCreateHolding",
    "delete-holding": "_onDeleteHolding",
    "edit-holding-name": "_onEditHoldingName",
    "toggle-holding-visibility": "_onToggleHoldingVisibility",
    "pick-file": "_onPickFile"
  },
  publicClick: [
    "people-subtab",
    "tab",
    "special-subtab",
    "open-market",
    "open-banks",
    "open-arrivals",
    "open-politics",
    "roll-holding-stat",
    "show-morale-help",
    "open-crew-editor",
    "storage-subtab",
    "storage-room-tab",
    "storage-search-result"
  ]
};

export const NavigationEventDomain = {
async _onOpenArrivals(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this.activeHoldingId) return;
  await openArrivalsApp({ holdingId: this.activeHoldingId });
},

async _onOpenPolitics(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this.activeHoldingId) return;
  await openPoliticsApp({ holdingId: this.activeHoldingId, owner: this });
},

async _onOpenPoliticsBalance(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM || !this.activeHoldingId) return;
  await openPoliticsBalanceEditor({ holdingId: this.activeHoldingId });
},

async _onOpenMarket(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this.activeHoldingId) return;
  await openMarketApp({ holdingId: this.activeHoldingId });
},

async _onOpenBanks(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!this.activeHoldingId) return;
  await openBankApp({ holdingId: this.activeHoldingId });
},

async _onOpenCrewEditor(event) {
  event.preventDefault();
  event.stopPropagation();
  const editor = new SkyholdCrewEditor({ holdingId: this.activeHoldingId });
  await editor.render({ force: true, focus: true });
  if (editor.rendered) await raiseApplicationWindow(editor);
},

async _onRollHoldingStat(event) {
  event.preventDefault();
  event.stopPropagation();
  const stat = event.currentTarget?.dataset?.stat;
  const data = SkyholdData.get();
  const { holding } = findReadableHoldingEntry(data, this.activeHoldingId, { fallback: false });
  if (!holding || !stat) return;
  if (stat === "defense") {
    try {
      await openMassCombatApp({ holdingId: holding.id });
    } catch (error) {
      console.error("FBL Skyhold | Failed to open mass combat window", error);
      ui.notifications?.error?.("Не удалось открыть окно битвы за владение. Подробности в консоли.");
    }
    return;
  }
  if (stat === "reputation" && game.user?.isGM && typeof this._postReputationEventRoll === "function") {
    return this._postReputationEventRoll(holding);
  }

  const label = "Репутация";
  const value = Math.max(0, this._safeNumber(this._reputationSummary(readableHeaderHolding(holding)).total, 0));
  if (!value) { ui.notifications.warn(`${label}: 0к6.`); return; }
  const rolls = rollD6Pool(value);
  const successes = rolls.filter((roll) => roll >= 6).length;
  const diceText = rolls.map((roll) => roll >= 6 ? `<strong>${roll}</strong>` : String(roll)).join(", ");
  await createHoldingChatMessage(holding, {
    speaker: foundryChatSpeaker({ alias: holding.name || "Владение" }),
    content: `<div class="fbls-chat-card"><h3>${label}: ${value}к6</h3><p><strong>Кости:</strong> ${diceText}</p><p><strong>Успехи:</strong> ${successes}</p></div>`
  });
},


async _onShowMoraleHelp(event) {
  event.preventDefault();
  event.stopPropagation();
  const data = SkyholdData.get();
  const holding = readableHeaderHolding(findReadableHoldingEntry(data, this.activeHoldingId, { fallback: false }).holding);
  if (!holding) {
    globalThis.ui?.notifications?.warn?.("Поселение недоступно.");
    return;
  }

  const summary = this._moraleSummary(holding);
  const { rawMorale, state } = summary;
  const control = this._controlSummary(holding, rawMorale);
  const { moraleDialogOptions, renderMoraleDialog } = await import("../morale-dialog-presentation.js");
  const levels = [
    this._moraleState(-30),
    this._moraleState(-20),
    this._moraleState(-5),
    this._moraleState(5),
    this._moraleState(20),
    this._moraleState(30)
  ].map((row) => ({ ...row, current: summary.sources.population > 0 && row.css === state.css }));
  const isGm = Boolean(globalThis.game?.user?.isGM);
  const content = renderMoraleDialog({
    holdingName: holding.name || "Поселение",
    rawMorale,
    state,
    control,
    levels,
    sources: summary.sources,
    yieldPercent: isGm && summary.sources.population
      ? this._moraleState(holding.gm?.moraleSnapshot?.rawMorale ?? 0).yieldPercent
      : 0,
    isGm,
    residents: summary.residents,
    buildings: summary.buildings
  });
  await foundryDialogV2().wait(moraleDialogOptions(holding, content));
},

_onStorageSubtab(event) {
  event.preventDefault();
  const tab = event.currentTarget?.dataset?.storageTab || "resources";
  this.activeStorageTab = ["resources", "items", "accounting", "log"].includes(tab) ? tab : "resources";
  this.requestRender();
},

_onStorageRoomTab(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!["resources", "items"].includes(this.activeStorageTab)) this.activeStorageTab = "resources";
  this.activeStorageRoomId = this._normalizeStorageRoomId(event.currentTarget?.dataset?.roomId || "outdoors");
  this.requestRender();
},

_onStorageSearchInput(event) {
  this.storageSearchQuery = String(event.currentTarget?.value ?? "");
  this._applyStorageSearchFilter?.(this.element, this.storageSearchQuery);
},

_applyStorageSearchFilter(root = this.element, value = "") {
  const result = filterStorageSearchRows(this._storageSearchIndex ?? [], value);
  const panel = root?.querySelector?.("[data-storage-search-panel]");
  const list = root?.querySelector?.("[data-storage-search-list]");
  if (list?.replaceChildren) {
    const fragment = globalThis.document?.createDocumentFragment?.();
    for (const row of result.rows) {
      const button = createStorageSearchResultButton(row);
      if (button) fragment?.append?.(button);
    }
    list.replaceChildren(fragment);
  }
  if (panel) panel.hidden = !result.query;
  const count = root?.querySelector?.("[data-storage-search-count]");
  if (count) count.textContent = String(result.total);
  const summary = root?.querySelector?.("[data-storage-search-summary]");
  if (summary) summary.textContent = result.truncated
    ? `показаны первые ${result.rows.length} из ${result.total}`
    : "по всем помещениям";
  const empty = root?.querySelector?.("[data-storage-search-empty]");
  if (empty) empty.hidden = !result.query || result.total > 0;
  return result.total;
},

_onStorageSearchResult(event) {
  event.preventDefault();
  event.stopPropagation();
  this.activeStorageTab = event.currentTarget?.dataset?.storageSubtab === "items" ? "items" : "resources";
  this.activeStorageRoomId = this._normalizeStorageRoomId(event.currentTarget?.dataset?.roomId || "outdoors");
  this.storageSearchQuery = "";
  this._pendingStorageSearchTarget = {
    type: this.activeStorageTab,
    id: String(event.currentTarget?.dataset?.storageTargetId ?? "")
  };
  this.requestRender();
},

_flashStorageSearchTarget(root = this.element) {
  const pending = this._pendingStorageSearchTarget;
  this._pendingStorageSearchTarget = null;
  if (!pending?.id || !root?.querySelectorAll) return;
  const flash = () => {
    const target = Array.from(root.querySelectorAll("[data-storage-row-type][data-storage-row-id]"))
      .find((row) => row.dataset.storageRowType === pending.type && row.dataset.storageRowId === pending.id);
    if (!target) return;
    target.classList.remove("storage-search-hit");
    void target.offsetWidth;
    target.classList.add("storage-search-hit");
    target.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "smooth" });
    globalThis.setTimeout?.(() => target.classList.remove("storage-search-hit"), 2200);
  };
  if (globalThis.requestAnimationFrame) requestAnimationFrame(() => requestAnimationFrame(flash));
  else globalThis.setTimeout?.(flash, 0);
},

_onPeopleSubtab(event) {
  event.preventDefault();
  event.stopPropagation();
  this.activePeopleTab = event.currentTarget?.dataset?.peopleTab === "ship-crew" ? "ship-crew" : "living";
  this.editingPersonId = null;
  this.expandedPersonId = null;
  this.activeTab = "people";
  this.requestRender();
},

_onSwitchGmTab(event) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  if (!game.user?.isGM) return;
  this.activeGmTab = normalizeGmTab(event.currentTarget?.dataset?.gmTab);
  this.activeTab = "gm";
  this.requestRender({ focus: false });
},

_onSpecialSubtab(event) {
  event.preventDefault();
  event.stopPropagation();
  const tab = String(event.currentTarget?.dataset?.specialTab ?? "records");
  this.activeSpecialTab = ["records", "cemetery", "defense"].includes(tab) ? tab : "records";
  this.editingPersonId = null;
  this.expandedPersonId = null;
  this.activeTab = "special";
  this.requestRender();
},

_onTabClick(event) {
  event.preventDefault();
  const tab = event.currentTarget?.dataset?.fblsTab;
  if (!tab) return;
  if (event.currentTarget.dataset.overviewAlert && !prepareOverviewJump(this, event.currentTarget)) return;

  this.activeTab = tab;
  if (tab !== "people") {
    this.editingPersonId = null;
    this.expandedPersonId = null;
  }
  this.requestRender();
},

_onSelectHolding(event) {
  event.preventDefault();
  const holdingId = event.currentTarget?.value;
  if (!holdingId) return;

  this.activeHoldingId = holdingId;
  this.storageSearchQuery = "";
  this._pendingStorageSearchTarget = null;
  this.activeTab = "overview";
  this.editingPersonId = null;
  this.expandedPersonId = null;
  this.generatorPreview = [];
  this.generatorPreviewHoldingId = null;
  this.activeGeneratedPersonIndex = null;
  this.requestRender();
},

async _onFieldChange(event) {
  event.preventDefault();
  const field = event.currentTarget;
  const path = field.dataset.field;
  if (!path) return;
  const defenseField = /^holdings\.\d+\.gm\.defense\./.test(path) && field.closest?.("[data-defense-holding-id]");
  if (!defenseField && !this._canPlayerWriteFieldPath(path)) return;

  let value = fieldValue(field);
  if (field instanceof HTMLTextAreaElement && this._sanitizeTextBlock) value = this._sanitizeTextBlock(value);
  if (path.endsWith(".belief")) value = normalizeBelief(value);

  try {
    const storageField = /^holdings\.\d+\.storage\.(resources\.\d+\.(?:name|qty|forSale)|items\.\d+\.forSale)$/.exec(path)?.[1];
    if (storageField) {
      const [rowType, , property] = storageField.split(".");
      await this._onStorageRowFieldChange(field, rowType, property, value);
    } else if (/^catalog\.resources\.\d+\.[A-Za-z][A-Za-z0-9]*$/.test(path)) {
      if (!game.user?.isGM) return;
      await SkyholdData.transaction((data) => {
        foundry.utils.setProperty(data, path, value);
        return true;
      }, { reason: `resource-catalog:field:${path}`, scope: "catalog" });
    } else if (defenseField) {
      await this._onDefenseFieldChange(field, value);
    } else if (path.endsWith(".gm.labor.daysOffPerTenday")) {
      if (!game.user?.isGM) return;
      const snapshot = SkyholdData.view();
      const holdingId = this._activeWritableHoldingId(snapshot);
      const holding = snapshot.holdings.find((row) => String(row.id) === holdingId);
      if (!holding) return;
      const expectedRevision = snapshot.meta.revision;
      const summary = daysOffConflictSummary(holding, value);
      if (summary.hasConflicts) {
        const details = summary.conflicts.map((row) => `${escapeHtml(row.name)} · ${row.normalQd}+${row.overtimeQd} QD (лимит ${row.maxNormalQd}+${row.maxOvertimeQd})`);
        const confirmed = await this._confirmAction("Выходные за десятник",
          `Сохранить число выходных (${summary.daysOff})? Планы сверх бюджета сохранятся и остановятся до исправления.<br><br>${details.join("<br>")}`);
        if (!confirmed) { this.requestRender(); return; }
      }
      const updated = await this._updateActiveHoldingPath(path, summary.daysOff, { reason: `field:${path}`, holdingId, expectedRevision });
      if (!updated) this.requestRender();
    } else {
      const updated = await this._updateActiveHoldingPath(path, value, { reason: `field:${path}` });
      if (!updated) return;
    }
    // change-события приходят после завершения редактирования, поэтому безопасно
    // перерисовывать окно и сразу обновлять расчетные сводки, вкладки и бейджи.
    this.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Failed to update field", error);
    ui.notifications.error(path.startsWith("catalog.resources.") ? "Не удалось сохранить ресурс каталога. Подробности в консоли." : "Не удалось сохранить поле владения. Подробности в консоли.");
  }
},

async _confirmAction(title, content) {
  try {
    return await foundryDialogV2().confirm({
      classes: ["fbl-skyhold"],
      window: { title },
      content: `<p>${content}</p>`,
      modal: true
    });
  } catch (error) {
    console.warn("FBL Skyhold | Dialog confirmation failed, falling back to browser confirm", error);
  }

  return window.confirm(String(content).replace(/<[^>]*>/g, ""));
},

async _onPickFile(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const button = event.currentTarget;
  const target = String(button?.dataset?.filePickerTarget ?? "");
  const pickerType = String(button?.dataset?.filePickerType ?? "audio") || "audio";
  let field = null;
  if (target) {
    field = Array.from(this.element?.querySelectorAll?.("[data-field]") ?? []).find((input) => String(input.dataset.field ?? "") === target) ?? null;
  }
  field ||= button?.closest?.(".fbls-file-picker-row")?.querySelector?.("[data-field]");
  if (!field) return;
  const openPicker = (path = "") => {
    renderFoundryFilePicker({
      type: pickerType,
      current: path || "",
      callback: (picked) => {
        field.value = String(picked ?? "");
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
  };
  openPicker(String(field.value ?? ""));
},

async _promptText({ title = "Ввод", label = "Значение", value = "" } = {}) {
  const safeTitle = escapeHtml(title);
  const safeLabel = escapeHtml(label);
  const safeValue = escapeHtml(value);
  try {
      return await foundryDialogV2().prompt({
        classes: ["fbl-skyhold"],
        window: { title: safeTitle },
        content: `<form class="fbls-prompt-form"><label><span>${safeLabel}</span><input type="text" name="value" value="${safeValue}" autofocus /></label></form>`,
        ok: {
          label: "Сохранить",
          callback: (event, button) => {
            const form = button?.form ?? event?.target?.closest?.("form") ?? document.querySelector(".fbls-prompt-form");
            return String(form?.elements?.value?.value ?? value);
          }
        },
        rejectClose: false
      });
  } catch (error) {
    console.warn("FBL Skyhold | DialogV2 prompt failed, falling back to window.prompt", error);
  }
  return globalThis.window?.prompt?.(title, value);
},

async _onEditHoldingName(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const data = SkyholdData.get();
  const { holding } = findReadableHoldingEntry(data, this.activeHoldingId, { fallback: false });
  if (!holding) return;
  const current = String(holding.name ?? "");
  const raw = await this._promptText({ title: "Название владения", label: "Название", value: current });
  if (raw === null || raw === undefined) return;
  const next = String(raw).trim();
  if (!next || next === current || next.toLowerCase() === "ok") return;
  await SkyholdData.updateHolding(holding.id, (freshHolding) => {
    freshHolding.name = next;
  }, { reason: "holding:rename" });
  this.requestRender();
},

async _onToggleHoldingVisibility(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const data = SkyholdData.get();
  const { holding } = findReadableHoldingEntry(data, this.activeHoldingId, { fallback: false });
  if (!holding) return;
  await SkyholdData.updateHolding(holding.id, (freshHolding) => {
    freshHolding.visibility = freshHolding.visibility === "gm" ? "public" : "gm";
  }, { reason: "holding:toggle-visibility" });
  this.requestRender();
},

async _onCreateHolding(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;

  try {
    const holding = createHolding({ name: "Новое владение" });
    await SkyholdData.addHolding(holding);
    this.activeHoldingId = holding.id;
    this.activeTab = "overview";
    this.generatorPreview = [];
    this.generatorPreviewHoldingId = null;
    this.activeGeneratedPersonIndex = null;
    this.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Failed to create holding", error);
    ui.notifications.error("Не удалось создать владение. Подробности в консоли.");
  }
},

async _onDeleteHolding(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;

  const data = SkyholdData.get();
  const holding = data.holdings.find((item) => item.id === this.activeHoldingId);
  if (!holding) return;

  if (data.holdings.length <= 1) {
    ui.notifications.warn("Нельзя удалить последнее владение.");
    return;
  }

  const confirmed = await this._confirmAction("Удалить владение", `Удалить владение «${escapeHtml(holding.name)}»? Это нельзя отменить.`);
  if (!confirmed) return;

  try {
    await SkyholdData.deleteHolding(holding.id);
    this.activeHoldingId = null;
    this.activeTab = "overview";
    this.generatorPreview = [];
    this.generatorPreviewHoldingId = null;
    this.activeGeneratedPersonIndex = null;
    this.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Failed to delete holding", error);
    ui.notifications.error(error.code === "transport-obligations" ? error.message : "Не удалось удалить владение. Подробности в консоли.");
  }
}
};
