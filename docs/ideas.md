# Ideen für spätere Ausbaustufen

Gesammelte Ideen, noch nicht umgesetzt. Reihenfolge ohne Priorität.

Fabro beschreibt sein Modell als *dark software factory*: der Mensch definiert Specs, Gates und Verifikation, die Fabrik übernimmt den Rest. Die folgenden Ausbaustufen – Server, Environments und Sandboxen – sind Schritte dorthin: weg vom lokalen Prozess der TUI, hin zu Runs, die unbeaufsichtigt und isoliert weiterlaufen.

## pi-board als Server

Heute leben die Runs im Prozess der TUI: Beendest du pi-board, enden auch die pi-Prozesse.

### Übergangslösung (ohne Code-Änderung)

pi-board in einem herdr-Pane laufen lassen. Die Pane-Prozesse gehören dem herdr-Server, nicht dem Terminalfenster; Runs laufen also weiter, wenn die herdr-Oberfläche geschlossen wird, und sind beim nächsten `herdr` wieder da.

Einfach: in herdr einen Tab oder Pane öffnen und dort starten:

```bash
node bin/pi-board.ts ~/projects/_work/code/demos/calculator-test
```

Per CLI aus einem herdr-Pane heraus (Pane rechts daneben, Fokus bleibt):

```bash
herdr pane split --current --direction right --cwd "$PWD" --no-focus   # liefert .result.pane.pane_id
herdr pane run <pane-id> "node bin/pi-board.ts ~/projects/_work/code/demos/calculator-test"
```

Vorteile gegenüber tmux:

- pi-board steht neben pi, pier und den anderen Agent-Panes im selben Workspace
- auf einem anderen Rechner über ein gespeichertes SSH-Profil erreichbar (`herdr --machine <profil> …`)
- `herdr pane read <pane-id>` kann den Board-Inhalt auslesen, z. B. für Skripte oder einen Agenten

Die genaue Syntax gegen `herdr --help` bzw. `herdr pane` der installierten Version prüfen.

Grenzen: Das Board ist weiterhin eine einzelne TUI; mehrere unabhängige Clients oder eine Web-Ansicht gibt es erst mit dem Server.

### Idee: herdr als Server, Board vom Client bedienen

Ohne Code-Änderung an pi-board: herdr läuft als Server auf einem Rechner mit Repos, git, pi und Provider-Login; pi-board läuft dort in einem Pane. Vom Laptop verbindet sich ein herdr-Client über ein gespeichertes SSH-Profil.

```
Rechner A (Server)                         Laptop (Client)
┌──────────────────────────────┐   SSH    ┌──────────────────┐
│ herdr-Server                 │ ◄──────► │ herdr-Client     │
│  └ Pane: pi-board            │          │  (SSH-Profil)    │
│      └ pi-Prozesse, Worktrees│          └──────────────────┘
│ Repos, git, pi + Login       │
└──────────────────────────────┘
```

Vorteile:

- sofort nutzbar, keine Programmierung
- Zugang über SSH, keine eigene API mit Token
- Runs laufen weiter, wenn der Laptop zugeklappt wird
- pi, pier und Board im selben Workspace auf A

Grenzen:

- nur Bildschirmzugriff: keine Web-Ansicht, keine Benachrichtigungen bei offenen Gates, kein Board über mehrere Repos
- weiterhin nur ein pi-board pro Repo (mehrere herdr-Clients auf dasselbe Pane sind in Ordnung)
- herdr-Server muss auf A laufen, kompatible herdr-Versionen auf beiden Seiten; Einrichtung laut `herdr machine --help` (noch nicht getestet)
- Rechner A muss für interne Repos freigegeben sein

Damit ist dies der Weg für jetzt; der eigene Daemon unten lohnt sich erst für Web-Ansicht, Benachrichtigungen oder mehrere Repos.

### Idee: pi-board als Agent in herdr anzeigen

