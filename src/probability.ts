import type { JsonValue } from "./types.js";

export function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

// Four decimal places can introduce half a unit of rounding per criterion.
export function sumsToOne(values: number[]) {
  const total = values.reduce((sum, value) => sum + value, 0);
  return Math.abs(total - 1) <= values.length * 0.00005 + 1e-9;
}

// The gap between the two most likely labels. It is undefined when a label has no valid
// probability, or when the chosen label is not the most likely one.
export function distributionMargin(
  probabilities: JsonValue | undefined,
  labels: string[],
  choice?: string,
) {
  if (typeof probabilities !== "object" || probabilities === null || Array.isArray(probabilities)) {
    return undefined;
  }
  const values: number[] = [];
  for (const label of labels) {
    const value = Object.hasOwn(probabilities, label) ? probabilities[label] : undefined;
    if (!isProbability(value)) return undefined;
    values.push(value);
  }
  values.sort((left, right) => right - left);
  if (choice !== undefined && (!labels.includes(choice) || probabilities[choice] !== values[0])) {
    return undefined;
  }
  return values[0] - values[1];
}
