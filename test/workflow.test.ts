import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { labelToClass, parseDot } from "../src/dot/parse.ts";
import { evaluateCondition, parseCondition } from "../src/workflow/condition.ts";
import { buildGate, matchOption, parseAccelerator } from "../src/workflow/human.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { buildWorkflow, parseDuration } from "../src/workflow/model.ts";
import { extractDirective } from "../src/workflow/routing.ts";
import { selectNext } from "../src/workflow/select.ts";
import { parseStylesheet, resolveStyle } from "../src/workflow/stylesheet.ts";
import { TemplateError, render, shellQuote } from "../src/workflow/template.ts";
import { describePiResources, piResourceArgs, resolvePiResources } from "../src/workflow/pi-resources.ts";
import { formatRunCost, formatTotalCost } from "../src/tui/draw.ts";

const FABRO_EXAMPLE = `
digraph ImplementFeature {
    graph [
        goal="Implement a feature with tests and code review",
        model_stylesheet="
            *        { model: claude-haiku-4-5;reasoning_effort: low; }
            .coding  { model: claude-sonnet-4-5;reasoning_effort: high; }
            #review  { model: claude-sonnet-4-5;reasoning_effort: high; }
        "
    ]
    rankdir=LR

    start [shape=Mdiamond, label="Start"]
    exit  [shape=Msquare, label="Exit"]

    // Planning phase
    plan [label="Plan", shape=tab, prompt="Create a detailed implementation plan for: {{ goal }}"]

    /* Human approval */
    approve [shape=hexagon, label="Approve Plan"]

    subgraph cluster_impl {
        label = "Implementation"
        node [thread_id="impl", fidelity="full"]
        implement [label="Implement", class="coding", prompt="Implement the approved plan."]
        test      [label="Write Tests", class="coding", prompt="Write comprehensive tests."]
    }

    validate [label="Run Tests", shape=parallelogram, script="cargo test 2>&1 || true"]
    gate     [shape=diamond, label="Tests passing?"]
    review [label="Code Review", shape=tab, prompt="Review the implementation for correctness."]

    start -> plan -> approve
    approve -> implement [label="[A] Approve"]
    approve -> plan      [label="[R] Revise"]
    implement -> test -> validate -> gate
    gate -> review    [label="Pass", condition="outcome=succeeded"]
    gate -> implement [label="Fix"]
    review -> exit
}
`;

describe("DOT-Parser", () => {
  it("liest Fabros vollständiges Beispiel", () => {
    const g = parseDot(FABRO_EXAMPLE);
    assert.equal(g.name, "ImplementFeature");
    assert.equal(g.attrs.rankdir?.text, "LR");
    assert.match(g.attrs.model_stylesheet!.text, /claude-haiku-4-5/);
    assert.equal(g.nodes.size, 9);
    assert.equal(g.edges.length, 10);
    assert.equal(g.undeclared.size, 0);
  });

  it("wendet Subgraph-Defaults und Label-Klassen an", () => {
    const g = parseDot(FABRO_EXAMPLE);
    const impl = g.nodes.get("implement")!;
    assert.equal(impl.attrs.thread_id?.text, "impl");
    assert.equal(impl.attrs.fidelity?.text, "full");
    assert.deepEqual(impl.subgraphClasses, ["implementation"]);
    assert.equal(g.nodes.get("plan")!.attrs.thread_id, undefined, "Defaults dürfen nicht nach außen lecken");
  });

  it("expandiert Kantenketten mit gemeinsamen Attributen", () => {
    const g = parseDot(`digraph G { a [prompt="x"] b [prompt="y"] c [prompt="z"] a -> b -> c [weight=2] }`);
    assert.deepEqual(
      g.edges.map((e) => [e.from, e.to, e.attrs.weight?.text]),
      [["a", "b", "2"], ["b", "c", "2"]],
    );
  });

  it("akzeptiert unquotierte Fabro-Werte", () => {
    const g = parseDot(`digraph G { a [model=claude-sonnet-4-5, timeout=900s, other=gpt-5.4, n=-1] }`);
    const a = g.nodes.get("a")!.attrs;
    assert.equal(a.model?.text, "claude-sonnet-4-5");
    assert.equal(a.timeout?.text, "900s");
    assert.equal(a.other?.text, "gpt-5.4");
    assert.equal(a.n?.text, "-1");
  });

  it("merkt sich undeklarierte Kantenknoten", () => {
    const g = parseDot(`digraph G { a [prompt="x"]; a -> b }`);
    assert.equal(g.undeclared.get("b"), 1);
  });

  it("erkennt a->b ohne Leerzeichen", () => {
    const g = parseDot(`digraph G { a->b; a; b }`);
    assert.equal(g.edges[0]?.to, "b");
  });

  it("lehnt undirected graph ab", () => {
    assert.throws(() => parseDot(`graph G { a }`), /digraph/);
  });

  it("macht aus Labels Klassennamen", () => {
    assert.equal(labelToClass("Loop A"), "loop-a");
    assert.equal(labelToClass("Implementation"), "implementation");
  });
});

