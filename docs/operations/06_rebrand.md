# Sync TeamLead with upstream

Start at the root of a clean fork checkout with dependencies installed (`vp i`).
For the first rename, skip the merge and start at the preview.

## Merge into the renamed fork

```sh
node scripts/rebrand/index.ts install
git fetch upstream
git merge --no-ff --no-commit upstream/main
```

Install from the main checkout. Linked worktrees share local Git config and
`info/attributes`, so they cannot install or uninstall. The driver also runs
during rebase, cherry-pick and stash apply. Its source patterns take precedence
over tracked attributes. To remove it, run `node scripts/rebrand/index.ts uninstall`
in the main checkout. Use a separate clone for upstream contributions.

Keep TeamLead on the checked-out side. The driver normalizes the base and incoming
copy before `git merge-file`. If Node, the script or the transform fails, Git
warns and merges the original files. Expect ordinary conflict markers in text and
unmerged index entries for binary conflicts. Check Node on Git's PATH, run `vp i`
and reinstall if the checkout moved.

If upstream deleted files, run `node scripts/rebrand/index.ts resolve-deletes`
during the merge. Git bypasses drivers for these conflicts. This step stages only
deletions where our version equals the renamed base and the working copy is
unchanged. Resolve the remaining conflicts manually. For a generated English catalog
conflict, use the incoming `en.json` as the input to regeneration. Preserve edits
in the other locales.

Port upstream changes to the root `t3.json` by hand into `teamlead.json`. Keep the local schema reference and leave only `teamlead.json` at the root.

## Preview, apply and verify

New files and one-sided edits can bypass the driver. Repeat the scan after merging.
It includes non-ignored untracked files. Preview lists replacement counts by file.

```sh
node scripts/rebrand/index.ts apply --dry-run
node scripts/rebrand/index.ts apply
for app in web mobile desktop; do (cd "apps/$app" && vp run i18n:generate) || break; done
node scripts/rebrand/index.ts check
vp run i18n:check
git status --short
```

Apply before generating so translations move to the new keys. Keep `generaltranslation`
in scripts at the apps' `gt` version. Check fails on leftover names or stale keys.
It lists SVG text for review without changing artwork or failing on SVGs alone.
Review the [scope rules](../../scripts/rebrand/transform.ts) and the staged and
unstaged diff. Run the changed test files after apply with `vp test run <files>`
in each affected package, then stage the resolved files and finish the merge.

Append paths to limit a scan, for example
`node scripts/rebrand/index.ts reverse --dry-run apps/web/src`. Drop `--dry-run`
to restore upstream spelling for a patch. Include affected locale directories and
regenerate catalogs when reversing translated copy.
