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
  const draftWeight = draft?.weight !== undefined && draft?.weight !== "" ? String(draft.weight) : "10";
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
  const add = element.dataset.action === "weight-add";
  const nameInput = add ? group?.querySelector("[data-new-name]") : null;
  const weightInput = add ? group?.querySelector("[data-new-weight]") : null;
  const name = add ? String(nameInput?.value ?? "").trim() : String(element.dataset.weightName ?? "").trim();
  const parsedNewWeight = Number(weightInput?.value);
  const value = add
    ? (Number.isFinite(parsedNewWeight) && parsedNewWeight > 0 ? parsedNewWeight : 10)
    : element.dataset.action === "weight-remove"
      ? 0
      : Number(element.value);
  return (target) => {
    if (!key || !target || !name) return false;
    const weights = target[key] && typeof target[key] === "object" ? target[key] : {};
    if (add && Object.hasOwn(weights, name)) return false;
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
