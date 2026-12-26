/**
 * Normalizes a match/ball/prediction cycle number.
 * Legacy documents created before cycle support have no `cycle` field and
 * are treated as cycle 1 without modifying existing records.
 */
export const normalizeCycle = (docOrValue) => {
  const value =
    typeof docOrValue === "object" && docOrValue !== null
      ? docOrValue.cycle
      : docOrValue;

  return Number.isInteger(value) && value >= 1 ? value : 1;
};

/**
 * Builds a MongoDB filter fragment scoped to a specific match cycle.
 * For cycle 1, matches both `{ cycle: 1 }` and legacy documents where `cycle`
 * does not exist so historical records remain untouched and readable.
 */
export const buildCycleFilter = (cycle) => {
  const normalized = normalizeCycle(cycle);
  if (normalized === 1) {
    return { $or: [{ cycle: 1 }, { cycle: { $exists: false } }] };
  }
  return { cycle: normalized };
};
