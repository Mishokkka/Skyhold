const WEIGHT_GROUP_RULES = Object.freeze({
  subraces: Object.freeze({ limit: 30, maxKeyLen: 80 }),
  ownFaithWeights: Object.freeze({ limit: 60, maxKeyLen: 120 }),
  cultures: Object.freeze({ limit: 60, maxKeyLen: 120 }),
  faiths: Object.freeze({ limit: 60, maxKeyLen: 120 }),
  races: Object.freeze({ limit: 20, maxKeyLen: 40 })
});

const DEFAULT_WEIGHT_RULE = Object.freeze({ limit: 60, maxKeyLen: 120 });

export function canonicalWeightKey(value = "", groupKey = "") {
  const rule = WEIGHT_GROUP_RULES[groupKey] ?? DEFAULT_WEIGHT_RULE;
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, rule.maxKeyLen);
}

export function formatFaiths(weights) {
  return Object.entries(weights ?? {})
    .filter(([, share]) => Number(share) > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([name, share]) => `${name} ${(share * 100).toFixed(1)}%`)
    .join(" · ") || "—";
}

export function formatFaithBars(weights) {
  return Object.entries(weights ?? {})
    .filter(([, share]) => Number(share) > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([name, share]) => {
      const pct = Math.max(0, Math.min(100, Number(share) * 100));
      return {
        name,
        sharePct: Math.round(pct * 10) / 10,
        pctText: `${pct.toFixed(1)}%`,
        barWidth: `${Math.max(2, Math.round(pct))}%`
      };
    });
}

export function weightGroup(key, label, weights, choices = [], { placeholder = "Новое название…", emptyText = "Список пока пуст.", draft = null } = {}) {
  const source = weights && typeof weights === "object" ? weights : {};
  const rawEntries = Object.entries(source).filter(([, weight]) => Number(weight) > 0);
  const total = rawEntries.reduce((sum, [, weight]) => sum + Number(weight), 0);
  const availableChoices = choices.filter((choice) => !Object.hasOwn(source, choice));
  const draftName = String(draft?.name ?? "");
  const draftWeight = draft && draft.weight !== undefined ? String(draft.weight) : "10";
  return {
    key,
    label,
    placeholder,
    emptyText,
    draftName,
    draftWeight,
    faith: key === "faiths" || key === "ownFaithWeights",
    isSelect: choices.length > 0,
    choices: availableChoices.map((value) => ({ value, selected: value === draftName })),
    hasChoices: availableChoices.length > 0,
    entries: rawEntries
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([name, weight]) => {
        const pct = total > 0 ? (Number(weight) / total) * 100 : 0;
        return { name, weight: Number(weight), shareText: `${pct.toFixed(1)}%` };
      })
  };
}

export function weightEdit(element) {
  const group = element.closest("[data-weight-group]");
  const key = group?.dataset?.weightGroup;
  const rule = WEIGHT_GROUP_RULES[key] ?? DEFAULT_WEIGHT_RULE;
  const add = element.dataset.action === "weight-add";
  const nameInput = add ? group?.querySelector("[data-new-name]") : null;
  const weightInput = add ? group?.querySelector("[data-new-weight]") : null;
  const rawName = add ? nameInput?.value : element.dataset.weightName;
  const name = add ? canonicalWeightKey(rawName, key) : String(rawName ?? "").trim();

  let invalidWeight = false;
  let invalidInput = null;
  let value = 0;
  if (add) {
    if (weightInput) {
      const rawWeight = String(weightInput.value ?? "").trim();
      const parsed = rawWeight === "" ? Number.NaN : Number(rawWeight);
      const rounded = Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : Number.NaN;
      if (!Number.isFinite(rounded) || rounded < 0.01 || rounded > 10000) {
        invalidWeight = true;
        invalidInput = weightInput;
      } else {
        value = rounded;
      }
    } else {
      value = 10;
    }
  } else if (element.dataset.action === "weight-remove") {
    value = 0;
  } else {
    const rawWeight = String(element.value ?? "").trim();
    const parsed = rawWeight === "" ? Number.NaN : Number(rawWeight);
    if (rawWeight === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > 10000) {
      invalidWeight = true;
      invalidInput = element;
    } else if (parsed === 0) {
      value = 0;
    } else {
      const rounded = Math.round(parsed * 100) / 100;
      if (rounded < 0.01) {
        invalidWeight = true;
        invalidInput = element;
      } else {
        value = rounded;
      }
    }
  }

  return (target) => {
    if (!key || !target || !name) return false;
    if (invalidWeight) {
      invalidInput?.reportValidity?.();
      globalThis.ui?.notifications?.warn?.(add
        ? "Укажите положительный вес (от 0.01 до 10000)."
        : "Укажите вес от 0.01 до 10000 (или 0 для удаления).");
      return false;
    }
    const weights = target[key] && typeof target[key] === "object" ? target[key] : {};
    if (add) {
      const existingKeys = Object.keys(weights);
      if (existingKeys.some((existing) => canonicalWeightKey(existing, key) === name)) {
        globalThis.ui?.notifications?.warn?.(`Запись «${name}» уже есть в списке.`);
        return false;
      }
      if (existingKeys.length >= rule.limit) {
        globalThis.ui?.notifications?.warn?.(`Достигнут предел записей (${rule.limit}).`);
        return false;
      }
    }
    if (Number.isFinite(value) && value > 0) {
      const next = { ...weights };
      Object.defineProperty(next, name, { value, enumerable: true, configurable: true, writable: true });
      target[key] = next;
    } else {
      const next = { ...weights };
      delete next[name];
      target[key] = next;
    }
    return true;
  };
}
