# Entscheidungen und Abweichungen von Fabro

pi-board führt eine Teilmenge der [Fabro-Workflow-Sprache](https://docs.fabro.sh/reference/dot-language) aus. Hier steht, was festgelegt wurde und wo pi-board bewusst anders ist. Stand: Stufe 1 (v0.1).

## Festgelegt

| Thema | Entscheidung |
|---|---|
| Sprache, UI | TypeScript (Node ≥ 22.18, Type Stripping), `@earendil-works/pi-tui` im Alternate Screen |
| Agent | pi über `pi --mode rpc`, eigener kleiner Client (`src/exec/pi-rpc.ts`) statt `RpcClient`, weil der `node dist/cli.js` startet und keine Extension-Dialoge weiterreicht |
| Isolation | ein git-Worktree pro Run: `../<repo>-run-<id>`, Branch `run/<id>`, Basis = beim Start ausgecheckter Branch |
| Checkpoints | Commit nach jeder Agent- und Command-Stage, wenn sich etwas geändert hat (`pi-board(<id>): <knoten> #<besuch>`) |
| Merge | lokal `git merge --no-ff` in den Basis-Branch; Voraussetzung: Basis ist im Haupt-Checkout ausgecheckt und sauber. Danach Worktree und Branch entfernen |
| Workflows | `.board/workflows/*.fabro` im Repo, dazu die Beispiele aus `examples/workflows` |
| Zustand | `.board/runs/<id>.json`, pi-Sessions unter `.board/sessions/`; beides per `.git/info/exclude` ausgeschlossen (die `.gitignore` des Repos bleibt unverändert) |
| Sperre | `.board/lock` (PID, Rechner, Startzeit): nur eine pi-board-Instanz pro Repo. Eine verwaiste Sperre desselben Rechners wird übernommen; die Sperre eines anderen Rechners gilt immer als aktiv. Mehrere Runs pro Instanz sind davon nicht betroffen |
| Merge | prüft vorab mit `git merge-tree` auf Konflikte und ändert bei Konflikt nichts |
| Versionen und Budget | eigene Attribute `budget`, `budget_steer` (Graph) und `version` (Knoten), kein Fabro-Standard. Tags `run/<id>/v<n>`, beim Verwerfen gelöscht, beim Merge behalten. Merge übernimmt bei Runs mit Versionen den letzten Versions-Tag statt des Branch-Endes. Budget läuft weich ab (Kanten prüfen `internal.budget_exhausted`), optional mit einmaligem Steer-Hinweis |
| pi-Ressourcen | eigene Attribute `pi.extensions`, `pi.skills`, `pi.mcp` (kein Fabro-Standard), Knoten vor Graph, Standard wie pi selbst (alles laden). Wirken beim Öffnen einer pi-Session, in Threads also nur über den ersten Knoten |
| Spalten | aus dem Run-Zustand, nicht aus dem Graph: Human-Gate/pi-Dialog → Pending; Command/Conditional oder Agent nach dem ersten Command → Verify; Agent/Prompt davor → Working; beendet → Merge |
| Nicht unterstützt | Workflows mit `parallel`, `parallel.fan_in`, `wait`, `stack.manager_loop`, `backend="acp"` oder eigenem `output_schema` werden mit einer klaren Meldung abgelehnt |

## Lesarten, wo Fabros Doku offen ist

- **Conditional-Knoten** (`diamond`): Bedingungen sehen `outcome` und `preferred_label` der vorigen Stage. Der Diamant selbst überschreibt sie nicht.
- **Besuchslimit:** `max_visits=N` erlaubt N Ausführungen; der Versuch N+1 lässt den Run scheitern.
- **Retries:** `max_retries=N` bedeutet N+1 Versuche, nur bei Ausführungsfehlern (pi abgestürzt, nicht startbar). Ein `outcome: failed` des Agenten wird nicht wiederholt. `default_max_retries` ist 0.
- **Labels** werden ohne Kürzel, getrimmt und ohne Groß-/Kleinschreibung verglichen.
- **Keine passende Kante** nach einem erfolgreichen Knoten: der Run scheitert mit Hinweis auf den Knoten.
- **Stylesheet:** pro Eigenschaft gewinnt die höchste Spezifität (`*` < Shape < `.klasse` < `#id`); der Shape-Selektor passt auch auf den impliziten Shape (Agent = `box`).

## Bewusst anders als Fabro

- **Templates:** nur `{{ goal }}`, `{{ inputs.X }}`, `{{ vars.X }}`, kein vollständiges MiniJinja. `goal` ohne Graph-Attribut ist die Aufgabe aus dem Dialog; die Aufgabe steht auch als `inputs.task` bereit.
- **Fidelity:** `full` setzt die pi-Session fort (Thread = `thread_id`, ohne `thread_id` ein gemeinsamer Run-Thread). Alle anderen Stufen starten eine neue Session mit derselben kompakten Präambel (Ziel, Stages, Kontext, letzte Antwort, letzte Command-Ausgabe); `truncate` enthält nur Ziel und Run-ID.
- **Delta im Thread:** wird eine Thread-Session fortgesetzt, bekommt sie einen Block „Neu seit deiner letzten Stage“ mit den Stages dazwischen und der letzten Command-Ausgabe. Sonst wüsste ein Fix-Knoten im Thread nichts von fehlgeschlagenen Checks.
- **Prompt-Knoten** (`tab`) laufen immer in einer eigenen pi-Session mit `--no-tools`, auch mit `thread_id`.
- **Modellwechsel im Thread:** die Session behält das Modell des ersten Knotens im Thread. Ein Knoten mit eigenem Modell braucht deshalb eine eigene Session (kein `thread_id`).
- **Goal-Workflow:** das Completion Audit läuft anders als bei Fabro nicht im Thread von `work`, sondern in einer eigenen Session. Es prüft so unabhängig vom Verlauf und kann ein anderes Modell nutzen; sein Ergebnis erreicht `work` über den Delta-Block.
- **Routing-JSON:** nur aus dem Antworttext (kein `status.json`-Fallback). Bei `output_schema="routing"` gibt es bis zu `output_retries` (Standard 2) Korrekturrunden in derselben Session.
- **Extension-Dialoge:** `select`, `confirm`, `input` und `editor` aus pi-Extensions erscheinen als Frage in der Pending-Spalte.
- **Ignoriert mit Warnung:** `loop_restart`, `selection="random"` (deterministisch).
- **Board-Phase (`phase`, eigene Erweiterung):** Fabro kennt keine Board-Spalten. pi-board leitet sie aus dem Knoten ab: Command-Knoten beginnen die Verify-Phase, danach bleibt die Karte in Verify. Das passt nicht zu Checks *vor* der Umsetzung (Vorprüfungen in `implement-plan`), deshalb legt `phase="plan" | "work" | "verify"` die Phase am Knoten fest. Eine eigene Spalte „Plan“ gibt es bewusst nicht: Planen und Umsetzen verlangen vom Nutzer nichts, die Spalten zeigen, wo er gebraucht wird (Pending, Merge). Die Karte zeigt den laufenden Knoten ohnehin an.
- **Fortsetzen nach einem Neustart:** am unterbrochenen Knoten, der Besuch zählt nicht doppelt. Thread-Sessions werden per `pi --session` wieder geöffnet (Session-Datei steht in `threads` des Run-Zustands); ein Thread, dessen letzte Stage die abgebrochene war, bekommt beim Fortsetzen das Delta seit der Stage davor. Fehlt die Session, gilt wie bei Fabro `summary:high` (bei pi-board dieselbe kompakte Präambel). Der Workflow wird neu geladen.