describe("Workflow-Modell und Validierung", () => {
  it("leitet Knotentypen aus Shape, script und ID ab", () => {
    const wf = buildWorkflow(parseDot(FABRO_EXAMPLE));
    const types = Object.fromEntries([...wf.nodes.values()].map((n) => [n.id, n.type]));
    assert.deepEqual(types, {
      start: "start",
      exit: "exit",
      plan: "prompt",
      approve: "human",
      implement: "agent",
      test: "agent",
      validate: "command",
      gate: "conditional",
      review: "prompt",
    });
    const inferred = buildWorkflow(parseDot(`digraph G { build [script="make"] start; End }`));
    assert.equal(inferred.nodes.get("build")!.type, "command");
    assert.equal(inferred.nodes.get("start")!.type, "start");
    assert.equal(inferred.nodes.get("End")!.type, "exit");
  });

  it("findet im Fabro-Beispiel keine Fehler", () => {
    const { diagnostics } = loadWorkflowSource(FABRO_EXAMPLE);
    assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
  });

  it("meldet typische Fehler", () => {
    const { diagnostics } = loadWorkflowSource(`
      digraph Bad {
        start [shape=Mdiamond]
        exit [shape=Msquare]
        a [label="ohne Prompt"]
        lonely [prompt="nie erreicht"]
        fan [shape=component]
        start -> a -> fixx
        a -> fan -> exit
        lonely -> exit
        exit -> a
        a -> exit [condition="outcome=succeeded &&"]
      }`);
    const messages = diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("\n");
    assert.match(messages, /"fixx" wird in einer Kante verwendet, aber nie deklariert/);
    assert.match(messages, /LLM-Knoten "a" braucht ein prompt/);
    assert.match(messages, /"lonely" ist vom Start aus nicht erreichbar/);
    assert.match(messages, /"parallel" \(fan\) wird in pi-board v1 nicht unterstützt/);
    assert.match(messages, /Exit-Knoten darf keine ausgehenden Kanten/);
    assert.match(messages, /Bedingung/);
  });

  it("verlangt fidelity=full für thread_id", () => {
    const { diagnostics } = loadWorkflowSource(`
      digraph T { start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="x", thread_id="t"] start -> a -> exit }`);
    assert.ok(diagnostics.some((d) => /thread_id setzt fidelity="full" voraus/.test(d.message)));
  });

  it("parst Dauern", () => {
    assert.equal(parseDuration("900s"), 900_000);
    assert.equal(parseDuration("250ms"), 250);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("30"), 30_000);
    assert.equal(parseDuration("bad"), undefined);
  });
});

