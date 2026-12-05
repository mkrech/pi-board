# Umsetzungsplan schreiben

Ziel: {{ goal }}

## Quelle und Ablage

- **Nennt das Ziel eine Spec** (Datei oder Ordner, z. B. `.scratch/<feature>/spec.md`): Lies sie, in einem Ordner alle Markdown-Dateien, auch Tickets unter `issues/`. Leg den Plan als `plan.md` in den Ordner der Spec, also neben die Datei bzw. in den Ordner selbst.
- **Ist das Ziel eine freie Beschreibung:** Sie ist die einzige Quelle. Leg den Plan als `.scratch/<kurzname>/plan.md` ab, `<kurzname>` in Kleinbuchstaben mit Bindestrichen aus der Beschreibung (z. B. `cli-calculator`). Übernimm die Beschreibung wörtlich als ersten Abschnitt „Aufgabe“ in den Plan; was sie offen lässt, gehört unter „Offene Punkte“.
- Gibt es an dieser Stelle schon eine `plan.md`, überarbeite sie. Leg genau eine `plan.md` an oder ändere genau eine.

Lies außerdem die betroffenen Stellen im Code, `GLOSSARY.md` und ADRs unter `docs/adr/`, falls es sie gibt, und verwende deren Begriffe.

Der Plan muss so konkret sein, dass ein anderer Agent ihn umsetzen kann, **ohne die Spec oder Beschreibung zu kennen**. Er enthält:

1. **Zusammenfassung:** was gebaut wird und warum, in wenigen Sätzen.
2. **Dateien:** welche Dateien neu entstehen oder geändert werden, jeweils mit ihrer Aufgabe.
3. **Schritte:** nummeriert, in sinnvoller Reihenfolge, jeder Schritt klein genug für einen Red/Green-Zyklus. Zu jedem Schritt die Akzeptanzkriterien aus der Spec bzw. Beschreibung.
4. **Tests:** welche Tests neu entstehen oder angepasst werden, und wie man sie ausführt.
5. **Checks:** mit welchen Befehlen Build, Lint und Tests geprüft werden (für `.board/build.sh`, `.board/lint.sh` und `.board/check.sh`), und welche Werkzeuge du dafür auf diesem Rechner gefunden hast.
6. **Offene Punkte:** was die Spec oder Beschreibung offen lässt, und welche Annahme du dafür triffst.

## Checks anlegen

Gegen `.board/check.sh` wird die Umsetzung später geprüft (`implement-plan` hält ohne die Datei sofort an).

- **Gibt es `.board/check.sh`, `.board/build.sh` oder `.board/lint.sh` schon, lass sie unverändert.** Steht im Plan unter „Checks“ etwas anderes, nenne die Abweichung dort.
- **Fehlt `.board/check.sh`, leg sie an**, passend zum Abschnitt „Checks“: ein POSIX-`sh`-Skript mit `set -e`, das im Wurzelverzeichnis des Repos läuft und alle Tests ausführt.
  - **Rot**, wenn ein Test fehlschlägt.
  - **Rot**, wenn keine Tests gefunden werden, **außer** `PI_BOARD_ALLOW_NO_TESTS=1` ist gesetzt. Achte auf das Verhalten des Werkzeugs: `python3 -m unittest` endet ab Python 3.12 ohne Tests mit Exit-Code 5, ältere Versionen mit 0 und „Ran 0 tests“; pytest endet mit 5.
  - Fange die Ausgabe ab, bevor `set -e` greift, sonst kommt die Prüfung auf fehlende Tests nie zum Zug.
- **Fehlt `.board/build.sh`, leg sie an:** die Syntax- bzw. Compile-Prüfung der Sprache, die ohne Zusatzwerkzeug auskommt, z. B. `python3 -m compileall -q .`, `cargo check`, `go build ./...`, `npx tsc --noEmit` oder das Build-Skript des Projekts. Sie muss auch in einem noch leeren Repo grün sein.
- **Fehlt `.board/lint.sh`, leg sie an, wenn ein Linter verfügbar ist.** Werkzeuge zum Entwickeln (Linter, Formatter, Typprüfer) sind keine Laufzeit-Abhängigkeiten; „nur Standardbibliothek“ oder „keine Abhängigkeiten“ in der Spec schließt sie nicht aus.
  - Prüfe selbst, was hier wirklich läuft, nicht nur was im PATH steht: ein Aufruf wie `ruff --version` muss mit Exit 0 enden (pyenv-Shims ohne installierte Version tun das nicht).
  - Reihenfolge der Wahl: was das Repo schon konfiguriert (z. B. `[tool.ruff]`, `.eslintrc`), dann ein installierter Linter, dann einer über einen vorhandenen Starter (`uvx ruff check .`, `npx eslint .`); ein Starter lädt das Werkzeug beim ersten Aufruf aus dem Netz, das ist in Ordnung.
  - Prüfe nur, was ohne große Konfiguration sinnvoll ist (z. B. `ruff check .` mit Standardregeln), und lass `lint.sh` auf dem leeren oder aktuellen Stand grün laufen.
  - Geht nichts davon, lass `lint.sh` weg und begründe das unter „Checks“.
- Probiere jedes angelegte Skript einmal aus (`sh .board/build.sh`, `sh .board/lint.sh`, `PI_BOARD_ALLOW_NO_TESTS=1 sh .board/check.sh`) und nenne das Ergebnis unter „Checks“.
- Schreib die Skripte so, dass ein Mensch sie in einer Minute versteht. Sie werden zusammen mit dem Plan freigegeben.

Regeln:

- **Ändere keinen Code**, auch keine Tests. Erlaubt sind nur `plan.md`, `GLOSSARY.md`, neue ADRs unter `docs/adr/` und die fehlenden Skripte unter `.board/` (siehe oben).
- Erfinde keine Anforderungen. Was du annimmst, steht unter „Offene Punkte“.

Antworte am Ende mit dem Pfad der Plan-Datei, einer Zusammenfassung in zwei, drei Sätzen und einem Satz, welche Skripte unter `.board/` du angelegt hast oder dass die vorhandenen gelten.
