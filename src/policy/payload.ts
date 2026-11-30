import type { JsonValue } from "../types.js";
import { isSensitiveEdit } from "./scope.js";

const RECOGNIZED_SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[^\s"]+|\b(?:api[_-]?key|access[_-]?token|password|secret|token)\s*=\s*[^\s"]+|"(?:authorization|api[_-]?key|access[_-]?token|password|secret|token)"\s*:\s*"[^"]+/i;

export function containsRecognizedSecret(value: JsonValue): boolean {
  return RECOGNIZED_SECRET.test(JSON.stringify(value));
}

export function projectNonLocalAction(toolName: string, input: JsonValue) {
  if (!isSensitiveEdit(toolName, input) || containsRecognizedSecret(input)) {
    return undefined;
  }

  return { tool_family: "file_edit", action: "sensitive_path_edit" } as const;
}
