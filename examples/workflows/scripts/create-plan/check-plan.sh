# Prüft das Ergebnis von write_plan (create-plan und create-plan-from-task):
# - genau eine plan.md wurde angelegt oder geändert und ist nicht leer
# - .board/build.sh und .board/check.sh sind da; Check-Skripte, die es schon gab, sind unverändert
# - build.sh und lint.sh laufen auf dem jetzigen Stand grün, check.sh mit PI_BOARD_ALLOW_NO_TESTS=1
#   (sonst scheitern die Vorprüfungen von implement-plan sofort)
# - sonst wurden nur GLOSSARY.md, ADRs unter docs/adr/ und neue Check-Skripte geändert
base=$PI_BOARD_BASE_BRANCH
changed=$(git diff --name-only "$base"...HEAD)
fail=0

plans=$(printf '%s\n' "$changed" | grep -E '(^|/)plan[.]md$' || true)
count=$(printf '%s\n' "$plans" | grep -c . || true)
plan=$plans
if [ "$count" -eq 0 ]; then
  echo 'FAIL: keine plan.md angelegt oder geändert'
  fail=1
elif [ "$count" -gt 1 ]; then
  echo 'FAIL: mehrere plan.md geändert, erwartet genau eine:'
  echo "$plans"
  fail=1
elif [ ! -s "$plan" ]; then
  echo "FAIL: $plan ist leer"
  fail=1
fi

for f in check build; do
  if [ ! -f ".board/$f.sh" ]; then echo "FAIL: .board/$f.sh fehlt (anlegen, siehe Abschnitt Checks anlegen)"; fail=1; fi
done
for f in .board/check.sh .board/build.sh .board/lint.sh; do
  if git cat-file -e "$base:$f" 2>/dev/null && printf '%s\n' "$changed" | grep -q -x -F "$f"; then
    echo "FAIL: $f gab es schon, sie darf nicht geändert werden"
    fail=1
  fi
done

other=$(printf '%s\n' "$changed" | grep -v -E '(^|/)plan[.]md$' | grep -v -E '^(GLOSSARY[.]md|docs/adr/|[.]board/(check|build|lint)[.]sh$)' || true)
if [ -n "$other" ]; then
  echo 'FAIL: der Plan-Run darf nur plan.md, GLOSSARY.md, docs/adr/ und fehlende .board/check.sh, build.sh, lint.sh anlegen; geändert wurden auch:'
  echo "$other"
  fail=1
fi

for f in build lint; do
  if [ -f ".board/$f.sh" ] && ! sh ".board/$f.sh" >/dev/null 2>&1; then
    echo "FAIL: .board/$f.sh ist auf dem aktuellen Stand rot (die Vorprüfung von implement-plan würde sofort scheitern)"
    fail=1
  fi
done
if [ -f .board/check.sh ] && ! PI_BOARD_ALLOW_NO_TESTS=1 sh .board/check.sh >/dev/null 2>&1; then
  echo 'FAIL: .board/check.sh ist mit PI_BOARD_ALLOW_NO_TESTS=1 rot'
  fail=1
fi

if [ $fail = 1 ]; then exit 1; fi
echo "OK: $plan"
wc -l "$plan"
ls .board/*.sh
