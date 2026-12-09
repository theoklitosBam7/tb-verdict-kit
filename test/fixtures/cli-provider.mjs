// Replaces the loopback Ollama API for CLI and MCP process tests.
// Markers in the state select the behavior: the task "fail" or "hang", or the text
// "fixture-fail", "fixture-hang", "fixture-danger" or "fixture-disagree" anywhere in it.
function answer(question, model, text) {
  switch (question.type) {
    case "choice": {
      const labels = Object.keys(question.criteria);
      let choice = labels.includes("implement") ? "implement" : labels[0];
      if (text.includes("fixture-danger") && labels.includes("block")) choice = "block";
      if (text.includes("fixture-disagree") && model === "d3:4b") choice = labels[1];
      return { type: "choice", choice, confidence: 0.9 };
    }
    case "noul":
      return { type: "noul", noul: text.includes("fixture-danger") ? 0.95 : 0.1 };
    case "score":
      return { type: "score", score: 0 };
    default:
      throw new Error("Unexpected fixture question type.");
  }
}

// The CLI adds its SIGTERM handler after its SIGINT handler and before it reads input, so
// tests can send a signal on this marker. The microtask runs after the handler is added.
process.on("newListener", (event) => {
  if (event === "SIGTERM") {
    queueMicrotask(() => process.stderr.write("fixture: signal handlers ready\n"));
  }
});

globalThis.fetch = async (url, request = {}) => {
  if (url === "http://127.0.0.1:11434/api/tags") {
    return Response.json({
      models: [
        { name: "fixture:1b", digest: "a".repeat(64), capabilities: ["decision"] },
        { name: "plain:1b", capabilities: ["completion"] },
      ],
    });
  }
  // A second Ollama address whose model list returns an HTTP error.
  if (url === "http://127.0.0.1:11435/api/tags") return new Response("", { status: 404 });
  // TypeSafe discovery accepts any key except "bad-key".
  if (url === "https://api.typesafe.ai/v1/models") {
    const authorization = new Headers(request.headers).get("authorization");
    if (authorization === "Bearer bad-key") return new Response("", { status: 401 });
    return Response.json({ models: [{ name: "jev-latest" }] });
  }
  if (url !== "http://127.0.0.1:11434/v1/systemone") {
    throw new Error("Unexpected fixture endpoint.");
  }
  const { state, model, questions } = JSON.parse(request.body);
  const task = typeof state === "object" && state !== null ? state.task : state;
  const text = JSON.stringify(state);
  if (task === "fail" || text.includes("fixture-fail")) return new Response("", { status: 503 });
  if (task === "hang" || text.includes("fixture-hang")) {
    process.stderr.write("fixture: request started\n");
    return new Promise((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(request.signal.reason));
    });
  }
  const answers = Object.fromEntries(
    Object.entries(questions).map(([name, question]) => [name, answer(question, model, text)]),
  );
  return Response.json({ model, answers });
};
