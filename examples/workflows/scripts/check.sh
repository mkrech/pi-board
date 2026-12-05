# Checks eines Runs (läuft im Worktree). Konvention für .board/check.sh: README, Abschnitt "Checks".
# Ohne .board/check.sh nur npm test bei package.json, sonst rot: kein Run wird grün, ohne dass etwas geprüft wurde.
if [ -f .board/check.sh ]; then
  sh .board/check.sh
  exit $?
fi
if [ -f package.json ]; then
  npm test
  exit $?
fi
echo 'FAIL: Kein Check konfiguriert, .board/check.sh anlegen (Vorlage: pi-board init)'
exit 1
