export const decisionErrorCodes = [
  "cancelled",
  "timeout",
  "transport",
  "http",
  "invalid_request",
  "invalid_response",
  "configuration",
  "overload",
  "output_limit",
] as const;

export type DecisionErrorCode = (typeof decisionErrorCodes)[number];

export class DecisionError extends Error {
  constructor(
    public readonly code: DecisionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DecisionError";
  }
}
