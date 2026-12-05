# pi-board – Todo

Geplante Arbeiten, ungefähr in Reihenfolge. Ideen ohne Reihenfolge stehen in [ideas.md](ideas.md).

## 1. Checks nicht vom Agenten selbst anlegen lassen

In `quick`, `feature` und `bugfix` legt `fix` eine fehlende `.board/check.sh` selbst an (beobachtet in Run `c395e2`). Damit schreibt sich der Agent den Maßstab, ohne dass ihn jemand sieht.

- [ ] `fix`/`repair`/`again`: `.board/check.sh` weder anlegen noch ändern; ohne Check bleibt der Run rot mit Hinweis auf `pi-board init` oder `create-plan`
- [ ] Prüfen, ob ein Check im Diff geändert wurde, und das auf der Karte bzw. beim Merge anzeigen

## 2. Issues umsetzen (GitLab, GitHub und lokale Tickets)

Für GitLab liest das jetzige `glab`-Token (`glab issue list`/`view` getestet); Schreiben (Kommentar, Label, MR) braucht `api`-Scope (fehlte beim ersten Setup). GitLab führt Issues als Work Items vom Typ Issue; untergeordnete Tasks gibt es nur über `glab work-items list` (experimentell) oder `glab api graphql`. Bei GitHub sind `gh issue list`/`view`, `gh api` und Pull Requests die Entsprechung.

**A) Ein Run pro Issue**

- [ ] `create-plan-from-issue`: Feld `issue` (iid/Nummer oder URL), Titel, Beschreibung, Kommentare und Tasks mit `glab` bzw. `gh` lesen, Plan nach `.scratch/issue-<iid>/plan.md`, fehlende Checks anlegen; Prompt und Prüfskript von `create-plan` übernehmen
- [ ] danach `implement-plan` wie bisher; Reihenfolge und Abhängigkeiten über die Merge-Reihenfolge
- [ ] optional: nach dem Merge MR bzw. Pull Request anlegen bzw. Issue kommentieren und verlinken (GitLab braucht dafür `api`-Scope)

**B) Ein Run arbeitet die Issues der Reihe nach ab** (nach dem Muster von `versions`)

- [ ] `implement-backlog`: pick (nächstes bereites, nicht blockiertes Issue) → plan → implement → verify ⇄ fixup → done → pick, bis keins mehr offen ist
- [ ] je Issue eine Version (`version=true`, Tag `run/<id>/v<n>`), Zeitbudget und weicher Stopp (`f`) nach dem laufenden Issue; `m` übernimmt die letzte fertige Version
- [ ] zuerst mit Matts lokalen Tickets (`.scratch/<feature>/issues/NN-*.md`, `Status:` und `Blocked by:` in der Datei, ohne GitLab-/GitHub-Rechte)
- [ ] danach GitLab bzw. GitHub als Quelle (`glab issue list --label ready-for-agent` bzw. `gh issue list --label ready-for-agent`, Status per Label/Kommentar; Blocker über verlinkte Work Items/Tasks, bei GitLab nur per GraphQL), braucht ggf. `api`-Scope
- [ ] Verhalten, wenn ein Issue in der Fix-Schleife hängen bleibt: überspringen und markieren statt die Schleife zu stoppen

## 3. Weitere Fabro-Workflows für GitLab/GitHub

- [ ] `pr-simplify` für Merge Requests bzw. Pull Requests: Simplify-Durchgang auf einem bestehenden MR/PR (`inputs.mr`), Fixes in den MR-/PR-Branch
- [ ] `gh-triage` als `gh`-/`glab`-Variante: offene Pull Requests/MRs und Issues zusammenfassen
- [ ] `patch-cves`: Abhängigkeiten mit bekannten CVEs patchen (`pip-audit`, `npm audit` oder GitLab Dependency Scanning bzw. Dependabot)

## 4. Modelle sichtbar machen

- [ ] Tatsächlich genutztes Modell und Thinking-Stufe pro Stage aus der pi-Session in den Run-Zustand schreiben (heute leer)
- [ ] Anzeige in Detailansicht und auf der Karte (`state.model`)
- [ ] Prüfen, ob pi die Stufe auf das Mögliche des Modells begrenzt (DeepSeek meldete `high` statt `xhigh`/`max`)

## 5. Eingaben und Dialog

- [ ] Optionale Eingabefelder (z. B. `optional_inputs="spec"`), damit ein Workflow mit und ohne Datei laufen kann
- [ ] Mehrzeilige Antworten am Gate (heute eine Zeile)

## 6. Kleine Sprachlücken zu Fabro

- [ ] Wait-Knoten (`shape=insulator`, `duration`)
- [ ] `selection="random"` (gewichtete Zufallswahl)
- [ ] `output_schema="@schema.json"` bzw. inline: JSON-Schema prüfen, Ergebnis in `output.<knoten>`
- [ ] Routing-Rückfall über `status.json` im Worktree (nötig für Fabros `card-game` und `solitaire`)
- [ ] `question_type` am Human-Gate gegen Fabros `interview` prüfen (`multi_select`, `confirmation`)
- [ ] Tests, Doku, `decisions.md` anpassen

## 7. Parallele Knoten, Stufe 1 (nur lesend)

- [ ] Fan-out `shape=component` mit `max_parallel`
- [ ] Fan-in `shape=tripleoctagon`: Ergebnisse der Zweige im Kontext
- [ ] Zweige in eigenen pi-Sessions, gemeinsamer Worktree, nur lesend (Schreiben erkennen und als Fehler melden)
- [ ] Board und Detailansicht für parallele Stages
- [ ] Später Stufe 2: schreibende Zweige mit eigenem Worktree und Merge; `for_each`

## 8. Sub-Workflows

- [ ] `shape=house` mit `stack.child_workflow` (Kind-Run im selben Worktree)
- [ ] Ergebnis und Status des Kinds als Outcome des Knotens
- [ ] Anzeige als verschachtelter Pfad in der Detailansicht
- [ ] Fabros `implement-issue` mit diesem Aufbau lauffähig (Plan → `implement-plan` als Kind); im Plan-Knoten je nach Hoster `glab issue view` (GitLab) bzw. `gh issue view` (GitHub), `create-plan-from-issue` und `implement-plan` werden dann zu einem Run

## 9. Manuell im Board testen

- [ ] Versionen mit Zeitbudget (`versions`): `v1 · ⏱…m` auf der Karte, Tag `run/<id>/v1`, `b +10m`, `f` als weicher Stopp, Merge der letzten Version
- [ ] `feature` mit Review `Changes`: zweiter implement-Durchgang bekommt `review_notes`
- [ ] Zwei Runs parallel im selben Repo, danach nacheinander mergen
- [ ] `implement-plan` mit Konflikt im Basis-Branch: `verify` bricht ab, `fixup` löst
- [ ] Fehlerfälle: Tippfehler in Kante, anderer Branch im Haupt-Checkout beim Merge, leere Aufgabe

## Später

- [ ] `D` für den Diff einer einzelnen Version (heute: ganzer Run gegen die Basis)
- [ ] Fehlerklassen und Backoff wie bei Fabro
- [ ] `loop_restart`
- [ ] Environments und Sandboxen (zuerst Lima-VM mit herdr, siehe ideas.md)
- [ ] Mehrere Repos auf einem Board (zusammen mit dem Server)
- [ ] Retros und Insights
- [ ] Webzugriff der Agenten (pi-seitig: MCP oder Extension)