describe("Bedingungen", () => {
  const scope = {
    outcome: "succeeded",
    preferred_label: "Approve",
    context: { score: "85", log: "an error happened", tags: ["a", "b"], "context.raw": "x", flag: "false", version: "v2.1" },
  };
  const check = (expr: string) => evaluateCondition(parseCondition(expr), scope);

  it("vergleicht outcome und Kontext", () => {
    assert.equal(check("outcome=succeeded"), true);
    assert.equal(check("outcome!=failed"), true);
    assert.equal(check("context.score > 80"), true);
    assert.equal(check("score >= 86"), false);
    assert.equal(check("context.log contains error"), true);
    assert.equal(check("tags contains b"), true);
    assert.equal(check("context.version matches ^v2\\."), true);
    assert.equal(check('preferred_label="Approve"'), true);
  });

  it("verknüpft mit && || und !", () => {
    assert.equal(check("outcome=failed || score > 80 && log contains error"), true);
    assert.equal(check("!outcome=failed"), true);
    assert.equal(check("!outcome=succeeded"), false);
    assert.equal(check("outcome=succeeded&&flag"), false);
  });

  it("prüft nackte Schlüssel auf Wahrheit", () => {
    assert.equal(check("score"), true);
    assert.equal(check("flag"), false);
    assert.equal(check("missing"), false);
  });

  it("meldet Syntaxfehler", () => {
    assert.throws(() => parseCondition("outcome="), /Wert erwartet/);
    assert.throws(() => parseCondition(""), /Leere Bedingung/);
  });
});

describe("Kantenauswahl", () => {
  const wf = buildWorkflow(parseDot(`
    digraph S {
      start [shape=Mdiamond] exit [shape=Msquare]
      checks [script="npm test"]
      fix [prompt="fix"]
      review [prompt="review"]
      gate [shape=hexagon, label="Mergen?"]
      soft [script="x", on_failure="succeed"]
      hard [script="x", on_failure="exit", retry_target="fix"]
      start -> checks
      checks -> review [condition="outcome=succeeded"]
      checks -> fix
      fix -> checks
      review -> gate [weight=1]
      review -> exit
      review -> fix [label="Changes"]
      gate -> exit [label="[M] Merge"]
      gate -> fix  [label="[R] Rework"]
      soft -> exit [condition="outcome=succeeded"]
      soft -> fix [condition="outcome=failed"]
      hard -> exit
    }`));

  it("bevorzugt zutreffende Bedingungen", () => {
    assert.equal(selectNext(wf, "checks", { status: "succeeded" }, {}).next, "review");
  });

  it("fällt bei failed auf die Kante ohne Bedingung zurück", () => {
    const s = selectNext(wf, "checks", { status: "failed" }, {});
    assert.equal(s.next, "fix");
    assert.equal(s.status, "failed");
  });

  it("nimmt bei mehreren Kanten das höchste weight", () => {
    assert.equal(selectNext(wf, "review", { status: "succeeded" }, {}).next, "gate");
  });

  it("folgt preferred_label und suggested_next_ids", () => {
    assert.equal(selectNext(wf, "review", { status: "succeeded", preferredLabel: "changes" }, {}).next, "fix");
    assert.equal(selectNext(wf, "review", { status: "succeeded", suggestedNextIds: ["nope", "exit"] }, {}).next, "exit");
    assert.equal(selectNext(wf, "gate", { status: "succeeded", preferredLabel: "[M] Merge" }, {}).next, "exit");
    assert.equal(selectNext(wf, "gate", { status: "succeeded", preferredLabel: "Rework" }, {}).next, "fix");
  });

  it("lässt gescheiterte Human-Gates nicht auf Kanten ohne Bedingung fallen", () => {
    const s = selectNext(wf, "gate", { status: "failed" }, {});
    assert.equal(s.next, undefined);
    assert.equal(s.status, "failed");
  });

  it("stuft bei on_failure=succeed hoch, aber explizite Bedingungen gewinnen", () => {
    assert.equal(selectNext(wf, "soft", { status: "failed" }, {}).next, "fix");
  });

  it("geht bei on_failure=exit zum Retry-Ziel statt zur Kante", () => {
    const s = selectNext(wf, "hard", { status: "failed" }, {});
    assert.equal(s.next, "fix");
    assert.match(s.reason, /Retry-Ziel/);
  });
});

