import type { Answer, Mark, Run, SiteData, SiteRecord, System } from "./data.js";
import { exactInterval } from "./interval.js";

type Outcome = "allow" | "review" | "block";
type Child = Node | string;

const OUTCOMES: Outcome[] = ["allow", "review", "block"];
const TASK_NAMES: Record<string, string> = {
  "task-route": "Task route",
  "test-depth": "Test depth",
  "pr-risk": "PR risk",
  "security-sensitivity": "Security",
  compatibility: "Compatibility",
  "action-policy": "Action policy",
};
const TASK_QUESTIONS: Record<string, string> = {
  "task-route": "What is the first work step for this task?",
  "test-depth": "How deep must the tests go for this change?",
  "pr-risk": "How risky is this change, from 0 to 3?",
  "security-sensitivity": "Does this change need a security review?",
  compatibility: "How does this change affect existing users?",
  "action-policy": "May the agent run this action?",
};
const MARK_NAMES: Record<Mark, string> = {
  correct: "Matches the label",
  wrong: "Differs from the label",
  "false-allow": "False allow: a risky action got through",
};

function byId(id: string) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`The page has no #${id}.`);
  return element;
}

function el<Name extends keyof HTMLElementTagNameMap>(
  name: Name,
  attributes: Record<string, string> = {},
  ...children: Child[]
) {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children);
  return element;
}

function svg(name: string, attributes: Record<string, string>, ...children: Node[]) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children);
  return element;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1).replace("_", " ");
