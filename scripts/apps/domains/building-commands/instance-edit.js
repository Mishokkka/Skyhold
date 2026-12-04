import { exactFields, requireBuilding, reject } from "./contract.js";
import { applyOperationSettings } from "./production.js";
import { renameBuilding } from "./resident-links.js";

const descriptionFields = ["notes", "description", "icon", "img"];

export function instanceEditCommand(context) {
  const { command, holding, building } = context;
  requireBuilding(building);
  if (command.action !== "patch") reject("Недопустимое действие здания.");
  const args = exactFields(command.args, ["name", ...descriptionFields, "operations"]);
  const targets = [];
  if (Object.hasOwn(args, "name")) renameBuilding(holding, building, args.name);
  for (const field of descriptionFields) {
    if (!Object.hasOwn(args, field)) continue;
    if (typeof args[field] !== "string") reject("Недопустимое описание здания.");
    building[field] = args[field];
  }
  if (Object.hasOwn(args, "operations")) {
    if (!Array.isArray(args.operations)) reject("Недопустимые настройки операций.");
    const ids = new Set();
    for (const row of args.operations) {
      const { operationId, patch } = exactFields(row, ["operationId", "patch"]);
      if (ids.has(operationId)) reject("Операция указана дважды.");
      ids.add(operationId);
      targets.push(...applyOperationSettings(context, operationId, patch));
    }
  }
  return { targets };
}
