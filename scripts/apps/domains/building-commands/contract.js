import { canReadWorkTarget } from "../../../data/access-guard.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { LABOR_WITHDRAWAL_UNAVAILABLE } from "../../../data/labor-mutations.js";
import { canonicalSignatureV1 } from "../../../data/sha256.js";
import { buildingFieldPolicy } from "./field-policy.js";

export class BuildingCommandRejection extends Error {
  constructor(message, code = COMMAND_ERROR.INVALID) {
    super(message);
    this.code = code;
  }
}

export function reject(message, code) {
  throw new BuildingCommandRejection(message, code);
}

export function unavailable() {
  reject(LABOR_WITHDRAWAL_UNAVAILABLE, COMMAND_ERROR.FORBIDDEN);
}

export function requireAccess(holding, user, type) {
  const policy = buildingFieldPolicy(holding, user);
  if (!policy || (type === "gm-building-modify" && !policy.gmInstance)) unavailable();
}

export function requireTarget(holding, user, sourceId, functionId) {
  if (!canReadWorkTarget(holding, { sourceId, functionId }, user)) unavailable();
}

export function requireBuilding(building) {
  if (building?.production?.version !== 2) unavailable();
}

export function exactFields(record, fields) {
  if (!record || Object.getPrototypeOf(record) !== Object.prototype
    || Object.keys(record).some((key) => !fields.includes(key))) reject("Недопустимые поля команды.");
  return record;
}

export function confirmation(command, preview, { required = true, token = canonicalSignatureV1(preview) } = {}) {
  if (command.token !== undefined && command.token !== token) {
    reject("Предпросмотр устарел. Откройте его заново.", COMMAND_ERROR.CONFLICT);
  }
  if (command.preview === true || (required && (command.confirmed !== true || command.token !== token))) {
    return { preview, token, requiresConfirmation: required };
  }
  return null;
}