describe("Human-Gates", () => {
  it("liest Tastenkürzel in allen Formaten", () => {
    assert.deepEqual(parseAccelerator("[A] Approve"), { key: "A", text: "Approve" });
    assert.deepEqual(parseAccelerator("r) Revise"), { key: "R", text: "Revise" });
    assert.deepEqual(parseAccelerator("M - Merge now"), { key: "M", text: "Merge now" });
    assert.deepEqual(parseAccelerator("Just text"), { text: "Just text" });
  });

  it("baut Optionen aus den Kanten und erkennt Eingaben", () => {
    const wf = buildWorkflow(parseDot(`digraph H {
      g [shape=hexagon, label="Plan annehmen?"]
      a [prompt="a"] b [prompt="b"] c [prompt="c"]
      g -> a [label="[A] Accept"]
      g -> b [label="[R] Revise"]
      g -> c [freeform=true]
    }`));
    const gate = buildGate(wf, "g");
    assert.equal(gate.question, "Plan annehmen?");
    assert.deepEqual(gate.options.map((o) => o.key), ["A", "R"]);
    assert.equal(gate.freeformTo, "c");
    assert.equal(matchOption(gate, "a")?.to, "a");
    assert.equal(matchOption(gate, "revise")?.to, "b");
    assert.equal(matchOption(gate, "something else"), undefined);
  });
});

describe("Routing-Direktiven", () => {
  it("nimmt das letzte Objekt mit Routing-Feldern", () => {
    const text = 'Erst {"foo": 1}, dann {"outcome":"failed","failure_reason":"x"}\nund am Ende {"outcome":"succeeded","context_updates":{"score":90}}';
    assert.deepEqual(extractDirective(text).directive, { outcome: "succeeded", context_updates: { score: 90 } });
  });

  it("ignoriert Objekte ohne Routing-Felder und Klammern in Strings", () => {
    const text = 'Code: {"a": "}"} und ```json\n{"preferred_next_label": "Changes {x}"}\n```';
    assert.deepEqual(extractDirective(text).directive, { preferred_next_label: "Changes {x}" });
    assert.deepEqual(extractDirective("kein json").directive, undefined);
  });

  it("meldet falsch typisierte Direktiven", () => {
    assert.match(extractDirective('{"outcome":"great"}').error ?? "", /outcome muss/);
  });
});

describe("Stylesheet", () => {
  const rules = parseStylesheet(`
    * { model: claude-haiku-4-5; reasoning_effort: low; }
    /* Kommentar */
    tab { reasoning_effort: medium; }
    .coding { model: claude-sonnet-4-5; }
    #review { model: gpt-5; }
  `);
  it("löst pro Eigenschaft nach Spezifität auf", () => {
    assert.deepEqual(resolveStyle(rules, { id: "x", shape: "box", classes: [] }), {
      model: "claude-haiku-4-5",
      reasoning_effort: "low",
    });
    assert.deepEqual(resolveStyle(rules, { id: "x", shape: "tab", classes: ["coding"] }), {
      model: "claude-sonnet-4-5",
      reasoning_effort: "medium",
    });
    assert.equal(resolveStyle(rules, { id: "review", shape: "tab", classes: ["coding"] }).model, "gpt-5");
  });
  it("meldet kaputte Stylesheets", () => {
    assert.throws(() => parseStylesheet("* { model claude }"), /Ungültige Deklaration/);
    assert.throws(() => parseStylesheet("/* offen"), /nicht geschlossen/);
  });
});

describe("Budget und Versionen in der Validierung", () => {
  it("prüft budget, budget_steer und version", () => {
    const { diagnostics } = loadWorkflowSource(`digraph B {
      graph [budget="bald", budget_steer=vielleicht]
      start [shape=Mdiamond] exit [shape=Msquare]
      a [script="true", version=ja]
      g [shape=hexagon, label="?", version=true]
      start -> a -> g
      g -> exit [label="[O] Ok"] }`);
    const text = diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n");
    assert.match(text, /error: budget "bald" ist keine Dauer/);
    assert.match(text, /error: Graph-Attribut budget_steer muss true oder false sein/);
    assert.match(text, /error: "a": version muss true oder false sein/);
    assert.match(text, /warning: "g": version=true wirkt nur/);
  });
  it("warnt bei Budget-Bedingungen ohne budget", () => {
    const { diagnostics } = loadWorkflowSource(`digraph B { start [shape=Mdiamond] exit [shape=Msquare]
      a [script="true"] start -> a
      a -> exit [condition="internal.budget_exhausted"]
      a -> exit }`);
    assert.ok(diagnostics.some((d) => d.level === "warning" && /kein budget/.test(d.message)));
  });
});

