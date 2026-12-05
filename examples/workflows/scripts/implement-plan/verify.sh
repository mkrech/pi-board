# verify des Fabro-Ports: wie bei Fabro in einem Schritt Basis übernehmen, dann Build, Lint und Tests.
# Fabro mergt origin/main und lässt Konflikte im Worktree liegen; hier wird der lokale Basis-Branch
# übernommen und bei Konflikten abgebrochen (fixup löst sie), damit kein Konfliktstand committet wird.
set -e
base=$PI_BOARD_BASE_BRANCH
if [ -n "$base" ] && ! git merge-base --is-ancestor "$base" HEAD; then
  if ! git -c user.name=pi-board -c user.email=pi-board@localhost merge --no-edit --no-stat -m 'pi-board: Basis-Branch übernehmen' "$base" 2>&1; then
    echo "Konflikte beim Übernehmen von $base:"
    git diff --name-only --diff-filter=U
    git merge --abort
    echo "FAIL: Konflikte mit $base, siehe Dateien oben"
    exit 1
  fi
fi
if [ -f .board/build.sh ]; then sh .board/build.sh 2>&1; fi
if [ -f .board/lint.sh ]; then sh .board/lint.sh 2>&1; fi
sh .board/check.sh 2>&1
