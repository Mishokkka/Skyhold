import { SkyholdData } from "../../../../data/store.js";
import { makeId } from "../../../../data/utils.js";
import { generateResidents } from "../../../../generators/resident-generator.js";
import { ageGroupFromAge, normalizeBelief, normalizeResidentAttribute, raceKeyFromRace, resolveCatalogRaceId } from "../../../../generators/resident-rules.js";
import { fieldValue } from "../../../../core/helpers.js";
import { foundryActorClass, resolveFoundryUuid } from "../../../../integrations/foundry-runtime.js";

export const ResidentGeneratorEventDomain = {
_onGeneratorFieldChange(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;

  const field = event.currentTarget;
  const key = field.dataset.generatorField;
  if (!key) return;

  let value = field.value;
  if (key === "quantity") {
    const parsed = Number(value);
    value = Number.isFinite(parsed) ? Math.max(1, Math.min(20, Math.floor(parsed))) : 3;
  }

  this.generatorConfig[key] = value;
  this.generatorPreview = [];
  this.generatorPreviewHoldingId = null;
  this.activeGeneratedPersonIndex = null;
  this.requestRender();
},

_onGenerateResidents(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;

  const data = SkyholdData.view();
  const holding = data.holdings.find((item) => item.id === this.activeHoldingId);
  if (!holding) { this._warnNoActiveHolding(); return; }
  this.generatorPreview = generateResidents({
    ...this.generatorConfig,
    holding, data, isGM: true
  }).map((person) => ({ ...person, _selected: true }));
  this.generatorPreviewHoldingId = holding.id;
  this.activeGeneratedPersonIndex = null;

  this.activeTab = "gm";
  this.requestRender();
},

_onGeneratedPersonFieldChange(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;
  const field = event.currentTarget;
  const index = Number(field?.dataset?.generatorPersonIndex);
  const key = String(field?.dataset?.generatorPersonField ?? "");
  if (!Number.isInteger(index) || index < 0 || !key || !this.generatorPreview?.[index]) return;
  let value = fieldValue(field);
  const attributeFields = new Set(["attributes.strength", "attributes.agility", "attributes.wits", "attributes.empathy"]);
  if (attributeFields.has(key)) {
    value = normalizeResidentAttribute(value, 3);
  } else if (["age", "moraleBase", "moraleWork", "moraleHome", "moraleManual"].includes(key)) {
    const parsed = Number(value);
    value = Number.isFinite(parsed) ? parsed : 0;
  } else if (key === "wageDailyOverrideCopper") {
    const raw = String(value ?? "").trim();
    const parsed = raw === "" ? null : Number(raw);
    value = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  if (key === "_selected") value = Boolean(value);
  const person = this.generatorPreview[index];
  const previousRace = key === "race" ? String(person.race ?? "").trim() : "";
  const previousRaceKey = key === "race" ? raceKeyFromRace(person.race, person.subrace, person.raceId) : "";
  if (key.includes(".")) foundry.utils.setProperty(person, key, value);
  else person[key] = value;
  if (key === "belief") person.belief = normalizeBelief(value);
  if (key === "race") {
    const nextRace = String(value ?? "").trim();
    if (nextRace.toLowerCase() !== previousRace.toLowerCase()) {
      const racesCatalog = (globalThis.game?.settings ? SkyholdData.view()?.catalog?.races : null) ?? this._contextData?.catalog?.races;
      const nextRaceId = resolveCatalogRaceId(nextRace, person.subrace, racesCatalog);
      person.raceId = nextRaceId;
      const nextRaceKey = raceKeyFromRace(nextRace, person.subrace, nextRaceId);
      if (nextRaceKey !== previousRaceKey && person.subrace && person.subrace !== "-") person.subrace = "-";
      person.ageGroup = ageGroupFromAge(person.age, person.race, person.subrace, nextRaceId);
    }
  }
  this.requestRender();
},

async _onAcceptGeneratedResidents(event) {
  event.preventDefault();
  if (!game.user?.isGM || !this.generatorPreview?.length) return;
  if (this.generatorPreviewHoldingId && this.generatorPreviewHoldingId !== this.activeHoldingId) {
    this.generatorPreview = [];
    this.generatorPreviewHoldingId = null;
    this.activeGeneratedPersonIndex = null;
    this.requestRender();
    ui.notifications?.warn?.("Черновик кандидатов создан для другого владения. Сгенерируйте кандидатов заново.");
    return;
  }

  try {
    const selected = this.generatorPreview.filter((person) => person?._selected !== false);
    if (!selected.length) {
      ui.notifications.warn("Не выбрано ни одного сгенерированного жителя.");
      return;
    }
    const copyPerson = (person) => {
      const copy = foundry.utils.deepClone ? foundry.utils.deepClone(person) : JSON.parse(JSON.stringify(person));
      delete copy._selected;
      return copy;
    };
    const people = selected.map((person) => copyPerson(person));
    const added = selected.length;
    const accepted = await this._updateActiveHolding((holding) => {
      if (!holding.people) holding.people = { notes: "", list: [] };
      if (!Array.isArray(holding.people.list)) holding.people.list = [];
      holding.people.list.push(...people);
      return true;
    }, { reason: "resident:accept-generated" });
    if (!accepted) return;
    this.generatorPreview = [];
    this.generatorPreviewHoldingId = null;
    this.activeGeneratedPersonIndex = null;
    this.activeTab = "people";
    this.requestRender();
    ui.notifications.info(`Добавлено жителей: ${added}.`);
  } catch (error) {
    console.error("FBL Skyhold | Failed to accept generated residents", error);
    ui.notifications.error("Не удалось добавить сгенерированных жителей. Подробности в консоли.");
  }
},

_onClearGeneratedResidents(event) {
  event.preventDefault();
  if (!game.user?.isGM) return;
  this.generatorPreview = [];
  this.generatorPreviewHoldingId = null;
  this.activeGeneratedPersonIndex = null;
  this.requestRender();
},

_onToggleGeneratedPersonEditor(event) {
  event.preventDefault();
  event.stopPropagation();
  const target = event.target;
  if (target?.closest?.("input, textarea, select")) return;
  const index = Number(event.currentTarget?.dataset?.generatorPersonIndex);
  if (!Number.isInteger(index) || index < 0) return;
  this.activeGeneratedPersonIndex = this.activeGeneratedPersonIndex === index ? null : index;
  this.requestRender();
},

_actorAttribute(actor, key) {
  const paths = [
    `system.attributes.${key}.max`,
    `system.attributes.${key}.max.value`,
    `system.attributes.${key}.value`,
    `system.attributes.${key}.value.value`,
    `system.attribute.${key}.max`,
    `system.attribute.${key}.max.value`,
    `system.attribute.${key}.value`,
    `system.attribute.${key}.value.value`,
    `system.${key}.max`,
    `system.${key}.max.value`,
    `system.${key}.value`,
    `system.${key}.value.value`
  ];
  const aliases = { strength: ["str"], agility: ["agi"], wits: ["wit"], empathy: ["emp"] };
  for (const alias of aliases[key] ?? []) {
    paths.push(
      `system.attributes.${alias}.max`, `system.attributes.${alias}.max.value`, `system.attributes.${alias}.value`, `system.attributes.${alias}.value.value`,
      `system.attribute.${alias}.max`, `system.attribute.${alias}.max.value`, `system.attribute.${alias}.value`, `system.attribute.${alias}.value.value`,
      `system.${alias}.max`, `system.${alias}.max.value`, `system.${alias}.value`, `system.${alias}.value.value`
    );
  }
  for (const path of paths) {
    const value = foundry.utils.getProperty(actor, path);
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return null;
},

_residentFromActorGenerated(actor, holding = null, data = null) {
  const valueToText = (value) => {
    if (Array.isArray(value)) return value.map((item) => valueToText(item)).filter(Boolean).join(", ");
    if (value && typeof value === "object") {
      const candidate = value.value ?? value.name ?? value.label ?? value.id ?? "";
      return typeof candidate === "object" ? "" : String(candidate ?? "").trim();
    }
    return String(value ?? "").trim();
  };
  const actorString = (...paths) => {
    for (const path of paths) {
      const value = valueToText(foundry.utils.getProperty(actor, path));
      if (value) return value;
    }
    return "";
  };
  const actorNumber = (...paths) => {
    for (const path of paths) {
      const raw = foundry.utils.getProperty(actor, path);
      const value = Number(raw?.value ?? raw);
      if (Number.isFinite(value) && value > 0) return Math.floor(value);
    }
    return null;
  };
  const actorRace = actorString("system.bio.kin", "system.race", "system.details.race");
  const actorSubrace = actorString("system.kin", "system.details.kin", "system.subrace", "system.details.subrace");
  const actorRaceFold = actorRace.toLowerCase();
  const resolvedActorRaceId = actorRace ? resolveCatalogRaceId(actorRace, actorSubrace, data?.catalog?.races) : "";
  const generated = generateResidents({
    quantity: 1,
    culture: "current",
    arrival: "settlers",
    ageMode: "normal",
    traitMode: "normal",
    holding, data,
    ...(resolvedActorRaceId ? { raceId: resolvedActorRaceId } : {}),
    isGM: true
  })[0] ?? {};
  const attrs = {
    strength: 3,
    agility: 3,
    wits: 3,
    empathy: 3
  };
  for (const key of Object.keys(attrs)) {
    const actorValue = this._actorAttribute(actor, key);
    if (Number.isFinite(Number(actorValue)) && Number(actorValue) > 0) attrs[key] = normalizeResidentAttribute(actorValue, 3);
  }

  const age = actorNumber("system.bio.age", "system.age", "system.details.age");
  const race = actorRace || generated.race || "Человек";
  const sameRace = !actorRace
    || (resolvedActorRaceId && resolvedActorRaceId === generated.raceId)
    || actorRaceFold === String(generated.race ?? "").trim().toLowerCase();
  const raceId = resolvedActorRaceId || (sameRace ? (generated.raceId || "") : "");
  const subrace = actorSubrace || (sameRace ? (generated.subrace || "") : "-");
  const background = actorString("system.bio.profession", "system.background", "system.details.background", "system.profession", "system.details.profession") || generated.background || "";
  const traitsText = actorString("system.traitsText", "system.traits", "system.details.traits", "system.bio.traits");
  const actorNote = `Создан из Actor ${actor?.name ?? ""}.`;
  const notes = [generated.notes, actorNote].map((value) => String(value ?? "").trim()).filter(Boolean).join("\n");

  return {
    ...generated,
    id: makeId("person", 12),
    name: String(actor?.name ?? generated.name ?? "Новый житель"),
    sex: actorString("system.sex", "system.gender", "system.details.sex", "system.details.gender") || generated.sex || "",
    age: age ?? generated.age ?? 30,
    ageGroup: age ? ageGroupFromAge(age, race, subrace, raceId) : generated.ageGroup,
    culture: actorString("system.culture", "system.details.culture") || generated.culture || "",
    belief: normalizeBelief(actorString("system.belief", "system.faith", "system.details.belief", "system.details.faith") || generated.belief || ""),
    background,
    race,
    raceId,
    subrace,
    attributes: attrs,
    traitsText: traitsText || generated.traitsText || "",
    appearance: [actorString("system.bio.face"), actorString("system.bio.body"), actorString("system.bio.clothing")].filter(Boolean).join("; ")
      || actorString("system.appearance", "system.description.appearance", "system.details.appearance") || generated.appearance || "",
    notes,
    actorUuid: actor?.uuid ?? ""
  };
},

async _onResidentActorDrop(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  event.currentTarget?.classList?.remove?.("dragover");
  let dropData = null;
  try { dropData = JSON.parse(event.dataTransfer?.getData("text/plain") || "{}"); } catch (_error) {}
  const uuid = dropData?.uuid || dropData?.actorUuid || dropData?.documentUuid;
  let actor = null;
  try {
    if (uuid) actor = await resolveFoundryUuid(uuid);
    if (!actor) actor = await foundryActorClass().implementation.fromDropData(dropData);
  } catch (error) {
    console.warn("FBL Skyhold | Failed to resolve dropped actor", dropData, error);
  }
  const documentName = actor?.documentName ?? actor?.constructor?.documentName;
  if (!actor || documentName !== "Actor") { ui.notifications.warn("Перетащи сюда Actor Foundry."); return; }
  const person = await this._updateActiveHolding((holding, data) => {
    if (!holding.people) holding.people = { notes: "", list: [] };
    if (!Array.isArray(holding.people.list)) holding.people.list = [];
    const created = this._residentFromActorGenerated(actor, holding, data);
    holding.people.list.push(created);
    return created;
  }, { reason: "resident:actor-drop" });
  if (!person) return;
  this.activeTab = "people";
  this.requestRender();
  await this._openResidentEditor(person.id, event.currentTarget);
  ui.notifications.info(`${person.name} добавлен как житель.`);
}
};
