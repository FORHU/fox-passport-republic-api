/** The bars a recorder sends as a JSON string: up to 100 values from 0 to 1. */
export function parseWaveform(raw: unknown): number[] {
  if (typeof raw !== "string") return [];
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return values
      .filter((v): v is number => Number.isFinite(v))
      .slice(0, 100)
      .map((v) => Math.min(1, Math.max(0, v)));
  } catch {
    return [];
  }
}
