# required-workflow-runs.jq: picks the runs of a workflow that security-verdict.yml
# re-runs after a Security lens pass (DOR-5750, ported from dork-labs/dorkos).
#
# dorkos names its required workflows by workflow id, because an organization
# ruleset there runs its own copy of each under the same name. This repository
# has no such ruleset, so a workflow is named by its file path, which a run
# reports as `path`. The path must be exactly ".github/workflows/<file>"; no
# suffix is folded away, so no other file can be mistaken for it. The name alone
# is not used: any PR can add a workflow with any `name:`.
#
# Load it with `jq -L .github/scripts 'include "required-workflow-runs"; ...'`.

# Of an array of runs (REST workflow_run objects), the runs of .github/workflows/$file.
def runs_of($file):
  map(select((.path // "") == ".github/workflows/" + $file));

# Up to $max finished runs of $file that did not pass, newest first, as run ids.
def unpassed_reruns($file; $max):
  runs_of($file)
  | map(select(.status == "completed"
               and (.conclusion | IN("success", "skipped", "neutral") | not)))
  | sort_by(.created_at) | reverse | .[:$max] | map(.id);
