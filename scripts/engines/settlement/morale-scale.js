const defaults = { leisureCap: 12, servicesCap: 10, leisureKindDefaultMax: 6 };

export function effectiveMoraleCaps(caps, policy = {}) {
  return Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => {
    const rawBase = caps?.[key];
    const parsedBase = rawBase === undefined || rawBase === null || rawBase === "" ? fallback : Number(rawBase);
    const base = Math.max(0, Number.isFinite(parsedBase) ? Math.trunc(parsedBase) : fallback);
    const rawDelta = policy?.[key];
    const parsedDelta = rawDelta === undefined || rawDelta === null || rawDelta === "" ? 0 : Number(rawDelta);
    const delta = Number.isFinite(parsedDelta) ? Math.trunc(parsedDelta) : 0;
    return [key, Math.max(0, base + delta)];
  }));
}

export function moraleState(value, population) {
  if (population === 0) return { value: 0, label: "Нет населения", range: "—", css: "neutral", icon: "fa-solid fa-users", notes: "Нет жителей в поселении.", yieldPercent: 0 };
  const morale = Number(value ?? 0);
  if (!Number.isFinite(morale)) {
    return { value: "?", label: "Неизвестно", range: "", notes: "Значение довольства не распознано." };
  }

  if (morale <= -30) {
    return { value: morale, label: "Бунты", range: "≤ −30", icon: "fa-solid fa-face-angry", css: "riot", yieldPercent: -30, notes: "В конце десятника возможны уход жителей или бунт. Строительство: -3." };
  }

  if (morale <= -15) {
    return { value: morale, label: "Недовольство", range: "-29 до -15", icon: "fa-solid fa-face-frown", css: "bad", yieldPercent: -20, notes: "Возможны уход жителей или кражи. Репутация и защищенность снижены. Строительство: -2." };
  }

  if (morale < 0) {
    return { value: morale, label: "Апатия", range: "-14 до -1", icon: "fa-solid fa-face-meh", css: "low", yieldPercent: -10, notes: "Уменьшите защищенность и репутацию на 1. Уменьшите эффективность Стройбригад наполовину (округляя вверх)." };
  }

  if (morale < 15) {
    return { value: morale, label: "Норма", range: "0 до 14", icon: "fa-solid fa-face-smile", css: "neutral", yieldPercent: 0, notes: "Точка равновесия поселения." };
  }

  if (morale < 30) {
    return { value: morale, label: "Надежда", range: "15 до 29", icon: "fa-solid fa-face-grin-stars", css: "hope", yieldPercent: 10, notes: "+1к8 раз за партию, +1 к найму, репутация и защищенность выше. Строительство: +1." };
  }

  return { value: morale, label: "Дом", range: "≥ +30", icon: "fa-solid fa-face-laugh-beam", css: "home", yieldPercent: 15, notes: "Переброс строительства, снижение оплаты жителей, усиленная репутация и защищенность. Строительство: +2." };
}

export function constructionMoraleModifier(morale, rawDice = 0) {
  const state = moraleState(morale);
  const base = Math.max(0, Number(rawDice) || 0);
  if (base <= 0) return { value: 0, overrideDice: 0, reason: "Довольство: 0" };
  if (state.label === "Бунты") return { value: Math.ceil(base / 2) - base - 3, overrideDice: Math.max(0, Math.ceil(base / 2) - 3), reason: "Бунты: стройбригада /2, затем -3" };
  if (state.label === "Недовольство") return { value: Math.ceil(base / 2) - base - 2, overrideDice: Math.max(0, Math.ceil(base / 2) - 2), reason: "Недовольство: стройбригада /2, затем -2" };
  if (state.label === "Апатия") return { value: Math.ceil(base / 2) - base, overrideDice: Math.ceil(base / 2), reason: "Апатия: стройбригада /2" };
  if (state.label === "Надежда") return { value: 1, reason: "Надежда: +1" };
  if (state.label === "Дом") return { value: 2, reason: "Дом: +2" };
  return { value: 0, reason: "Довольство: 0" };
}
