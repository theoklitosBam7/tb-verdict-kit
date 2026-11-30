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

export interface DecisionProvider {
  readonly id: string;
  readonly description: string;
  decide(request: DecisionRequest): Promise<DecisionResponse>;
  available(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }>;
}
