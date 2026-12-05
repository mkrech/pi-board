# pi-board

Ein Kanban-Board im Terminal, das Workflows im Stil von [Fabro](https://docs.fabro.sh) mit dem pi coding agent ausführt. Du beschreibst den Ablauf als DOT-Graph. pi-board legt pro Run einen git-Worktree an und startet für die LLM-Stages pi-Prozesse über RPC. Die Runs erscheinen als Karten in den Spalten Working, Pending, Verify und Merge. Fabro nennt sein Modell eine *dark software factory* – der Mensch definiert Specs, Gates und Verifikation, den Rest übernimmt die Fabrik; pi-board bringt diesen Ansatz ins Terminal.

```
 ◆ pi-board  ~/projects/api-server                                    2 laufend · 1 warten · $0.42 +?
┌▶───────────────────────────┐ ┌────────────────────────────┐ ┌────────────────────────────┐
│api-server #b061f6       2m │ │shared-types #43bafa     6m │ │cli-tools #7266af     1h 5m │
│Add rate limiting to auth   │ │Export utility type helpers │ │Add --verbose flag          │
│Feature › approve           │ │Quick › fix ⟳2              │ │Quick › exit                │
│? Plan annehmen?            │ │✗ checks: exit 1 → fix      │ │✓ checks · ✓ mergebereit    │
│±0                [a]nswer  │ │+183 -31  [w]atch [s]teer   │ │+56 -12   [m]erge [d]iscard │
└────────────────────────────┘ └────────────────────────────┘ └────────────────────────────┘
```

So sieht das Board im Demo-Modus (`--demo`) aus:

![pi-board im Demo-Modus: Karten in den Spalten Working, Pending und Verify](docs/example.png)

## Schnellstart

Du brauchst Node ≥ 22.18, git und ein eingerichtetes pi (`pi` im PATH).

```bash
cd pi-board
npm install
node bin/pi-board.ts --demo            # simulierte Runs, kein pi, keine Tokens
node bin/pi-board.ts init ~/mein-repo  # Beispiel-Workflows nach .board/workflows, Vorlage .board/check.sh
node bin/pi-board.ts ~/mein-repo       # Board für ein Repo öffnen
```

Voraussetzungen im Repo:

- mindestens ein Commit; im Haupt-Checkout ist der Branch ausgecheckt, in den gemergt werden soll
- Workflows, Specs, Pläne und `.board/check.sh` sind **committet**: Runs arbeiten im Worktree und sehen nur committete Dateien
- Checks: die Beispiele rufen `.board/check.sh` auf, ohne die Datei nur `npm test` (bei `package.json`), sonst schlagen sie fehl; siehe [Checks](#checks)

### pi-Pakete

pi-board selbst braucht keine pi-Extension, nur ein pi mit mindestens einem nutzbaren Modell. Für die Beispiel-Workflows sind diese Pakete sinnvoll (alle nutzerweit, `pi list` zeigt, was installiert ist):

| Paket | Installieren | Wofür | nötig? |
|---|---|---|---|
| Provider deiner Wahl, z. B. [pi-provider-kiro](https://www.npmjs.com/package/pi-provider-kiro) | `pi install npm:pi-provider-kiro` | Modelle über Kiro (`kiro/claude-sonnet-5-5` …); ohne Extension gehen die eingebauten Provider oder eigene in `~/.pi/agent/models.json` | ein Provider ja, welcher ist egal |
| [pi-subagents](https://github.com/nicobailon/pi-subagents) | `pi install npm:pi-subagents` | Werkzeug `subagent`: die Simplify-Runden in `implement-plan` prüfen parallel mit drei `reviewer`-Subagenten | nein, ohne prüfen sie nacheinander |
| [Matt Pococks Skills](https://github.com/mattpocock/skills) | `pi install git:github.com/mattpocock/skills` | Spec im pi-Chat erarbeiten (`/skill:grill-with-docs`, `/skill:to-spec`), siehe [Von der Spec zum Code](#von-der-spec-zum-code) | nein, `create-plan-from-task` geht auch ohne Spec |

Standardmodell und Thinking-Stufe stehen in `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`), siehe [Modelle](#modelle). Schränkt ein Workflow `pi.extensions` ein, müssen Provider- und Subagent-Extension in der Liste stehen.

Pro Repo läuft nur eine pi-board-Instanz (Sperre `.board/lock`); darin können beliebig viele Runs parallel laufen. Für Dauerbetrieb oder Zugriff von einem anderen Rechner pi-board in einem herdr-Pane starten.

## Bedienung

| Taste | Wirkung |
|---|---|
| `←→` `↑↓` (oder `hjkl`) | Spalte und Karte wählen |
| `n` | neuer Run: Workflow wählen (`←→`), Aufgabe und weitere Felder eingeben; `esc` bricht ab |
| `⏎` | Details: Ausführungspfad, Stage-Ausgaben, Gate-Antworten (✎ = mit Notiz) |
| `w` / `s` | Watch: Live-Stream von pi. Die Eingabe geht per `⏎` als steer, mit `tab` umgeschaltet als follow-up |
| `a` | offene Frage beantworten (Human-Gate oder Dialog einer pi-Extension), mit `tab` optional eine Notiz |
| `D` | Diff des Runs gegen die Basis |
| `m` | erfolgreich beendeten Run mergen (`--no-ff`), Worktree und Branch entfernen; bei Konflikten oder wenn der Run eine Datei anlegt, die im Repo unversioniert liegt (z. B. eine alte `.board/check.sh`), wird nichts geändert |
| `d` | beendeten Run verwerfen (löscht Worktree und Branch) |
| `x` | laufenden Run abbrechen (Worktree bleibt erhalten) |
| `/` | Karten filtern |
| `r` | unterbrochenen oder abgebrochenen Run am aktuellen Knoten fortsetzen |
| `f` | fertig machen: nach der laufenden Version aufhören (weicher Stopp, `x` bricht sofort ab) |
| `b` | Zeitbudget ändern, absolut (`45m`) oder relativ (`+15m`) |
| `q` | beenden; laufende Runs werden nach Rückfrage abgebrochen und beim nächsten Start als „unterbrochen“ angezeigt |

Scheitert ein Command-Knoten und seine Ausgabe enthält eine Zeile `FAIL: …`, `ERROR: …` oder `Fehler: …`, zeigt die Karte diese Zeile statt nur `exit 1`.

### Fortsetzen nach einem Neustart

Wird pi-board beendet oder stürzt ab, während Runs laufen, bietet es beim nächsten Start an, sie fortzusetzen; einzeln geht es mit `r` auf der Karte (auch für mit `x` abgebrochene Runs). Weiter geht es am unterbrochenen Knoten, im selben Worktree, mit gespeicherten Besuchen und Kontext:

| Knoten | Fortsetzen |
|---|---|
| Human-Gate | Frage wird neu gestellt |
| Command | wird neu ausgeführt |
| Agent ohne Thread, Prompt | startet neu mit Präambel |
| Agent im Thread (`thread_id` + `fidelity="full"`) | gespeicherte pi-Session wird wieder geöffnet (`pi --session`) und bekommt „Neu seit deiner letzten Stage“; fehlt sie, neue Session mit ausführlicher Zusammenfassung |

Der unterbrochene Besuch zählt nicht doppelt gegen `max_visits`. Der Workflow wird beim Fortsetzen neu geladen; gibt es den aktuellen Knoten nicht mehr, scheitert der Run mit einer Meldung.

Kosten zeigt pi-board so, wie pi sie meldet. Liefert ein Provider keine Preise (z. B. Kiro oder ein eigenes Gateway ohne Preise in `models.json`), steht dort „Kosten ?“ bzw. `+?` in der Summe.

## Von der Spec zum Code

Für größere Aufgaben trennen die Beispiele, wie bei Fabros `implement-issue`, das Planen vom Umsetzen. Dazwischen gibst du Plan und Checks frei:

```
Spec im pi-Chat          Plan-Run                          Freigabe          Umsetzungs-Run
(optional)               create-plan / -from-task          D lesen, m        implement-plan
grill-with-docs ──▶ spec.md ──▶ plan.md + .board/*.sh ──▶ in main ──▶ Code, Tests ──▶ m
to-spec
```

1. **Spec (optional):** im pi-Chat `/skill:grill-with-docs` und `/skill:to-spec`, mit lokalem Tracker (`/skill:setup-matt-pocock-skills`, „Local markdown“). Ergebnis: `.scratch/<feature>/spec.md`. Committen.
2. **Plan:** `n` → `create-plan`, Feld `spec` = Pfad relativ zum Repo (z. B. `.scratch/<feature>/spec.md`). Ohne Spec: `create-plan-from-task` mit einer Beschreibung im Feld Aufgabe. Ergebnis: `plan.md` und fehlende Checks (`.board/build.sh`, `.board/check.sh`, `.board/lint.sh`, falls ein Linter läuft).
3. **Freigabe:** Karte in Merge, mit `D` Plan und Checks lesen, mit `m` übernehmen. Der Merge ist die Freigabe; `d` verwirft den Plan.
4. **Umsetzung:** `n` → `implement-plan`, Feld `plan` = Pfad zur `plan.md`. Ergebnis nach dem Lauf mit `D` prüfen, mit `m` mergen.

Für kleine Aufgaben ohne Plan reichen `quick` oder `feature` (plant selbst, mit Gate).

## Workflows

Workflows sind `.fabro`- oder `.dot`-Dateien in `.board/workflows/`. pi-board liest sie bei jedem `n` neu; laufende Runs behalten ihren Graphen. Die mitgelieferten Beispiele erscheinen im Dialog mit „(Beispiel)“, aber nur, solange das Repo keine Datei mit demselben Namen hat; `pi-board init` kopiert sie samt `prompts/` und `scripts/` ins Repo, dort lassen sie sich anpassen. Sie nutzen eine Teilmenge von [Fabros DOT-Sprache](https://docs.fabro.sh/reference/dot-language):

```dot
digraph Quick {
    graph [goal="{{ inputs.task }}", max_node_visits=4]
    start [shape=Mdiamond]
    exit  [shape=Msquare]

    subgraph cluster_impl {
        label = "Implementation"
        node [thread_id="impl", fidelity="full"]
        implement [prompt="Setze um: {{ goal }}"]
        fix       [prompt="Die Checks schlagen fehl. Behebe die Ursache."]
    }
    checks [script="@scripts/check.sh"]

    start -> implement -> checks
    checks -> exit [condition="outcome=succeeded"]
    checks -> fix
    fix -> checks
}
```

| Fabro | pi-board |
|---|---|
| `box` (agent) | pi mit Tools im Worktree |
| `tab` (prompt) | pi mit `--no-tools`, eigene Session |
| `parallelogram` / `script=` | Shell im Worktree, Exit-Code 0 = `succeeded` |
| `hexagon` (human) | Pending-Karte; Optionen aus den Kanten-Labels (`[A] Approve`), `freeform=true` für Freitext |
| `diamond` (conditional) | wertet `condition=` aus |
| `thread_id` + `fidelity="full"` | eine pi-Session über mehrere Knoten; Folgeknoten bekommen „Neu seit deiner letzten Stage“ (z. B. die Check-Ausgabe) |
| `model_stylesheet`, `model`, `provider`, `reasoning_effort` | `--model`, `--provider`, `--thinking`; siehe [Modelle](#modelle) |
| `output_schema="routing"` | Routing-JSON am Ende der Antwort, mit Korrekturrunden |
| `max_visits`, `max_node_visits`, `max_retries`, `on_failure`, `retry_target`, `goal_gate`, `timeout` | wie bei Fabro |
| `{{ goal }}`, `{{ inputs.X }}` | Platzhalter; jedes `inputs.X` außer `task` wird ein eigenes Feld im Dialog „Neuer Run“ |
| `prompt="@datei.md"`, `script="@datei.sh"` | Datei relativ zur Workflow-Datei, beim Laden eingelesen; in Skripten werden Platzhalter für die Shell gequotet |
| `phase="plan"`, `"work"`, `"verify"` (pi-board) | Spalte, solange der Knoten läuft: `plan` und `work` in Working, `verify` in Verify; ab dem ersten `verify` bleibt die Karte in Verify, außer bei `plan`. Ohne Angabe: Command-Knoten sind `verify`, alle anderen `work` |

Command-Knoten und pi sehen die Umgebungsvariablen `PI_BOARD=1`, `PI_BOARD_RUN_ID`, `PI_BOARD_BRANCH` und `PI_BOARD_BASE_BRANCH`. Da pi-board nach jeder Stage einen Checkpoint committet, ist ein einfaches `git diff` meist leer; die Änderungen eines Runs zeigt `git diff "$PI_BOARD_BASE_BRANCH"...HEAD`.

Mitgeliefert sind in `examples/workflows/`:

| Workflow | Ablauf | Felder |
|---|---|---|
| `quick` | implement → checks ⇄ fix | Aufgabe |
| `bugfix` | diagnose → Gate → repair → checks ⇄ again | Aufgabe |
| `feature` | plan → Gate → implement → checks ⇄ fix → review (Approve/Changes) | Aufgabe |
| `create-plan` | check_spec → write_plan ⇄ check_plan; schreibt `plan.md` neben die Spec, legt fehlende Checks an, ändert keinen Code | Aufgabe, `spec` |
| `create-plan-from-task` | write_plan ⇄ check_plan; wie `create-plan`, aber aus der Beschreibung im Feld Aufgabe, Plan unter `.scratch/<kurzname>/plan.md` | Aufgabe |
| `implement-plan` | toolchain → preflight compile → preflight lint ⇄ fix → implement (TDD) → simplify ×2 → verify ⇄ fixup; Port von [Fabros implement-plan](https://github.com/fabro-sh/fabro/tree/main/.fabro/workflows/implement-plan), Abweichungen im Dateikopf | Aufgabe, `plan` |
| `versions` | next → checks ⇄ fix (grün = Version vN) → audit → nächste Version, bis Ziel erreicht, Budget um oder Stopp (`f`); siehe [unten](#versionen-und-zeitbudget) | Aufgabe |
| `goal` | work ⇄ Completion Audit (Done/Continue) → verify ⇄ fixup; aus [Fabro](https://github.com/fabro-sh/fabro/tree/main/.fabro/workflows/goal), das Audit läuft in einer eigenen Session (`#audit` im Stylesheet) | Aufgabe |

Was die Plan- und Umsetzungs-Workflows im Einzelnen tun:

- **`create-plan`** bricht sofort ab, wenn es die Spec nicht gibt, und schlägt committete Dateien mit gleichem Namen vor. Der Plan enthält Zusammenfassung, Dateien, Schritte mit Akzeptanzkriterien, Tests, Checks und offene Punkte. `check_plan` verlangt genau eine `plan.md`, `.board/build.sh` und `.board/check.sh`; neue Checks müssen auf dem jetzigen Stand grün sein, vorhandene bleiben unverändert, Code darf sich nicht ändern.
- **`create-plan-from-task`** teilt Prompt und Prüfskript mit `create-plan`. Ohne Spec stellt niemand Rückfragen: die Annahmen stehen im Plan unter „Offene Punkte“, beim Merge lesen.
- **`implement-plan`** hält ohne `.board/check.sh` gleich bei `toolchain` an. `.board/build.sh` und `.board/lint.sh` sind optional, ohne sie werden die Vorprüfungen übersprungen. `verify` übernimmt wie bei Fabro zuerst den Basis-Branch (bei Konflikten bricht es ab, `fixup` löst sie), dann build, lint und check. Die beiden Simplify-Runden nutzen denselben Prompt (Fabros Original); bei Fabro laufen sie mit zwei verschiedenen Modellen, hier über das Stylesheet einstellbar.

Prüfen kannst du einen Workflow mit `node bin/pi-board.ts check <datei>`; Fehler zeigt auch der Dialog „Neuer Run“ und verweigert dann den Start. Was von Fabro abweicht oder noch fehlt (Parallel-Knoten, Sub-Workflows), steht in [docs/decisions.md](docs/decisions.md).

### Checks

Die Beispiel-Workflows prüfen mit `.board/check.sh` im Worktree des Runs (über `scripts/check.sh`). Was ein Projekt prüft, steht damit im Repo, nicht im Workflow. Ohne die Datei läuft bei `package.json` noch `npm test`, sonst schlägt der Check mit „Kein Check konfiguriert“ fehl.

Konvention für `check.sh`:

- Exit-Code ungleich 0, wenn Build oder Tests fehlschlagen
- ebenfalls Fehler, wenn **keine Tests gefunden** werden, außer `PI_BOARD_ALLOW_NO_TESTS=1` ist gesetzt; das setzt `create-plan`, um neue Checks auf dem noch leeren Stand zu prüfen. Achtung: `python3 -m unittest` und pytest enden ohne Tests mit Exit-Code 5

So entsteht die Datei:

- `pi-board init` legt eine Vorlage passend zum erkannten Stack an (Node, Python mit uv, Python, Rust, Go); eine vorhandene `check.sh` bleibt unangetastet
- `create-plan` und `create-plan-from-task` legen sie zusammen mit dem Plan an, wenn sie fehlt, dazu `build.sh` und, falls ein Linter läuft (auch über `uvx`/`npx`), `lint.sh`. Das hilft bei einem leeren Repo, in dem es noch nichts zu erkennen gibt. Vor dem Merge mit `D` prüfen: der Agent schreibt hier den Maßstab für die Umsetzung

Die Agent-Knoten sollen `check.sh` danach nicht mehr ändern. Erzwungen wird das nicht, deshalb vor dem Merge im Diff darauf achten.

### Versionen und Zeitbudget

Für „früh eine kleine v1, dann Version für Version besser“ (pi-board-Erweiterung, kein Fabro-Standard):

| Attribut | Wo | Wirkung |
|---|---|---|
| `budget="20m"` | Graph | Zeitbudget des Runs; zählt nur Laufzeit, keine Pausen zwischen Unterbrechung und Fortsetzen. Im Lauf mit `b` änderbar |
| `budget_steer=true` | Graph | läuft das Budget während einer LLM-Stage ab (oder kommt ein Stopp), bekommt der Agent einmal per Steer Bescheid |
| `version=true` | Knoten | nach Erfolg: Änderungen committen, Tag `run/<id>/v<n>`; ohne Änderung seit der letzten Version kein neuer Tag |

Bedingungen können `internal.remaining_min`, `internal.elapsed_min`, `internal.budget_exhausted`, `internal.stop_requested` und `internal.version_count` nutzen. Agenten sehen Restbudget und Versionen im Block „Stand der Lieferung“.

Beim Mergen (`m`) wird bei Runs mit Versionen **die letzte veröffentlichte Version** übernommen, nicht später begonnene Arbeit; das geht auch, wenn der Run danach scheiterte oder abgebrochen wurde. Die Tags bleiben nach dem Merge erhalten, beim Verwerfen (`d`) werden sie gelöscht. Karte: `v2 · ⏱12m`, Detailansicht: Budget und Versionsliste.

### Modelle

Welches Modell ein Knoten bekommt, entscheidet in dieser Reihenfolge (das Erste gewinnt):

1. `model`, `provider`, `reasoning_effort` am Knoten
2. `model_stylesheet` im Graph
3. pis Standard aus `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`)

```dot
graph [goal="{{ inputs.task }}", max_node_visits=4,
       model_stylesheet="* { model: kiro/claude-sonnet-5-5; reasoning_effort: medium; } .implementation { reasoning_effort: high; }"]
```

Selektoren: `*` < Shape (`box`, `tab`) < `.klasse` (auch aus Subgraph-Labels, `"Implementation"` → `.implementation`) < `#knoten-id`. Modelle immer mit Provider-Präfix; verfügbare zeigt `pi --list-models`.

- Knoten im selben Thread behalten das Modell des ersten Knotens; ein anderes Modell braucht eine eigene Session.
- `implement-plan` setzt wie Fabro `reasoning_effort="xhigh"` bzw. `"max"` an seinen Knoten; das gewinnt über Stylesheet und Standard. Für eine andere Stufe die Datei mit `pi-board init` ins Repo kopieren und dort ändern. Hohe Stufen machen die Runs deutlich langsamer und teurer.

### pi-Ressourcen pro Run oder Knoten

Ohne Angabe lädt pi in jedem Run alle installierten Extensions, Skills und MCP-Server. Das lässt sich am Graph (für alle Knoten) oder am einzelnen Agent- bzw. Prompt-Knoten einschränken:

```dot
graph [goal="{{ inputs.task }}", pi.extensions=none, pi.mcp=false]
implement [prompt="…", pi.skills="./skills/tdd"]
review    [prompt="…", pi.extensions="builtin:mcp, ./ext/guard.ts"]
```

| Attribut | Werte | pi-Argumente |
|---|---|---|
| `pi.extensions` | `all` (Standard), `none`, Liste von Pfaden oder `builtin:<name>` | `--no-extensions`, je Eintrag `-e` |
| `pi.skills` | `all` (Standard), `none`, Liste von Pfaden | `--no-skills`, je Eintrag `--skill` |
| `pi.mcp` | `true` (Standard), `false` | `--no-mcp` |

Pfade gelten relativ zum Worktree, also zum Repo. In einem Thread teilen sich die Knoten eine pi-Session; es gilt die Einstellung des ersten ausgeführten Knotens. Achtung: Kommt der Provider oder das Subagent-Tool aus einer Extension (z. B. `pi-provider-kiro`, `pi-subagents`), muss sie bei `pi.extensions` mit aufgeführt werden.

## Dateien im Repo

| Pfad | Inhalt | in git |
|---|---|---|
| `.board/workflows/` | eigene Workflows samt `prompts/` und `scripts/` | ja |
| `.board/check.sh` | Tests ([Konvention](#checks)) | ja |
| `.board/build.sh`, `.board/lint.sh` | optionale Vorprüfungen von `implement-plan` | ja |
| `.scratch/<feature>/spec.md`, `plan.md` | Spec und Plan (Konvention von Matts lokalem Tracker und `create-plan`) | ja |
| `.board/runs/<id>.json` | Zustand der Runs | nein |
| `.board/sessions/<id>/` | pi-Sessions der Runs (mit Ergebnissen der Subagenten) | nein |
| `.board/lock` | Sperre der laufenden Instanz | nein |
| `../<repo>-run-<id>/` | Worktree eines Runs, Branch `run/<id>` | eigener Branch |

Die drei lokalen Einträge schließt pi-board über `.git/info/exclude` aus; die `.gitignore` des Repos bleibt unverändert.

## Architektur

![pi-board Architektur](docs/architecture.svg)

Der RunManager lädt den Workflow, legt den Worktree an und startet pro Run einen `WorkflowRunner`. Der Runner kennt `src/exec/` nicht. Er arbeitet nur gegen das Interface `Executors` aus `engine/types.ts`, das der RunManager hineinreicht: im Normalfall `createLocalExecutors` (pi über RPC, Shell, git), im Demo-Modus simulierte Executors aus `src/demo.ts`.

## Entwickeln

```bash
npm test                    # node --test: Parser, Engine, Workflows, Skripte (mit echtem git), Spalten, Sperre
npm run typecheck           # tsc
node scripts/snapshot.ts    # TUI headless mit Demo-Daten als Text rendern
node scripts/pi-smoke.ts    # echte pi-RPC-Anbindung prüfen (wenige Tokens), weitere pi-Argumente möglich
node scripts/e2e.ts         # Quick-Workflow mit echtem pi in einem Wegwerf-Repo
```

| Pfad | Inhalt |
|---|---|
| `src/dot/parse.ts` | DOT-Parser für Fabros Teilmenge |
| `src/workflow/` | Laden (inkl. `@datei`), Modell, Validierung, Bedingungen, Kantenauswahl, Stylesheet, Templates, Human-Gates, Routing-JSON, pi-Ressourcen |
| `src/engine/runner.ts` | Ausführung eines Runs |
| `src/exec/` | pi-RPC-Client, Shell, git (Worktrees, Merge mit Konflikt- und Kollisionsprüfung) |
| `src/board/` | RunManager (Worktrees, Zustand, Logs), Spaltenzuordnung, Sperre, Vorlagen für `check.sh` |
| `src/tui/` | Board, Detail, Watch, Diff, Dialoge |
| `examples/workflows/` | Beispiel-Workflows, `prompts/` und `scripts/` |
| `docs/` | `decisions.md` (Abweichungen von Fabro), `todo.md` (geplante Arbeiten), `ideas.md` (Ideen ohne Reihenfolge), `architecture.svg` |

## Sicherheit

pi läuft mit deinen normalen Rechten im Worktree, Command-Knoten führen Shell-Befehle aus dem Workflow aus. Beides kann außerhalb des Worktrees lesen und schreiben, z. B. im Home-Verzeichnis. Starte nur Workflows, denen du vertraust. Isolierung (eigene VM, microVM pro Run) ist in [docs/ideas.md](docs/ideas.md) beschrieben.
