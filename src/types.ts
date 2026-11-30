import type { DecisionErrorCode } from "./errors.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ChoiceQuestion = {
  type: "choice";
  instructions: string;
  criteria: Record<string, string | null>;
};

export type NoulQuestion = {
  type: "noul";
  instructions: string;
  criteria?: { true?: string; false?: string };
};

export type ScoreQuestion = {
  type: "score";
  instructions: string;
  criteria: string[];
};

export type DecisionQuestion = ChoiceQuestion | NoulQuestion | ScoreQuestion;
export type DecisionQuestions = Record<string, DecisionQuestion>;

export type DecisionContext = Readonly<{
  signal?: AbortSignal;
  // Absolute time on the performance.now() clock.
  deadlineAt?: number;
  onRouteAttempt?: (attempt: import("./routing/router.js").RouteAttempt) => void;
}>;

export interface DecisionRequest {
  state: JsonValue;
  questions: DecisionQuestions;
  provider?: string;
  model?: string;
  context?: DecisionContext;
}

export type DecisionAnswer = Record<string, JsonValue> &
  (
    | { type: "choice"; choice: string }
    | { type: "noul"; noul: number }
    | { type: "score"; score: number }
  );

export interface DecisionResponse {
  provider: string;
  model?: string;
  answers: Record<string, DecisionAnswer>;
  usage?: JsonValue;
}

export type ProviderReadiness =
  | "ready"
  | "not_configured"
  | "unreachable"
  | "unauthenticated"
  | "model_missing"
  | "model_unsupported"
  | "unknown";

export type ModelReadiness = {
  name: string;
  default: boolean;
  status: "ready" | "missing" | "unsupported" | "unknown";
  locality: "local" | "non-local" | "unknown";
  revision?: string;
};

export type ProviderStatus = {
  // True when the provider endpoint answered the discovery request.
  ok: boolean;
  detail?: string;
  readiness?: ProviderReadiness;
  questionTypes?: Array<DecisionQuestion["type"]>;
  models?: ModelReadiness[];
};

export interface DecisionProvider {
  readonly id: string;
  readonly description: string;
  readonly timeoutMs?: number;
  decide(request: DecisionRequest): Promise<DecisionResponse>;
  available(signal?: AbortSignal, deadlineAt?: number): Promise<ProviderStatus>;
}

export const MAX_BATCH_STATES = 20;
export const MAX_BATCH_CONCURRENCY = 8;

export type BatchFailureMode = "fail_fast" | "partial";

export type BatchItem =
  | { index: number; status: "ok"; result: DecisionResponse }
  | { index: number; status: "error"; code: DecisionErrorCode | "internal" };
