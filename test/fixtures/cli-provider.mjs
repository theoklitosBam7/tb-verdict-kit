// Replaces the loopback Ollama API for CLI and MCP process tests.
globalThis.fetch = async (url, request = {}) => {
  if (url === "http://127.0.0.1:11434/api/tags") {
    return Response.json({
      models: [{ name: "fixture:1b", digest: "a".repeat(64), capabilities: ["decision"] }],
    });
  }
  if (url !== "http://127.0.0.1:11434/v1/systemone") {
    throw new Error("Unexpected fixture endpoint.");
  }
  const { state, model, questions } = JSON.parse(request.body);
  const task = typeof state === "object" && state !== null ? state.task : state;
  if (task === "fail") return new Response("", { status: 503 });
  if (task === "hang") {
    process.stderr.write("fixture: request started\n");
    return new Promise((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(request.signal.reason));
    });
  }
  const [name] = Object.keys(questions);
  return Response.json({
    model,
    answers: { [name]: { type: "choice", choice: "implement", confidence: 0.9 } },
  });
};