describe("Kostenanzeige", () => {
  it("zeigt Kosten ?, wenn Tokens ohne Preis gemeldet werden", () => {
    assert.equal(formatRunCost({ tokens: 99_000, cost: 0 }), "Kosten ?");
    assert.equal(formatRunCost({ tokens: 0, cost: 0 }), "$0.00");
    assert.equal(formatRunCost({ tokens: 10, cost: 0.123 }), "$0.12");
    assert.equal(formatTotalCost([{ stats: { tokens: 5, cost: 0.1 } }, { stats: { tokens: 9, cost: 0 } }]), "$0.10 +?");
    assert.equal(formatTotalCost([{ stats: { tokens: 5, cost: 0.1 } }]), "$0.10");
  });
});

describe("pi-Ressourcen", () => {
  const graph = (src: string) => buildWorkflow(parseDot(src));

  it("nimmt ohne Angaben den pi-Standard", () => {
    const wf = graph(`digraph R { a [prompt="x"] }`);
    const r = resolvePiResources(wf.nodes.get("a")!.attrs, wf.attrs);
    assert.deepEqual(r, { extensions: "all", skills: "all", mcp: true });
    assert.deepEqual(piResourceArgs(r), []);
  });

  it("Knoten überschreibt Graph, Listen werden zu -e und --skill", () => {
    const wf = graph(`digraph R {
      graph ["pi.extensions"="none", "pi.mcp"=false]
      a [prompt="x"]
      b [prompt="y", "pi.extensions"="builtin:mcp, ./ext/guard.ts", "pi.skills"="./skills/tdd"]
    }`);
    const a = resolvePiResources(wf.nodes.get("a")!.attrs, wf.attrs);
    assert.deepEqual(piResourceArgs(a), ["--no-extensions", "--no-mcp"]);
    const b = resolvePiResources(wf.nodes.get("b")!.attrs, wf.attrs);
    assert.deepEqual(piResourceArgs(b), ["--no-extensions", "-e", "builtin:mcp", "-e", "./ext/guard.ts", "--no-skills", "--skill", "./skills/tdd", "--no-mcp"]);
    assert.equal(describePiResources(b), "Extensions: builtin:mcp, ./ext/guard.ts · Skills: ./skills/tdd · ohne MCP");
  });

  it("validiert pi.mcp und warnt bei uneinheitlichen Threads", () => {
    const { diagnostics } = loadWorkflowSource(`digraph V {
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a", thread_id="t", fidelity="full", "pi.extensions"="none"]
      b [prompt="b", thread_id="t", fidelity="full", "pi.mcp"=nein]
      c [script="true", "pi.skills"="none"]
      start -> a -> b -> c -> exit }`);
    const text = diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n");
    assert.match(text, /error: "b": pi.mcp muss true oder false sein/);
    assert.match(text, /warning: "c": pi.extensions\/pi.skills\/pi.mcp wirken nur/);
    assert.match(text, /warning: Thread "t": Knoten haben unterschiedliche/);
  });
});

describe("Templates", () => {
  const scope = { goal: "Rate limiting", inputs: { task: "it's done" }, vars: {} };
  it("ersetzt goal, inputs und vars", () => {
    assert.equal(render("Plan für: {{ goal }} / {{inputs.task}}", scope), "Plan für: Rate limiting / it's done");
  });
  it("quotet Werte für die Shell", () => {
    assert.equal(render("echo {{ inputs.task }}", scope, shellQuote), `echo 'it'\\''s done'`);
  });
  it("meldet fehlende Variablen", () => {
    assert.throws(() => render("{{ inputs.missing }} {{ vars.x }}", scope), (err: unknown) => {
      assert.ok(err instanceof TemplateError);
      assert.deepEqual(err.missing, ["inputs.missing", "vars.x"]);
      return true;
    });
  });
});
