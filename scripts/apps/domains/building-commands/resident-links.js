import { reservedOccupation } from "../../../data/labor-model.js";
import { reject } from "./contract.js";

export function residentLivesInBuilding(person, building) {
  return person.homeBuildingId ? person.homeBuildingId === building.id
    : Boolean(person.home && [building.id, building.name].includes(person.home));
}

export function renameBuilding(holding, building, name) {
  if (typeof name !== "string" || !name.trim()) reject("Недопустимое описание здания.");
  const previous = building.name;
  if (previous === name) return;
  for (const person of holding.people?.list ?? []) {
    if (residentLivesInBuilding(person, building)) {
      person.homeBuildingId = building.id;
      if (person.home !== building.id) person.home = name;
    }
    if (previous && previous !== building.id && person.workAssignment === previous && !reservedOccupation(holding, person)) {
      person.workAssignment = name;
    }
  }
  building.name = name;
}
