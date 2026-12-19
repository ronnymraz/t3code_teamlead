@AGENTS.md

Only in a read-only TeamLead review of this repository, when asked to run
`vp run check:changed origin/main`, use `node scripts/claude-review-check.ts <full-reviewed-SHA>`
in sandboxed Bash. Allow 10 minutes. The helper runs that exact command in a
temporary copy using the original read-only Git metadata and dependencies
from a worktree at the reviewed commit. It runs no setup script. Report the
command's exit code and list any unfinished checks and why in `checksNotRun`.
If preparation fails, the check did not run.
