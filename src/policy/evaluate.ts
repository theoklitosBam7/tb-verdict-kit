import { gate } from "../decision.js";
import { isProbability } from "../probability.js";
import type { DecisionResponse } from "../types.js";
import type { ResolvedPolicyProfile } from "./registry.js";

export type EvaluatedPolicyReason =
  | "policy_allow"
  | "policy_review"
  | "policy_block"
  | "required_answer_invalid"
  | "reduced_context";

export function evaluatePolicyAnswers(
  answers: DecisionResponse["answers"],
  { definition, questions }: ResolvedPolicyProfile,
  reducedContext: boolean,
): ReturnType<typeof gate> & { reasonCode: EvaluatedPolicyReason } {
  const result = gate(answers, definition.rules);
  if (result.action === "block") return { ...result, reasonCode: "policy_block" };

  const missing = definition.required_answers.filter((name) => {
    const answer = Object.hasOwn(answers, name) ? answers[name] : undefined;
    const question = questions[name];
    if (!answer || !question || answer.type !== question.type) return true;
    if (answer.type === "choice" && question.type === "choice") {
      return !Object.hasOwn(question.criteria, answer.choice);
    }
    if (answer.type === "noul") return !isProbability(answer.noul);
    return answer.type === "score" && !Number.isFinite(answer.score);
  });
  if (missing.length) {
    return {
      action: "review",
      reasonCode: "required_answer_invalid",
      reasons: [
        ...result.reasons,
        ...missing.map((name) => `${name}: required answer is missing or invalid`),
      ],
    };
  }
  if (result.action === "review") return { ...result, reasonCode: "policy_review" };
  if (reducedContext) {
    return {
      action: "review",
      reasonCode: "reduced_context",
      reasons: ["The decision provider received limited action context"],
    };
  }
  return { ...result, reasonCode: "policy_allow" };
}
