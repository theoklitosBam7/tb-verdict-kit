import { posix } from "node:path";
import type { JsonValue } from "../types.js";

export type ActionPolicyScope = "consequential" | "strict" | "all";

const MUTATING_TOOL_NAME =
  /(?:^|__|_)(?:create|update|delete|remove|write|edit|execute|apply|deploy|merge|send|publish|archive|close|approve|destroy)(?:$|__|_)/i;

const CURL_MUTATING_OPTION =
  /(?:-(?:X|[dFT])\b|--(?:request|data(?:-raw|-binary|-urlencode)?|form(?:-string)?|upload-file|json)\b)/i;

const CURL_MUTATING_METHOD = /(?:POST|PUT|PATCH|DELETE)\b/i;

const CONSEQUENTIAL_COMMAND =
  /(?:^|[\s;&|])(?:sudo\b|rm\b|rmdir\b|chmod\b|chown\b|kill\b|pkill\b|ssh\b|scp\b|rsync\b|terraform\s+(?:apply|destroy|import|state|taint)\b|kubectl\s+(?:apply|delete|patch|replace|scale|rollout|exec)\b|docker\s+(?:push|rm|rmi|system\s+prune)\b|git\s+(?:push|reset\s+--hard|clean\b|branch\s+-D|checkout\s+--)\b|(?:npm|pnpm|yarn)\s+publish\b)/i;

// SQL often appears inside a quoted argument, such as psql -c 'DROP TABLE users;'.
const SQL_MUTATION = /\b(?:(?:DROP|TRUNCATE|ALTER)\s+(?:TABLE|DATABASE)|DELETE\s+FROM)\b/i;

const SENSITIVE_EDIT =
  /(?:^|[\\/])(?:\.env(?:\.|$)|\.github[\\/]workflows[\\/]|Dockerfile|package\.json|pnpm-lock\.yaml|[^\\/]*(?:auth|security|permission|policy|secret)[^\\/]*|(?:infra|terraform|k8s|kubernetes|migrations?|schema)[\\/])/i;

function inputText(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const command = value.command ?? value.cmd;
    if (typeof command === "string") return command;
  }
  return JSON.stringify(value);
}

const PATCH_PATH = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\r\n]+)$/gm;
const EDIT_TOOL = /^(?:.*__)?(?:apply_patch|edit|write)$/i;

function editPaths(input: JsonValue): string[] {
  if (typeof input === "string") {
    const paths = Array.from(input.matchAll(PATCH_PATH), (match) => match[1]);
    return paths.length > 0 ? paths : [input];
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  const paths = [input.path, input.file_path, input.filePath].filter(
    (value): value is string => typeof value === "string",
  );
  const patch = input.command ?? input.patch;
  if (typeof patch === "string") {
    paths.push(...Array.from(patch.matchAll(PATCH_PATH), (match) => match[1]));
  }
  return paths;
}

export function isSensitiveEdit(toolName: string, input: JsonValue): boolean {
  return (
    EDIT_TOOL.test(toolName.trim()) &&
    editPaths(input).some((path) => {
      const normalized = path.trim().replaceAll("\\", "/");
      return SENSITIVE_EDIT.test(normalized) || SENSITIVE_EDIT.test(posix.normalize(normalized));
    })
  );
}

function isKnownRoutineCommand(input: JsonValue): boolean {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const keys = Object.keys(input);
    if (keys.length !== 1 || (keys[0] !== "command" && keys[0] !== "cmd")) return false;
  } else if (typeof input !== "string") {
    return false;
  }
  const command = inputText(input).trim().replaceAll("\t", " ");
  return /^(?:git +status(?: +--short)?|pwd)$/.test(command);
}

function isShellTool(name: string): boolean {
  return /^(?:bash|powershell|exec_command)$/.test(name);
}

function shellSegments(command: string): string[] {
  return command
    .split(/(?:\r?\n|&&|\|\||;|(?<![|&])[|&](?![|&]))/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function curlInvocations(segment: string): string[] {
  const starts = [...segment.matchAll(/\bcurl\b/gi)];
  if (starts.length === 0) return [];

  return starts.map((match, index) => {
    const start = match.index ?? 0;
    const end =
      index + 1 < starts.length ? (starts[index + 1]?.index ?? segment.length) : segment.length;
    return segment.slice(start, end);
  });
}

function isMutatingCurlInvocation(invocation: string): boolean {
  if (!CURL_MUTATING_OPTION.test(invocation)) return false;

  // Explicit safe methods stay out of the consequential set even when -X is present.
  const methodMatch = invocation.match(/(?:^|[\s])(?:-X|--request)(?:\s+|=)?([A-Za-z]+)/i);
  if (methodMatch) {
    return CURL_MUTATING_METHOD.test(methodMatch[1] ?? "");
  }

  return true;
}

function isMutatingCurl(command: string): boolean {
  for (const segment of shellSegments(command)) {
    for (const invocation of curlInvocations(segment)) {
      if (isMutatingCurlInvocation(invocation)) return true;
    }
  }
  return false;
}

function isConsequentialCommand(command: string): boolean {
  return (
    isMutatingCurl(command) || CONSEQUENTIAL_COMMAND.test(command) || SQL_MUTATION.test(command)
  );
}

export function isDecisionModelTool(toolName: string): boolean {
  return /^(?:mcp__)?decision[-_]models(?:__|[.:/]|$)/i.test(toolName.trim());
}

export function shouldEvaluateAction(
  toolName: string,
  toolInput: JsonValue,
  scope: ActionPolicyScope = "consequential",
): boolean {
  if (isDecisionModelTool(toolName)) return false;
  if (scope === "all") return true;

  const normalized = toolName.trim().toLowerCase();
  if (scope === "strict") {
    return !isShellTool(normalized) || !isKnownRoutineCommand(toolInput);
  }

  if (
    normalized === "bash" ||
    normalized === "powershell" ||
    normalized.endsWith("__bash") ||
    normalized.endsWith("__powershell") ||
    normalized.includes("exec")
  ) {
    return isConsequentialCommand(inputText(toolInput));
  }

  if (EDIT_TOOL.test(normalized)) return isSensitiveEdit(normalized, toolInput);

  return MUTATING_TOOL_NAME.test(toolName);
}
