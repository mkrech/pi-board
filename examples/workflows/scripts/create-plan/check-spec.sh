# Bricht sofort ab, wenn es die Spec nicht gibt, statt den Agenten suchen zu lassen.
# Nennt committete Dateien mit gleichem Namen als Vorschlag.
spec={{ inputs.spec }}
if [ -e "$spec" ]; then
  echo "OK: Spec $spec"
  exit 0
fi
echo "FAIL: Spec nicht gefunden: $spec (Pfad relativ zum Repo, committet?)"
hits=$(git ls-files | grep -F "$(basename "$spec")" | head -5)
if [ -n "$hits" ]; then
  echo 'Meintest du:'
  printf '%s\n' "$hits"
fi
exit 1
