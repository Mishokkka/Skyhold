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
  const uniquePreviousName = Boolean(previous
    && (holding.buildings?.list ?? []).filter((candidate) => candidate.name === previous).length === 1);
  for (const person of holding.people?.list ?? []) {
    const livesById = person.homeBuildingId ? person.homeBuildingId === building.id : person.home === building.id;
    const livesByUniqueName = !person.homeBuildingId && uniquePreviousName && person.home === previous;
    if (livesById || livesByUniqueName) {
      person.homeBuildingId = building.id;
      if (person.home !== building.id) person.home = name;
    }
    if (uniquePreviousName && previous !== building.id && person.workAssignment === previous && !reservedOccupation(holding, person)) {
      person.workAssignment = name;
    }
  }
  building.name = name;
}
