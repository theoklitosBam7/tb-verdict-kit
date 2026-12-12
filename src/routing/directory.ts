import { DecisionError } from "../errors.js";
import { readProfileDirectory } from "../profile-directory.js";

// Sorts the files in DECISION_ROUTING_DIR into cascade and consensus profiles. A cascade has
// stages and a consensus has members; each registry then validates the file with its strict
// schema, which rejects a file that has both.
export function readRoutingDirectory(directory: string | undefined) {
  const cascades: unknown[] = [];
  const consensuses: unknown[] = [];
  for (const definition of readProfileDirectory("DECISION_ROUTING_DIR", directory)) {
    const isObject = typeof definition === "object" && definition !== null;
    if (isObject && Object.hasOwn(definition, "stages")) {
      cascades.push(definition);
    } else if (isObject && Object.hasOwn(definition, "members")) {
      consensuses.push(definition);
    } else {
      throw new DecisionError(
        "configuration",
        "Each file in DECISION_ROUTING_DIR must be a cascade or a consensus profile.",
      );
    }
  }
  return { cascades, consensuses };
}
