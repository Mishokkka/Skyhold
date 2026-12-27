function normalized(value = "") {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("ru");
}

export function marketRegionForValue(value = "", regionOptions = []) {
  const current = normalized(value);
  if (!current) return null;
  return (regionOptions ?? []).find((row) => [row?.value, row?.label, ...(row?.aliases ?? [])]
    .some((candidate) => normalized(candidate) === current)) ?? null;
}

export function marketRegionForHolding(holding = {}, regionOptions = []) {
  return marketRegionForValue(holding?.overview?.region, regionOptions);
}
