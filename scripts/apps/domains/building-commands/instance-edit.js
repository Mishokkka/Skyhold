import { canReadConstructionCrew, canReadWorkTarget } from "../../../data/access-guard.js";
import { exactFields, requireBuilding, reject, unavailable } from "./contract.js";
import { buildingFieldPolicy } from "./field-policy.js";
import { applyOperationSettings, zeroYieldSlaughterConfirmationItem } from "./production.js";
import { confirmBuildingLaborChange } from "./gm-building-modify.js";
import { renameBuilding } from "./resident-links.js";
import { HIRING_AGENCY_PROFILES } from "../../../data/hiring-profiles.js";

export function readBuildingReorder({ command, holding, user }) {
  if (command.buildingId) reject("Перестановка относится ко всему владению.");
  const { buildingIds } = exactFields(command.args, ["buildingIds"]);
  if (!Array.isArray(buildingIds)) reject("Ожидался порядок карточек зданий.");
  const visible = new Map();
  for (const [index, row] of holding.buildings.list.entries()) {
    if (!canReadWorkTarget(holding, { sourceId: row.id, visibility: row.visibility }, user)) continue;
    if (visible.has(row.id)) reject("ID здания повторяется.");
    visible.set(row.id, { row, index });
  }
  if (buildingIds.some((id) => !visible.has(id))) unavailable();
  return { buildingIds, visible };
}

function reorderBuildings(holding, { buildingIds, visible }) {
  if (buildingIds.length !== visible.size || new Set(buildingIds).size !== visible.size) {
    reject("Укажите каждое доступное здание один раз.");
  }
  const ordered = buildingIds.values();
  const list = [...holding.buildings.list];
  for (const { index } of visible.values()) list[index] = visible.get(ordered.next().value).row;
  holding.buildings.list = list;
  return { result: { buildingIds: [...buildingIds] } };
}

export function validateConstructionCrewId(holding, crewId, user) {
  if (typeof crewId !== "string") reject("Недопустимая стройбригада.");
  if (!crewId) return { crewId: "", residentIds: [] };
  const rawCrew = (holding.constructionCrews ?? []).find((row) => String(row?.id ?? "") === crewId);
  if (!rawCrew || !canReadConstructionCrew(holding, rawCrew, user)) unavailable();
  const ids = new Set([...(rawCrew.memberIds ?? []), ...(rawCrew.leaderId ? [rawCrew.leaderId] : [])]);
  const people = (holding.people?.list ?? []).filter((person) => ids.has(person.id));
  return { crewId, residentIds: people.map((person) => person.id) };
}

export function instanceEditCommand(context) {
  const { command, holding, building, user } = context;
  const policy = buildingFieldPolicy(holding, user);
  if (!policy) unavailable();
  if (command.action === "reorder") return reorderBuildings(holding, context.reorder ?? readBuildingReorder(context));
  requireBuilding(building);
  if (command.action !== "patch") reject("Недопустимое действие здания.");
  const args = exactFields(command.args, policy.instance);
  const targets = [];
  const residentIds = [];
  if (Object.hasOwn(args, "overtimeAllowed") && typeof args.overtimeAllowed !== "boolean") {
    reject("Недопустимый режим переработок.");
  }
  if (Object.hasOwn(args, "name") && (typeof args.name !== "string" || !args.name.trim())) {
    reject("Недопустимое описание здания.");
  }
  if (Object.hasOwn(args, "hiringProfile") && !HIRING_AGENCY_PROFILES.includes(args.hiringProfile)) {
    reject("Недопустимый профиль найма.");
  }
  const crew = Object.hasOwn(args, "constructionCrewId")
    ? validateConstructionCrewId(holding, args.constructionCrewId, user) : null;
  for (const [field, value] of Object.entries(args)) {
    if (field === "overtimeAllowed" || field === "name" || field === "operations" || field === "constructionCrewId") continue;
    if (typeof value !== "string") reject("Недопустимое описание здания.");
  }
  let editedBuilding;
  const zeroYieldSlaughter = [];
  if (Object.hasOwn(args, "operations")) {
    if (!Array.isArray(args.operations)) reject("Недопустимые настройки операций.");
    editedBuilding = structuredClone(building);
    const ids = new Set();
    for (const row of args.operations) {
      const { operationId, patch } = exactFields(row, ["operationId", "patch"]);
      if (ids.has(operationId)) reject("Операция указана дважды.");
      ids.add(operationId);
      const currentOp = editedBuilding.production.operations.find((item) => item.id === operationId);
      const zeroYield = zeroYieldSlaughterConfirmationItem(currentOp, patch, user);
      if (zeroYield) zeroYieldSlaughter.push(zeroYield);
      targets.push(...applyOperationSettings({ ...context, building: editedBuilding }, operationId, patch, { approveZeroYieldSlaughter: false }));
    }
  }
  const nextOvertime = Object.hasOwn(args, "overtimeAllowed") ? args.overtimeAllowed : building.overtimeAllowed;
  if (command.preview === true || editedBuilding || (building.overtimeAllowed === true && !nextOvertime)) {
    const { prompt, plans } = confirmBuildingLaborChange(context, { ...(editedBuilding ?? building), overtimeAllowed: nextOvertime }, {
      extraPreview: zeroYieldSlaughter.length ? { zeroYieldSlaughter } : null,
      forceConfirm: zeroYieldSlaughter.length > 0
    });
    if (prompt) return prompt;
    for (const plan of plans) {
      residentIds.push(...plan.personIds);
      targets.push({ sourceId: building.id, functionId: plan.functionId });
    }
  }
  if (zeroYieldSlaughter.length && editedBuilding) {
    for (const row of args.operations) {
      if (zeroYieldSlaughter.some((item) => item.operationId === row.operationId)) {
        applyOperationSettings({ ...context, building: editedBuilding }, row.operationId, row.patch, { approveZeroYieldSlaughter: true });
      }
    }
  }
  if (Object.hasOwn(args, "overtimeAllowed")) building.overtimeAllowed = args.overtimeAllowed;
  if (Object.hasOwn(args, "name")) renameBuilding(holding, building, args.name);
  if (crew) {
    building.constructionCrewId = crew.crewId;
    residentIds.push(...crew.residentIds);
  }
  for (const [field, value] of Object.entries(args)) {
    if (field === "overtimeAllowed" || field === "name" || field === "operations" || field === "constructionCrewId") continue;
    building[field] = value;
  }
  if (editedBuilding) building.production = editedBuilding.production;
  return { targets, residentIds };
}
