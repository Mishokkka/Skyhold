import { casualtySummaryFromRecords } from "./casualties.js";

export function visibleBattleRecords(holding, rows = [], idKey, collection) {
  const list = holding?.[collection]?.list ?? [];
  const hiddenIds = new Set(list.filter((row) => row?.visibility === "gm").map((row) => String(row.id)));
  const knownIds = new Set(list.map((row) => String(row.id)));
  return (rows ?? []).filter((row) => {
    if (!row || row.visibility === "gm") return false;
    const id = String(row?.[idKey] ?? "");
    if (id && hiddenIds.has(id)) return false;
    if (row.visibility === "public") return true;
    return Boolean(id && knownIds.has(id));
  });
}

export function publicRoundTexts(holding, casualties, damage) {
  const publicCasualties = visibleBattleRecords(holding, casualties, "personId", "people");
  const publicDamage = visibleBattleRecords(holding, damage, "buildingId", "buildings");
  return {
    publicCasualtyText: publicCasualties.length ? casualtySummaryFromRecords(publicCasualties) : "",
    publicDamageText: publicDamage.map((row) => `${row.name}: ${row.status}`).join("; ")
  };
}

export function publicBattleLog(holding, state) {
  return (state.log ?? []).map((row) => {
    const roundMatches = (record) => Number(record?.round) === row.round
      && String(record?.battleId ?? "") === String(row.battleId ?? state.battleId ?? "");
    const texts = publicRoundTexts(holding, (state.casualtyLog ?? []).filter(roundMatches),
      (state.buildingDamageLog ?? []).filter(roundMatches));
    return { ...row, defenderRolls: [], attackerRolls: [], randomTrace: [], resultFingerprint: "",
      defenderPool: row.publicDefenderPool ?? null, attackerPool: row.publicAttackerPool ?? null, militarySupplyText: "",
      casualtyText: row.publicCasualtyText ?? texts.publicCasualtyText,
      damageText: row.publicDamageText ?? texts.publicDamageText };
  });
}
