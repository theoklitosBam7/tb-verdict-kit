export type DecisionErrorCode =
  | "cancelled"
  | "timeout"
  | "transport"
  | "http"
  | "invalid_request"
  | "invalid_response"
  | "configuration";

export class DecisionError extends Error {
  constructor(
    public readonly code: DecisionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DecisionError";
  }
}
