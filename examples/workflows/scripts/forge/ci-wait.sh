# Waits for the CI of the run branch: GitHub checks of the pull request (gh pr checks --watch)
# or the latest GitLab pipeline of the branch. Green: exit 0. Red: the logs of the failed
# jobs (tail) and a FAIL line, exit 1; the next stage reads them from the context.
# Routing (output_schema="routing"): the last line is routing JSON. Green: outcome succeeded.
# Red CI: preferred_next_label "ci_red", so a workflow can send only real CI failures to a fix
# stage (condition="preferred_label=ci_red"); every other failure (gh/glab missing or logged
# out, API error, timeout of the node) has no label and ends the run with its FAIL line.
# Without CI (no checks or pipeline within about a minute) the step counts as green; a missing or
# logged-out gh/glab and API errors fail with a FAIL line instead. GitLab pipelines that are
# skipped or wait for a manual job count as done.
# Limit the wait with timeout on the node, e.g. timeout="60m". PI_BOARD_CI_POLL: seconds between
# polls (default 15), PI_BOARD_CI_APPEAR: polls of 5 s to wait for CI to show up (default 12).
branch=$PI_BOARD_BRANCH
poll=${PI_BOARD_CI_POLL:-15}
appear=${PI_BOARD_CI_APPEAR:-12}

url=$(git remote get-url origin 2>/dev/null)
forge=${PI_BOARD_FORGE:-}
if [ -z "$forge" ]; then
  case "$url" in
    *github*) forge=github ;;
    *gitlab*) forge=gitlab ;;
  esac
fi

field() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s||"null")}catch{j=null}const x=Array.isArray(j)?j[0]:j;process.stdout.write(x&&x[process.argv[1]]!=null?String(x[process.argv[1]]):"")})' "$1"
}

# routing JSON as the last line of the output (see header)
green() {
  echo '{"outcome":"succeeded"}'
  exit 0
}
red() {
  echo "FAIL: $1"
  echo '{"outcome":"failed","preferred_next_label":"ci_red"}'
  exit 1
}
case "$forge" in
  github) cli=gh ;;
  gitlab) cli=glab ;;
  *)
    echo "FAIL: origin (${url:-none}) is neither GitHub nor GitLab; set PI_BOARD_FORGE=github or gitlab"
    exit 1
    ;;
esac
if ! command -v "$cli" >/dev/null 2>&1; then
  echo "FAIL: $cli is not installed (needed for $forge)"
  exit 1
fi
if ! "$cli" auth status >/dev/null 2>&1; then
  echo "FAIL: $cli is not logged in ($cli auth login)"
  exit 1
fi

if [ "$forge" = github ]; then
  # checks need a moment after the push to show up
  i=0
  while :; do
    out=$(gh pr checks "$branch" --json name 2>&1)
    code=$?
    if [ -n "$(printf '%s' "$out" | field name)" ]; then break; fi
    if [ "$code" -ne 0 ] && ! printf '%s' "$out" | grep -qi 'no checks reported'; then
      echo "$out"
      echo "FAIL: could not read the checks of $branch"
      exit 1
    fi
    i=$((i + 1))
    if [ "$i" -gt "$appear" ]; then
      echo "No CI checks reported for $branch, nothing to wait for"
      green
    fi
    sleep 5
  done
  if gh pr checks "$branch" --watch --interval "$poll" 2>&1; then
    echo "CI green"
    green
  fi
  # --watch also fails on errors of gh itself (login expired, network, API). Only checks in the
  # bucket fail or cancel count as a red CI (canceled as on GitLab); anything else ends the run
  # without the ci_red label, so it does not reach the fix stage.
  checks=$(gh pr checks "$branch" --json name,bucket 2>&1)
  verdict=$(printf '%s' "$checks" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch{j=null}if(!Array.isArray(j)){console.log("error");return}const b=j.map(c=>c&&c.bucket);console.log(b.some(x=>x==="fail"||x==="cancel")?"red":b.some(x=>x==="pending")?"pending":"green")})')
  case "$verdict" in
    green)
      echo "CI green (all checks passed after gh pr checks --watch failed)"
      green
      ;;
    pending)
      echo "FAIL: gh pr checks --watch failed while checks of $branch are still running (see gh output above)"
      exit 1
      ;;
    error)
      echo "$checks"
      echo "FAIL: gh pr checks --watch failed and the checks of $branch could not be read"
      exit 1
      ;;
  esac
  run=$(gh run list --branch "$branch" --status failure --limit 1 --json databaseId 2>/dev/null | field databaseId)
  if [ -n "$run" ]; then
    echo "--- failed jobs of run $run (tail) ---"
    gh run view "$run" --log-failed 2>&1 | tail -n 150
  fi
  red "CI checks of $branch failed"
else
  i=0
  while :; do
    # -f: glab puts the fields into the query and encodes them (the branch contains a slash)
    # --method GET is required: with fields glab defaults to POST, which would start a pipeline
    if ! json=$(glab api "projects/:id/pipelines" --method GET -f ref="$branch" -f per_page=1 2>&1); then
      echo "$json"
      echo "FAIL: could not read the pipelines of $branch"
      exit 1
    fi
    status=$(printf '%s' "$json" | field status)
    case "$status" in
      success | skipped)
        echo "CI done: $status (pipeline $(printf '%s' "$json" | field web_url))"
        green
        ;;
      manual)
        echo "Pipeline waits for a manual job, not waiting for it ($(printf '%s' "$json" | field web_url))"
        green
        ;;
      failed | canceled)
        pipeline=$(printf '%s' "$json" | field id)
        echo "Pipeline $pipeline: $status"
        jobs=$(glab api "projects/:id/pipelines/$pipeline/jobs" --method GET -f "scope[]=failed" 2>/dev/null)
        for job in $(printf '%s' "$jobs" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const j of JSON.parse(s||"[]"))console.log(j.id)})'); do
          echo "--- job $job (tail) ---"
          glab api "projects/:id/jobs/$job/trace" 2>&1 | tail -n 100
        done
        red "CI pipeline of $branch $status"
        ;;
      "")
        i=$((i + 1))
        if [ "$i" -gt "$appear" ]; then
          echo "No pipeline for $branch, nothing to wait for"
          green
        fi
        sleep 5
        ;;
      *)
        echo "Pipeline: $status"
        sleep "$poll"
        ;;
    esac
  done
fi
