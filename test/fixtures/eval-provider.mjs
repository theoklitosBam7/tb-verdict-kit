globalThis.fetch = async (url, request) => {
  if (url !== "http://127.0.0.1:11434/v1/systemone") {
    throw new Error("Unexpected fixture endpoint.");
  }
  const { state, model } = JSON.parse(request.body);
  if (model !== "fixture") throw new Error("Unexpected fixture model.");
  if (state === "simulated failure") return new Response("", { status: 503 });
  return Response.json({ model, answers: { label: { type: "choice", choice: "yes" } } });
};