Beobachtung: Läuft pi-board in einem herdr-Pane, erscheint es nicht (oder nur flackernd als „pi · idle“) in herdrs Agents-Liste, obwohl Runs arbeiten. Vermutete Ursache: im Pane läuft `node bin/pi-board.ts`, kein von herdr erkannter Agent; die pi-Prozesse der Runs sind Hintergrund-Kindprozesse an Pipes (RPC), ohne eigene Oberfläche, und werden pro Stage geöffnet und geschlossen. Die Erkennung von herdr ist nicht geprüft.

Geprüft (herdr 0.9.5, [Integrations-Doku](https://github.com/herdrdev/herdr/blob/master/docs/versions/0.8.0/website/src/content/docs/integrations.mdx)): herdr unterstützt eigene Agenten ausdrücklich („Integrate your own agent“), ohne dass sie in herdr eingebaut sein müssen. Ein Prozess im Pane erbt `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_BIN_PATH` und `HERDR_SOCKET_PATH` und meldet seinen Zustand selbst:

```bash
"$HERDR_BIN_PATH" pane report-agent "$HERDR_PANE_ID" --source custom:pi-board --agent pi-board \
  --state working|idle|blocked [--message "…"] [--seq N]
"$HERDR_BIN_PATH" pane report-metadata "$HERDR_PANE_ID" --source custom:pi-board --agent pi-board \
  --title "pi-board · calculator-test" --token summary="2 laufend · 1 wartet"
"$HERDR_BIN_PATH" pane release-agent "$HERDR_PANE_ID" --source custom:pi-board --agent pi-board   # beim Beenden
"$HERDR_BIN_PATH" notification show "Gate offen" --body "Plan annehmen?" --sound request
```

Direkt über den Socket geht es auch (`pane.report_agent`, `pane.report_agent_session`, `pane.release_agent`). Damit wird pi-board selbst zur Statusquelle des Panes, wie die Integrationen von OMP, OpenCode oder Kimi.

Umsetzung in pi-board (klein, ein Modul `src/board/herdr.ts`):

- [ ] nur aktiv, wenn `HERDR_ENV=1` und die Variablen gesetzt sind; sonst no-op, Fehler nie fatal
- [ ] Zustand aus allen Runs ableiten: ein Gate oder pi-Dialog offen → `blocked` mit `--message` (Run und Frage); sonst ein Run läuft → `working`; sonst `idle`
- [ ] nur bei Änderung melden, mit steigendem `--seq`
- [ ] `report-metadata`: Titel mit Repo, Token `summary` mit „n laufend · n warten“
- [ ] Benachrichtigung bei neuem offenen Gate und bei fertigem Run (`--sound request` bzw. `done`), abschaltbar
- [ ] beim Beenden `release-agent`
- [ ] Kind-Prozesse (pi, Checks) ohne `HERDR_*`-Variablen starten: Sonst würde eine später installierte herdr-pi-Integration (`herdr integration install pi`) in jedem Run-pi dieselbe Pane als eigenen Agenten melden und pi-boards Status überschreiben
- [ ] Prüfen mit `herdr agent list`, `herdr agent get "$HERDR_PANE_ID"`, `herdr agent explain <pane> --json` (volle Statushoheit zeigt sich dort)

Stand bei dir: `herdr integration status` meldet die pi-Integration als nicht installiert; Claude Code und Copilot sind „outdated“.

Fallback ohne herdr: Fenstertitel per OSC setzen, z. B. `pi-board · 1 laufend · 1 wartet`.

### Idee: Daemon und TUI als Client

| Teil | Aufgabe |
|---|---|
| `pi-board serve` | RunManager, Runner, pi-Prozesse und Zustand. Läuft dauerhaft, pro Repo oder für mehrere Repos |
| lokale API | Unix-Socket oder HTTP auf `127.0.0.1`, Events per SSE oder WebSocket |
| `pi-board` (TUI) | verbindet sich nur noch und zeigt an |

Nutzen:

- Runs überleben das Schließen der TUI
- mehrere Clients gleichzeitig (mehrere Terminals, später eine Web-Oberfläche wie bei Fabro)
- eine Instanz pro Repo, damit zugleich die fehlende Sperre gegen zwei Boards auf demselben Repo
- ein Board über mehrere Repos
- Gates von unterwegs beantworten (über SSH-Tunnel)

Ansatz: Der `RunManager` hat schon `list`, `get`, `createRun`, `answer`, `steer`, `cancel`, `merge`, `discard`, `diff` und `subscribe`. Das entspricht weitgehend den API-Endpunkten. Neu wären die Server-Schicht, ein Client für die TUI und das Streamen der Logs. Geschätzt ein bis zwei Tage.

Sicherheit:

- Die API kann pi starten, Shell-Kommandos aus Workflows ausführen und mergen. Wer sie erreicht, kann Code auf dem Rechner ausführen.
- Nur Unix-Socket oder `127.0.0.1`, Zugriff von außen per SSH-Tunnel
- Bei HTTP zusätzlich ein Token
- Nicht offen ins Netz stellen; bei internen Repos nur auf freigegebenen Rechnern betreiben

## Environments und Sandboxen (nach Fabro-Vorbild)

Heute läuft jeder Run ohne Isolation in einem Worktree auf dem Host (entspricht Fabros `local`). pi und Command-Knoten haben die Rechte des Benutzers.

### Vorbild Fabro

Fabro trennt **Environment** (benannte Konfiguration: Provider, Image, Ressourcen, Netzwerk, Lebensdauer, Umgebungsvariablen) von **Sandbox** (die konkrete Instanz pro Run), siehe [Fabro Environments](https://docs.fabro.sh/execution/environments.md).

| Provider | Isolation | Netzwerk |
|---|---|---|
| `local` | keine, nur für vertrauenswürdige Workflows | nur `allow_all`; Sperren ist ein Fehler |
| `docker` | Container | `allow_all` oder `block` |
| `daytona` | Cloud-Sandbox | zusätzlich `cidr_allow_list` |

Wichtiges Prinzip: Kann ein Provider eine Netzwerkregel nicht durchsetzen, bricht der Run mit Fehler ab, statt ungeschützt zu starten. Secrets werden erst kurz vor dem Start eingesetzt und nicht gespeichert.

### Idee für pi-board

Environment pro Repo oder Workflow, z. B. `.board/environments.toml` oder als Graph-Attribut:

| Environment | Umsetzung | Grenze |
|---|---|---|
| `local` | wie heute | keine |
| `vm` | pi-board und Runs laufen in einer eigenen VM (Lima, Tart, UTM), Zugriff per herdr | VM gegenüber dem Host, Runs untereinander nur per Worktree |
| `box` | eine microVM pro Run; Worktree eingebunden oder geklont; `pi --mode rpc` und Checks per `exec` | eigener Kernel pro Run |

Für `box` braucht pi-board nur einen Wrapper für das pi-Kommando (`--pi`) und einen für Command-Knoten (`runShell`), solange der Wrapper stdin/stdout für RPC durchreicht. git (Commit, Merge, Push) bleibt auf dem Host, also keine SSH-Keys in der Sandbox.

### Bewertete Optionen

| Option | Art | Netzwerkregeln | Mac | Einschätzung |
|---|---|---|---|---|
| Docker | Container, gemeinsamer Kernel | an/aus | über VM | trennt Umgebungen, ist aber keine Sandbox |
| Seatbelt (`sandbox-exec`) | Prozess-Sandbox | an/aus | ja | Schutz vor Unfällen, nicht vor gezielten Angriffen; von Apple als veraltet markiert |
| Lima-VM | VM mit eigenem Kernel | Firewall in der VM | ja (`vz`), Linux (`qemu`/KVM) | einfachste starke Grenze; Standard-Mounts und Port-Weiterleitungen abschalten (`mounts: []`) |
| [BoxLite](https://github.com/boxlite-ai/boxlite) | microVM pro Box, OCI-Images, ohne Daemon | an/aus | ja (Hypervisor.framework) | bester Kandidat für eine Box pro Run; TypeScript-Anbindung und stdio-Durchreichen prüfen |
| Apple `container` | Container in eigener leichter VM | – | ab macOS 26 | Alternative zu BoxLite, ungeprüft |
| [OpenShell](https://build.nvidia.com/playbooks/openshell/overview) (NVIDIA) | gehärteter Container (K3s in Docker) | **pro Ziel und Programm**, LLM-Routing | ja, mit Docker | liefert die fehlenden Netzwerkregeln; Alpha; RPC per stdin/stdout ungeklärt |
| [Sandcastle](https://github.com/mattpocock/sandcastle) | Bibliothek für Seatbelt, bwrap, Docker, Cloud-microVMs | je Anbieter | ja | nutzt `pi -p` statt RPC, d. h. kein Steer und keine Gates; eher für Cloud-Sandboxen |
| Firecracker, Kata, gVisor | microVM bzw. Userspace-Kernel | je nach Aufbau | nur Linux | auf einem Linux-Server die ausgereifteste Variante |

### Was eine Sandbox nicht löst

- Datenabfluss übers Netz (pi braucht das LLM): nur Netzwerkregeln helfen
- Missbrauch der Zugänge in der Sandbox: so wenig wie möglich hineinlegen, kein Push-Recht
- Schaden im erlaubten Rahmen (Tests schwächen, Hintertüren): Review, Checks und Gates vor dem Merge

### Reihenfolge

1. Jetzt: Lima-VM mit herdr (eine Grenze für alle Runs)
2. Danach: BoxLite pro Run in der VM, Handtest mit `pi --mode rpc` und `get_state` über stdin
3. Bei Bedarf an Netzwerkregeln: OpenShell in der VM oder ein Egress-Proxy

## Andere Agenten über ACP (Kiro CLI, OpenCode, …)

Heute ist pi der einzige Agent. Kiro und OpenCode können beide als [ACP](https://agentclientprotocol.com)-Agent laufen (JSON-RPC über stdin/stdout): `kiro-cli acp` ([Kiro-Doku](https://kiro.dev/docs/cli/acp/)), `opencode acp` ([OpenCode-Doku](https://opencode.ai/docs/cli/acp/)). Ein allgemeiner ACP-Ausführer würde beide und weitere ACP-Agenten abdecken (Gemini CLI, Claude Code bzw. Codex über Adapter).

Syntax wie bei Fabro (`backend`, `acp.command`), pro Graph oder Knoten:

```dot
graph [goal="{{ inputs.task }}", backend="acp", acp.command="kiro-cli acp"]
review [prompt="…", backend="acp", acp.command="opencode acp"]
```

Ohne `backend` bleibt pi der Standard. Heute lehnt die Validierung `backend="acp"` ab.

Zu bauen:

| Teil | Aufwand |
|---|---|
| ACP-Client: `initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel` (SDK `@agentclientprotocol/sdk`) | mittel |
| `LlmSession` dafür (Schnittstelle in `src/engine/types.ts` ist schon agentenneutral) | gering |
| Live-Log aus `session/update` (Text, Tool-Aufrufe, Dateiänderungen) | gering |
| `session/request_permission` als Pending-Karte (wie pi-Extension-Dialoge) | gering |
| Validierung, Doku, Tests mit einem Fake-ACP-Agenten | gering |

Geschätzt ein bis zwei Tage.

Unterschiede zu pi:

| Funktion | mit ACP |
|---|---|
| Watch, Abbruch, Gates, Routing-JSON, Threads | wie bei pi |
| Steer mitten in einer Stage | kein ACP-Gegenstück; Nachbau: abbrechen und mit der Nachricht neu anstoßen |
| Follow-up | als nächster Prompt nach Ende der Stage |
| Modell aus dem Stylesheet | nur, wenn der Agent Modellwahl über ACP anbietet, sonst über Argumente in `acp.command` |
| Tokens und Kosten | meist nicht gemeldet („Kosten ?“) |
| Prompt-Knoten ohne Tools (`tab`) | kein allgemeines Gegenstück; wie bei Fabro nur für Agent-Knoten |
| `pi.extensions`, `pi.skills`, `pi.mcp` | entfällt; Agenten haben eigene Mechanismen (z. B. `kiro-cli` mit `--agent`) |

Abgrenzung: Kiro über pi gibt es schon (`pi-provider-kiro`: pi ist der Agent, Kiro liefert das Modell). Mit `kiro-cli acp` liefe Kiros eigener Agent mit seinen Tools, Agent-Profilen und Hooks.

Notlösung ohne ACP: `opencode run "…"` bzw. `kiro-cli chat --no-interactive "…"` als einmaliger Aufruf pro Stage, ohne Live-Stream, Steer und Threads.

Erster Schritt: Handtest, ob die installierten Versionen `acp` anbieten und welche Methoden sie unterstützen (`initialize`, kurzer Prompt über stdin).

## Skill zum Ändern von Workflows

Ein pi-Skill, der Workflow-Graphen sicher ändert oder neu anlegt:

```
/skill:pi-board-workflow Im Feature-Workflow vor dem Plan eine Research-Stage einfügen
```

Ablauf, den der Skill vorgibt:

1. Vorhandene Workflows in `.board/workflows/` lesen (sonst Vorlage aus `examples/workflows/`)
2. Bei Unklarheiten kurz nachfragen (z. B. Gate danach? Ergebnis als Datei?)
3. Geplanten Ablauf als ASCII-Skizze zeigen, erst nach OK schreiben:
   ```
   start → research → plan → [Plan annehmen?] ─A→ implement → checks ⇄ fix → review → exit
                                               └R→ plan
   ```
4. Datei ändern, `pi-board check` ausführen, Fehler beheben bis grün
5. Diff zeigen, Commit nur nach Rückfrage

Wissen im Skill (Verweise auf `README.md` und `docs/decisions.md`):

- unterstützte DOT-Teilmenge, Knotentypen, Attribute, Bedingungen, nicht unterstützte Typen
- Konventionen: genau ein Start und Exit, `thread_id` nur mit `fidelity="full"`, Fix-Schleifen mit `max_node_visits`, Gate-Labels mit Kürzel (`[A]`), Checks über `.board/check.sh`
- Grenzen: laufende Runs behalten ihren Graphen; Dateien, die ein Run im Worktree braucht, müssen committet sein

Ablage im pi-board-Repo, ohne Manifest von pi erkannt:

```
pi-board/skills/pi-board-workflow/SKILL.md
```

Installation dann mit `pi install ./pi-board`.

Erweiterungen:

- **Workflow aus Beschreibung erzeugen:** „Workflow mit Research, zwei Reviews und Gate vor dem Merge“
- **Workflow-Retro:** `.board/runs/<id>.json` auswerten und Änderungen vorschlagen (z. B. „checks brauchte 3 Runden, `max_node_visits` erhöhen?“)

## Weitere Ideen aus den Tests

- **Merge-Konflikte lösen lassen:** bei Konflikt ein Gate „Konflikt lösen?“, dann eine Agent-Stage im Worktree mit `git merge <basis>`, danach Checks und Merge.
- **Runs nach einem Neustart fortsetzen** statt sie als „unterbrochen“ zu markieren (pi-Session wieder aufnehmen).
- **Tickets importieren:** Tickets aus `/skill:to-tickets` als Runs anlegen, Blocker erst nach dem Merge ihrer Abhängigkeiten starten.
- **Parallele Knoten** (`component` / `tripleoctagon`), z. B. mehrere Recherchen oder Reviews gleichzeitig.
- **Research-Workflow** als mitgeliefertes Beispiel (Research-Stage vor dem Plan, Ergebnis in `docs/research.md`).