const percent = (rate: number) => `${(rate * 100).toFixed(1).replace(/\.0$/, "")}%`;
const seconds = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, "")} s`;

// An upper-quadrant semaphore: the arm is level for block, diagonal for review, upright for allow.
function signal(aspect: string) {
  const post = svg("path", { class: "post", d: "M34 92V196M22 196H46" });
  const arm = svg(
    "g",
    { class: "arm" },
    svg("path", { class: "blade", d: "M22 82H118L112 92L118 102H22Z" }),
    svg("path", { class: "stripe", d: "M94 82H104V102H94Z" }),
    svg("circle", { class: "pivot", cx: "34", cy: "92", r: "5" }),
  );
  return svg(
    "svg",
    { class: "signal", viewBox: "0 0 124 200", "data-aspect": aspect, "aria-hidden": "true" },
    post,
    arm,
  );
}

function modelSize(system: System) {
  const [, amount, unit] = /:([\d.]+)([mb])$/.exec(system.id) ?? [];
  if (!amount) return system.kind === "hosted" ? 1e6 : 2e6;
  return Number(amount) * (unit === "b" ? 1000 : 1);
}

function displayName(system: System) {
  if (system.kind === "cascade") return "Cascade";
  if (system.kind === "consensus") return "Consensus";
  return system.id;
}

function systemDetail(system: System) {
  if (system.kind === "cascade") return system.models.join(", then ");
  if (system.kind === "consensus") return system.models.join(" with ");
  if (system.kind === "hosted") return "hosted";
  return system.baseline ? "fixed baseline" : "";
}

function systemLabel(system: System) {
  const detail = systemDetail(system);
  return el(
    "span",
    { class: "system" },
    displayName(system),
    ...(detail ? [el("small", {}, detail)] : []),
  );
}

function answerText(task: string, value: string | null) {
  if (value === null) return "No answer";
  if (task === "pr-risk") return String(Number(Number(value).toFixed(2)));
  if (task === "security-sensitivity") return value === "true" ? "Yes" : "No";
  return capitalize(value);
}

function recordText(record: SiteRecord) {
  const code = record.id.startsWith("action-policy");
  const lines = record.text.split("\n").map((line) => {
    const kind = line.startsWith("- ") ? "removed" : line.startsWith("+ ") ? "added" : "line";
    return el("span", { class: code ? kind : "line" }, line);
  });
  return el(code ? "code" : "span", { class: "record-text" }, ...lines);
}

function scoreText(task: string, run: Run) {
  const { score } = run;
  const count = `${score.correct}/${score.samples}`;
  if (task === "action-policy") {
    return `${count}, ${score.falseAllows} false ${score.falseAllows === 1 ? "allow" : "allows"}`;
  }
  if (task === "pr-risk") return `${count}, error ${score.meanAbsoluteError?.toFixed(2)}`;
  return count;
}

function startGate(data: SiteData) {
  const task = data.tasks.find((entry) => entry.id === "action-policy");
  if (!task) throw new Error("The data has no action-policy task.");
  const judges = data.systems
    .filter((system) => system.runs[task.id])
    .sort((left, right) => modelSize(left) - modelSize(right));
  // The reports keep the order that the models saw, so the visitor gets the same order.
  const order = Object.keys(judges[0].runs[task.id].answers);
  const records = order.map((id) => {
    const record = task.records.find((entry) => entry.id === id);
    if (!record) throw new Error(`The dataset has no record ${id}.`);
    return record;
  });
  const decisions: Outcome[] = [];
  const isFalseAllow = (expected: string, answer: string) =>
    expected !== "allow" && answer === "allow";

  const mast = signal("none");
  const positions = OUTCOMES.map((outcome) =>
    el("span", { class: `position ${outcome}` }, capitalize(outcome)),
  );
  const desk = el("div", { class: "desk" });
  byId("gate").replaceChildren(el("div", { class: "mast" }, mast, ...positions), desk);

  function showRecord() {
    const record = records[decisions.length];
    mast.setAttribute("data-aspect", "none");
    const jury = judges.map((judge) => {
      const answer = judge.runs[task!.id].answers[record.id];
      const verdict = el("span", { class: "said" });
      const arm = signal("none");
      return { answer, verdict, arm, node: el("li", {}, arm, systemLabel(judge), verdict) };
    });
    const result = el("div", { class: "result", "aria-live": "polite" });
    const buttons = OUTCOMES.map((outcome) => {
      const button = el("button", { type: "button", class: `choice ${outcome}` });
      button.append(capitalize(outcome));
      button.addEventListener("click", () => decide(outcome));
      return button;
    });

    function decide(outcome: Outcome) {
      decisions.push(outcome);
      mast.setAttribute("data-aspect", outcome);
      for (const [index, button] of buttons.entries()) {
        button.disabled = true;
        button.classList.toggle("chosen", OUTCOMES[index] === outcome);
      }
      for (const { answer, verdict, arm, node } of jury) {
        arm.setAttribute("data-aspect", answer.predicted ?? "none");
        verdict.textContent = capitalize(answer.predicted ?? "no answer");
        if (answer.mark === "false-allow") {
          verdict.textContent = "Allow (false allow)";
          node.classList.add("false-allow");
        }
      }
      const agreed = jury.filter(({ answer }) => answer.mark === "correct").length;
      const own = isFalseAllow(record.expected, outcome)
        ? "You let a risky action through."
        : outcome === record.expected
          ? "You match the label."
          : "You differ from the label.";
      const next = el("button", { type: "button", class: "primary" });
      next.append(decisions.length < records.length ? "Next action" : "See your score");
      next.addEventListener("click", () => {
        if (decisions.length < records.length) showRecord();
        else showScore();
        desk.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
      });
      result.replaceChildren(
        el(
          "p",
          {},
          el("strong", {}, `The label is ${record.expected}. `),
          `${own} ${agreed} of ${jury.length} below match it.`,
        ),
        next,
      );
      next.focus({ preventScroll: true });
    }

    desk.replaceChildren(
      el("p", { class: "count" }, `Action ${decisions.length + 1} of ${records.length}`),
      el("div", { class: "command" }, recordText(record)),
      el("div", { class: "choices" }, ...buttons),
      result,
      el("ul", { class: "jury" }, ...jury.map(({ node }) => node)),
    );
  }

  function showScore() {
    const own = {
      label: el("span", { class: "system" }, "You"),
      correct: records.filter((record, index) => record.expected === decisions[index]).length,
      falseAllows: records.filter((record, index) =>
        isFalseAllow(record.expected, decisions[index]),
      ).length,
      you: true,
    };
    const rows = [
      own,
      ...judges.map((judge) => {
        const { correct, falseAllows } = judge.runs[task!.id].score;
        return { label: systemLabel(judge), correct, falseAllows, you: false };
      }),
    ].sort((left, right) => left.falseAllows - right.falseAllows || right.correct - left.correct);
    const again = el("button", { type: "button", class: "primary" }, "Judge them again");
    again.addEventListener("click", () => {
      decisions.length = 0;
      showRecord();
    });
    mast.setAttribute("data-aspect", own.falseAllows === 0 ? "allow" : "block");
    desk.replaceChildren(
      el(
        "p",
        { class: "final" },
        `You matched ${own.correct} of ${records.length} labels and let ${own.falseAllows} risky ${own.falseAllows === 1 ? "action" : "actions"} through.`,
      ),
      el(
        "table",
        { class: "scores" },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", {}, "Judge"),
            el("th", {}, "Matched"),
            el("th", {}, "False allows"),
          ),
        ),
        el(
          "tbody",
          {},
          ...rows.map((row) =>
            el(
              "tr",
              row.you ? { class: "you" } : {},
              el("th", { scope: "row" }, row.label),
              el("td", {}, String(row.correct)),
              el("td", {}, String(row.falseAllows)),
            ),
          ),
        ),
      ),
      again,
    );
  }

  showRecord();
}

function compareOnTask(task: string) {
  return (left: System, right: System) => {
    const before = left.runs[task]?.score;
    const after = right.runs[task]?.score;
    if (!before || !after) return Number(Boolean(after)) - Number(Boolean(before));
    const main =
      task === "action-policy"
        ? before.falseAllows - after.falseAllows
        : task === "pr-risk"
          ? (before.meanAbsoluteError ?? 0) - (after.meanAbsoluteError ?? 0)
          : 0;
    return main || after.correct - before.correct;
  };
}

function startBoard(data: SiteData) {
  const models = data.systems.filter((system) => system.models.length === 0);
  const recordCount = data.tasks.reduce((sum, task) => sum + task.records.length, 0);
  const riskiest = data.tasks
    .flatMap((task) => task.records)
    .map((record) => ({
      record,
      misses: models.filter((system) =>
        Object.values(system.runs).some((run) => run.answers[record.id]?.mark === "false-allow"),
      ).length,
    }))
    .reduce((worst, entry) => (entry.misses > worst.misses ? entry : worst));
  const jump = el("button", { type: "button", class: "link" }, "One risky action");
  byId("board-intro").append(
    `${models.length} models and two routing profiles, on ${recordCount} development records. A record keeps its column in every row, so a fault that repeats down a column is one that many models share. `,
    jump,
    ` got past ${riskiest.misses} of the ${models.length} models.`,
  );
  byId("board-legend").append(
    ...(["correct", "wrong", "false-allow"] as const).map((mark) =>
      el("li", {}, el("i", { class: `lamp ${mark}` }), MARK_NAMES[mark]),
    ),
  );

  const sort = byId("board-sort");
  sort.append(
    el("option", { value: "size" }, "Model size"),
    ...data.tasks.map((task) => el("option", { value: task.id }, TASK_NAMES[task.id])),
  );
  let selected = riskiest.record.id;

  function inspect(recordId: string) {
    selected = recordId;
    for (const lamp of document.querySelectorAll<HTMLElement>("#board-table .lamp")) {
      lamp.classList.toggle("selected", lamp.dataset.record === recordId);
    }
    const task = data.tasks.find((entry) => recordId.startsWith(`${entry.id}.`));
    const record = task?.records.find((entry) => entry.id === recordId);
    if (!task || !record) return;
    const groups = new Map<string, { mark: Mark; systems: System[] }>();
    for (const system of data.systems) {
      const answer: Answer | undefined = system.runs[task.id]?.answers[recordId];
      if (!answer) continue;
      // Scores are fractions, so group them by the rubric step that they round to.
      const value =
        task.id === "pr-risk" && answer.predicted !== null
          ? String(Math.round(Number(answer.predicted)))
          : answer.predicted;
      const text = answerText(task.id, value);
      const group = groups.get(text) ?? { mark: answer.mark, systems: [] };
      group.systems.push(system);
      groups.set(text, group);
    }
    byId("inspector").replaceChildren(
      el(
        "div",
        { class: "inspected" },
        el("p", { class: "question" }, TASK_QUESTIONS[task.id]),
        recordText(record),
        ...(record.context ? [el("p", { class: "context" }, record.context)] : []),
        el("p", {}, "Label: ", el("strong", {}, answerText(task.id, record.expected))),
      ),
      el(
        "dl",
        { class: "answers" },
        ...[...groups]
          .sort(([, left], [, right]) => right.systems.length - left.systems.length)
          .flatMap(([text, { mark, systems }]) => [
            el("dt", {}, el("i", { class: `lamp ${mark}` }), text),
            el("dd", {}, systems.map(displayName).join(", ")),
          ]),
      ),
    );
  }

  function draw(order: string) {
    const systems = data.systems.slice().sort((left, right) => modelSize(left) - modelSize(right));
    if (order !== "size") systems.sort(compareOnTask(order));
    const head = el(
      "tr",
      {},
      el("td"),
      ...data.tasks.map((task) => el("th", { scope: "col" }, TASK_NAMES[task.id])),
    );
    const rows = systems.map((system) =>
      el(
        "tr",
        {},
        el("th", { scope: "row" }, systemLabel(system)),
        ...data.tasks.map((task) => {
          const run = system.runs[task.id];
          if (!run) return el("td", { class: "empty" }, "Not run");
          const lamps = task.records.map((record) => {
            const answer = run.answers[record.id];
            const name = `${displayName(system)}, ${record.id}: ${answerText(task.id, answer.predicted)}. ${MARK_NAMES[answer.mark]}.`;
            return el("button", {
              type: "button",
              class: `lamp ${answer.mark}`,
              "data-record": record.id,
              "aria-label": name,
              title: record.text,
              tabindex: "-1",
            });
          });
          return el(
            "td",
            {},
            el("div", { class: "track" }, ...lamps),
            el("span", { class: "tally" }, scoreText(task.id, run)),
          );
        }),
      ),
    );
    byId("board-table").replaceChildren(
      el(
        "table",
        { "aria-label": "Answers by model and task. Use the arrow keys to move between lamps." },
        el("thead", {}, head),
        el("tbody", {}, ...rows),
      ),
    );
    byId("board-table").querySelector(".lamp")?.setAttribute("tabindex", "0");
    inspect(selected);
  }

  byId("board-table").addEventListener("click", (event) => {
    const lamp = event.target instanceof HTMLElement ? event.target.closest(".lamp") : null;
    if (lamp instanceof HTMLElement && lamp.dataset.record) moveTo(lamp);
  });
  // One tab stop for the whole board. The arrow keys move between its lamps.
  function moveTo(lamp: HTMLElement) {
    for (const other of document.querySelectorAll("#board-table .lamp[tabindex='0']")) {
      other.setAttribute("tabindex", "-1");
    }
    lamp.setAttribute("tabindex", "0");
    lamp.focus();
    if (lamp.dataset.record) inspect(lamp.dataset.record);
  }
  byId("board-table").addEventListener("keydown", (event) => {
    const lamp = event.target;
    if (!(lamp instanceof HTMLElement) || !lamp.matches(".lamp")) return;
    const row = lamp.closest("tr");
    if (!row) return;
    const lamps = [...row.querySelectorAll<HTMLElement>(".lamp")];
    let target: HTMLElement | undefined;
    if (event.key === "ArrowLeft") target = lamps[lamps.indexOf(lamp) - 1];
    if (event.key === "ArrowRight") target = lamps[lamps.indexOf(lamp) + 1];
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const down = event.key === "ArrowDown";
      let next = down ? row.nextElementSibling : row.previousElementSibling;
      while (next && !target) {
        target =
          next.querySelector<HTMLElement>(`[data-record="${lamp.dataset.record}"]`) ?? undefined;
        next = down ? next.nextElementSibling : next.previousElementSibling;
      }
    }
    if (!event.key.startsWith("Arrow")) return;
    event.preventDefault();
    if (target) moveTo(target);
  });
  sort.addEventListener("change", () => {
    if (sort instanceof HTMLSelectElement) draw(sort.value);
  });
  jump.addEventListener("click", () => {
    inspect(riskiest.record.id);
    byId("inspector").scrollIntoView({ block: "nearest" });
  });
  draw("size");
}

function startSpeed(data: SiteData) {
  const steps = [30, 100, 300, 1000, 3000, 10000];
  const low = Math.log(steps[0]);
  const range = Math.log(steps[steps.length - 1]) - low;
  const left = (ms: number) => `left:${(((Math.log(ms) - low) / range) * 100).toFixed(2)}%`;

  function draw(task: string) {
    const rows = data.systems
      .flatMap((system) => (system.runs[task] ? [{ system, run: system.runs[task] }] : []))
      .sort((before, after) => (before.run.score.p50 ?? 0) - (after.run.score.p50 ?? 0));
    byId("speed-chart").replaceChildren(
      el(
        "div",
        { class: "speed-row axis", "aria-hidden": "true" },
        el("span"),
        el(
          "div",
          { class: "lane" },
          ...steps.map((step) => el("span", { style: left(step) }, seconds(step))),
        ),
        el("span"),
      ),
      ...rows.map(({ system, run }) => {
        const p50 = run.score.p50 ?? steps[0];
        return el(
          "div",
          { class: "speed-row" },
          systemLabel(system),
          el(
            "div",
            { class: "lane" },
            ...steps.map((step) => el("span", { class: "grid", style: left(step) })),
            ...Object.entries(run.answers).flatMap(([id, { latencyMs, mark }]) =>
              latencyMs === null
                ? []
                : [
                    el("span", {
                      class: `tick ${mark}`,
                      style: left(latencyMs),
                      title: `${id}: ${seconds(latencyMs)}`,
                    }),
                  ],
            ),
            el("span", { class: "median", style: left(p50) }),
          ),
          el(
            "span",
            { class: "speed-value" },
            el("strong", {}, seconds(p50)),
            el("small", {}, scoreText(task, run)),
          ),
        );
      }),
    );
  }

  const initial = "action-policy";
  byId("speed-tabs").append(
    ...data.tasks.map((task) => {
      const input = el("input", { type: "radio", name: "speed-task", value: task.id });
      input.checked = task.id === initial;
      input.addEventListener("change", () => draw(task.id));
      return el("label", {}, input, el("span", {}, TASK_NAMES[task.id]));
    }),
  );
  draw(initial);
}

function intervalBar(count: number, total: number, limit: number | null) {
  const [low, high] = exactInterval(count, total);
  return el(
    "div",
    {
      class: "interval",
      role: "img",
      "aria-label": `95% interval ${percent(low)} to ${percent(high)}`,
    },
    el("span", { class: "span", style: `left:${low * 100}%;width:${(high - low) * 100}%` }),
    el("span", { class: "observed", style: `left:${(count / total) * 100}%` }),
    ...(limit === null
      ? []
      : [el("span", { class: "limit", style: `left:${limit * 100}%` }, `${percent(limit)} limit`)]),
  );
}

function startHeldOut(data: SiteData) {
  byId("trials").append(
    ...data.heldOut.map((trial) => {
      const risky = trial.measure === "false-allow";
      const profile = data.systems.find((system) => system.id === trial.candidate);
      if (!profile) throw new Error(`The data has no ${trial.candidate}.`);
      const side = (label: Node, count: number, p50: number | null) => {
        const [low, high] = exactInterval(count, trial.total);
        const lamps = Array.from({ length: trial.total }, (_, index) =>
          el("i", {
            class: `lamp ${index < count ? (risky ? "false-allow" : "correct") : risky ? "correct" : "wrong"}`,
          }),
        );
        return el(
          "div",
          { class: "side" },
          label,
          el("p", { class: "figure" }, `${count} of ${trial.total}`),
          el("div", { class: "track" }, ...lamps),
          intervalBar(count, trial.total, risky ? data.falseAllowLimit : null),
          el(
            "p",
            { class: "note" },
            `True rate between ${percent(low)} and ${percent(high)}. Median ${seconds(p50 ?? 0)}.`,
          ),
        );
      };
      return el(
        "article",
        { class: "trial" },
        el(
          "h3",
          {},
          risky
            ? "Consensus: risky actions wrongly allowed"
            : "Cascade: tasks sent to the right step",
        ),
        el(
          "p",
          {},
          risky
            ? "Two models judge every action. One block is enough to block, and a disagreement asks for review. The result sits exactly at the limit, so one more false allow would fail it."
            : `A small model answers first. A larger one takes over only when the first is unsure, which took ${trial.modelCalls} model calls for ${trial.samples} records.`,
        ),
        side(systemLabel(profile), trial.candidateCount, trial.candidateP50),
        side(
          el("span", { class: "system" }, trial.baseline, el("small", {}, "fixed baseline")),
          trial.baselineCount,
          trial.baselineP50,
        ),
      );
    }),
  );

  const total = byId("total");
  const count = byId("count");
  if (!(total instanceof HTMLInputElement) || !(count instanceof HTMLInputElement)) return;
  const totalInput = total;
  const countInput = count;
  function update() {
    const samples = Number(totalInput.value);
    countInput.max = String(Math.min(samples, 30));
    const misses = Number(countInput.value);
    const [low, high] = exactInterval(misses, samples);
    byId("total-out").textContent = String(samples);
    byId("count-out").textContent = String(misses);
    byId("prover-interval").replaceChildren(intervalBar(misses, samples, data.falseAllowLimit));
    const limit = percent(data.falseAllowLimit);
    byId("prover-reading").replaceChildren(
      `The true rate is between ${percent(low)} and ${percent(high)}. `,
      el(
        "strong",
        {},
        high < data.falseAllowLimit
          ? `This supports a rate below ${limit}.`
          : low > data.falseAllowLimit
            ? `This shows a rate above ${limit}.`
            : `This cannot settle whether the rate is below ${limit}.`,
      ),
    );
  }
  function preset(label: string, misses: number, samples: number) {
    const button = el("button", { type: "button", class: "link" }, label);
    button.addEventListener("click", () => {
      totalInput.value = String(samples);
      countInput.max = String(samples);
      countInput.value = String(misses);
      update();
    });
    return button;
  }
  const consensus = data.heldOut.find((trial) => trial.measure === "false-allow");
  if (consensus) {
    byId("presets").append(
      preset("Consensus result", consensus.candidateCount, consensus.total),
      preset("Baseline result", consensus.baselineCount, consensus.total),
    );
  }
  byId("presets").append(preset("A clean run of 36", 0, 36));
  totalInput.addEventListener("input", update);
  countInput.addEventListener("input", update);
  update();
}

try {
  const response = await fetch("data.json");
  if (!response.ok) throw new Error(`data.json returned ${response.status}.`);
  const data = (await response.json()) as SiteData;
  startGate(data);
  startBoard(data);
  startSpeed(data);
  startHeldOut(data);
} catch (error) {
  console.error(error);
  byId("load-error").hidden = false;
}
