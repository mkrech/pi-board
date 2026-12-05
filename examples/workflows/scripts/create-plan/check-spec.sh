# Stops immediately if the spec does not exist, instead of letting the agent search.
# Names committed files with the same name as a suggestion.
spec={{ inputs.spec }}
if [ -e "$spec" ]; then
  echo "OK: spec $spec"
  exit 0
fi
echo "FAIL: spec not found: $spec (path relative to the repo, committed?)"
hits=$(git ls-files | grep -F "$(basename "$spec")" | head -5)
if [ -n "$hits" ]; then
  echo 'Did you mean:'
  printf '%s\n' "$hits"
fi
exit 1
