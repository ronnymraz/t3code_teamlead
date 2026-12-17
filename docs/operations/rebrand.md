# Sync TeamLead with upstream

Use a clean fork checkout with dependencies installed (`vp i`). Run commands at the repository root.
For the initial rename, skip the merge and start at the preview below.

## Merge into the renamed fork

```sh
node scripts/rebrand/index.ts install
git fetch upstream
git merge --no-ff --no-commit upstream/main
```

Install is repeatable. It sets `merge.teamlead-rebrand.driver` in local Git config and appends
source patterns to `info/attributes`. Linked worktrees share both. Install from a lasting checkout
and reinstall if it moves. Use a separate clone for upstream contributions.

Keep TeamLead on the checked-out side. The driver renames the base and incoming copy before
`git merge-file`. Resolve content conflicts normally. If a generated English catalog conflicts,
take the incoming `en.json` for that app as the input to regeneration. Preserve edits in the
other locales.

## Preview, apply and verify

Git can accept new files and one-sided edits without calling a driver. Always repeat the scan
after merging. It includes non-ignored untracked files. Preview lists replacement counts by file.

```sh
node scripts/rebrand/index.ts apply --dry-run
node scripts/rebrand/index.ts apply
for app in web mobile desktop; do (cd "apps/$app" && vp run i18n:generate) || break; done
node scripts/rebrand/index.ts check
vp run i18n:check
git status --short
```

Run apply before GT generation so hand-written translations move to the new English message
keys. Review staged and unstaged changes, stage the resolved files and finish the merge.
Check exits nonzero on leftover names or stale translation keys. The
[scope rules](../../scripts/rebrand/transform.ts) preserve upstream attribution, generated
files, agent instructions and other exclusions. Review new upstream references separately.

Append file or directory paths to limit a scan, for example
`node scripts/rebrand/index.ts reverse --dry-run apps/web/src`. Drop `--dry-run` to restore
upstream spelling for a patch. Include affected locale directories and regenerate catalogs
when reversing translated copy.
