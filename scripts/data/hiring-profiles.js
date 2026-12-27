export const HIRING_AGENCY_PROFILES = Object.freeze(["any", "workers", "settlers", "specialists", "crew"]);

export const HIRING_AGENCY_PROFILE_LABELS = Object.freeze({
  any: "Любые кандидаты",
  workers: "Рабочие и мастера",
  settlers: "Переселенцы и земледельцы",
  specialists: "Специалисты и учёные",
  crew: "Моряки и команда"
});

const HIRING_PROFILE_SET = new Set(HIRING_AGENCY_PROFILES);

export function normalizeHiringProfile(value) {
  const key = String(value ?? "").trim();
  return HIRING_PROFILE_SET.has(key) ? key : "any";
}
