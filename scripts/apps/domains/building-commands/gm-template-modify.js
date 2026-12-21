import { COMMAND_ERROR } from "../../../data/command-result.js";
import { validateBuildingContentPackV74 } from "../../../data/v74/content-pack-validator.js";
import { confirmation, exactFields, reject, unavailable } from "./contract.js";
import { validateLeisure } from "./building-shell-patch.js";
import { BUILDING_FIELD_POLICY } from "./field-policy.js";

function record(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) reject("Ожидались поля чертежа.");
  return value;
}

function validatedTemplate(template, catalog) {
  if (template.service?.leisure != null) {
    validateLeisure(template.service.leisure);
    if (template.service.leisure.maxBonus === null) {
      const leisure = { ...template.service.leisure };
      delete leisure.maxBonus;
      template = { ...template, service: { ...template.service, leisure } };
    }
  }
  if ((template.unlocked !== undefined && typeof template.unlocked !== "boolean")
    || (template.visibility !== undefined && !["public", "gm"].includes(template.visibility))) {
    reject("Недопустимый доступ к чертежу.");
  }
  // The pack validator normalizes production before checking references.
  const { ok, errors, buildings } = validateBuildingContentPackV74({
    schema: "fbl-skyhold.content-pack", formatVersion: 1, id: "building-template-edit",
    content: { buildings: [template], resources: catalog.resources }
  }, { knownTemplateIds: catalog.buildings.map(({ id }) => id) });
  if (!ok) reject(errors.join(" "));
  return buildings[0];
}

function hasIncomingTemplateReference(rows, templateId) {
  return rows.some((row) => row.id !== templateId && (
    ["requiredBuildingIds", "requiredAnyBuildingIds", "upgradesFromTemplateIds"]
      .some((field) => Array.isArray(row[field]) && row[field].includes(templateId))
    || (row.production?.operations ?? []).some((op) =>
      [...(op?.prerequisites ?? []), ...(op?.prerequisitesAny ?? [])].some((req) => req?.buildingId === templateId))
  ));
}

export function gmTemplateModifyCommand({ command, draft, user }) {
  if (!user?.isGM) unavailable();
  const { action, args } = command;
  const catalog = draft.catalog;
  if (!Array.isArray(catalog?.buildings)) reject("Каталог чертежей недоступен.");
  const rows = catalog.buildings;
  if (action === "create") {
    const template = record(exactFields(args, ["template"]).template);
    if (rows.some(({ id }) => id === template.id)) reject("Такой ID чертежа уже используется.", COMMAND_ERROR.CONFLICT);
    const normalized = validatedTemplate(template, catalog);
    rows.push(normalized);
    return { result: { templateId: normalized.id } };
  }
  if (!["patch", "delete", "toggleUnlock"].includes(action)) reject("Недопустимое действие чертежа.");
  const fields = action === "patch" ? ["patch"] : action === "toggleUnlock" ? ["unlocked", "visibility"] : [];
  exactFields(args, ["templateId", ...fields]);
  const { templateId } = args;
  const index = rows.findIndex(({ id }) => id === templateId);
  if (index < 0) unavailable();
  if (rows.some(({ id }, other) => other !== index && id === templateId)) {
    reject("ID чертежа указан в каталоге несколько раз.", COMMAND_ERROR.CONFLICT);
  }
  const template = rows[index];
  if (action === "delete") {
    if (hasIncomingTemplateReference(rows, templateId)) {
      reject("На этот чертёж ссылаются другие чертежи каталога.", COMMAND_ERROR.CONFLICT);
    }
    const prompt = confirmation(command, { templateId, name: template.name });
    if (prompt) return prompt;
    rows.splice(index, 1);
    return { result: { templateId } };
  }
  if (action === "patch") {
    const patch = record(args.patch);
    if (Object.hasOwn(patch, "id")) reject("ID чертежа менять нельзя.");
    const merged = { ...template, ...patch };
    for (const key of Object.keys(BUILDING_FIELD_POLICY.gm.gmSections)) {
      if (!Object.hasOwn(patch, key) || !patch[key] || typeof patch[key] !== "object" || Array.isArray(patch[key])) continue;
      if (key === "service" && patch.service.leisure && typeof patch.service.leisure === "object") {
        merged.service = { ...template.service, ...patch.service, leisure: { ...template.service?.leisure, ...patch.service.leisure } };
      } else if (template[key] && typeof template[key] === "object" && !Array.isArray(template[key])) {
        merged[key] = { ...template[key], ...patch[key] };
      }
    }
    rows[index] = validatedTemplate(merged, catalog);
  } else {
    const { unlocked, visibility } = args;
    if (unlocked === undefined && visibility === undefined) reject("Укажите доступ к чертежу.");
    rows[index] = validatedTemplate({ ...template, ...(unlocked === undefined ? {} : { unlocked }),
      ...(visibility === undefined ? {} : { visibility }) }, catalog);
  }
  return { result: { templateId } };
}
