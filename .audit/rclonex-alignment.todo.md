# rclonex alignment - poteto feature playbook

Goal: update rclone-extractor from the recent rclonex commits by consuming
rclonex's new extraction result lines and aligning user-facing docs. Skip the
behaviors the app already mirrors (skip-existing, multivolume, RCLONEX_INSTALL_DIR).

## Throughput checkpoint

- Blocking first steps: trace the extraction output path, define the data shape, confirm the baseline suite is green.
- Independent workstreams: functional parser and engine diagnostics versus docs. One owner because the docs describe the same ten-line feature and a handoff costs more than the edit.
- Shared mutable state: one worktree, one writer. No shared files between owners.
- Smallest safe decomposition: one owner for src/rclone.ts, src/engine.ts, tests, README.md, src/views.ts, CHANGELOG.md in worktree `.worktrees/rclonex-alignment` on branch `rclonex-alignment`.

## Playbook steps (verbatim)

1. Trace the affected subsystem.
2. `architect` for the shape.
3. Write the throughput checkpoint as four todo items. A dimension that genuinely does not apply (single file, no fan-out) keeps its item with `n/a: <reason>` rather than being dropped:
   - **Blocking first steps.** Gates run before fan-out.
   - **Independent workstreams.** Disjoint files, services, or layers parallelize. Shared writes serialize.
   - **Shared mutable state.** Default to splitting the target (the **separate-before-serializing-shared-state** principle skill). Serialize only for real invariants.
   - **Smallest safe decomposition.** If one worker is best, name why.
4. Delegate code-writing to a subagent using your configured feature model (default in poteto-mode's Models section) with a specific scope (file paths, named data shape and its organizing structure per **principle-model-the-domain**, a state machine over scattered booleans, a table/registry over branching, a typed model over repeated shape assumptions, chosen before the delegate writes logic, and success criteria). Pick each subagent's reasoning level for the job, per the Subagents section. When the implementation admits multiple valid shapes (error handling, abstraction layer, test structure), delegate via the **arena** skill instead so the runners surface the alternatives and the cross-judge guards the pick. Mandatory: no skip-with-reason escape, and Laziness Protocol does not override it (the gain is review separation, not lines saved). A subagent forbidden to spawn satisfies this by owning the diff directly with the same review separation. No "standing by" reply that waits on a nested agent. **Give every file-writing delegate its own worktree** (spawn it with `isolation: "worktree"`, or hand it an exclusive branch), and do not write files or run a suite in a worktree a delegate still holds. On Claude Code, `isolation: "worktree"` branches from the remote default branch unless the `worktree.baseRef` setting is `"head"`. When the delegate builds on commits the default branch lacks, commit them, create its worktree with `git worktree add <path> -b <delegate-branch> HEAD`, and name that base commit in the brief. Fencing a file in the brief's prose is a lock (**principle-separate-before-serializing-shared-state**). Surgical edits, re-ground against the source for upstream-derived files. Port shared-primitive improvements to all consumers and verify each. Commit liberally.
5. Verify on the matching surface. "Inconclusive" or wrong-surface is not a pass. Flag it.
6. Rebase into small, ordered commits. Stack follow-ups.
   Use the **sequence-verifiable-units** principle skill, building, verifying, and committing each small unit before the next.
7. If the design is contested, `interrogate` before shipping.
8. Run **Opening a PR**.

Code-coupled work (one feature, one migration) goes to a single owner with the checkpoint inline. That owner fans out internally after the blocking phase. Parent-level fan-out is for slices that produce independent artifacts (audits, cross-subsystem investigations, competing experiments). Rewrite the checkpoint at phase boundaries. Spawn a fresh owner rather than chaining interrupts.

## Status

- [x] 1 trace subsystem: done during planning, src/rclone.ts streamTransfer + src/engine.ts extract path
- [x] 2 architect shape: see `Data shape` below
- [x] 3 checkpoint
- [x] 4 delegate implementation: one poteto-agent in exclusive worktree
- [x] 5 verify: 437 pass, 0 fail, 2213 expect() calls, 76 files; typecheck shows only the two pre-existing errors
- [x] 6 ordered commits: c8ff0f5 functional, 53308f4 docs, 75f6ecf comment cleanup; fast-forward merged into main
- [x] 7 interrogate: n/a, design agreed with operator in planning; no contested decision remains
- [x] 8 opening a PR: n/a, operator asked for a local project update, no PR requested

## Review

- no-comments review killed three narration-only comments; all accepted and removed in 75f6ecf. No HOLD or MUST KILL flags.
- main has an unrelated uncommitted AGENTS.md edit from another actor. Left untouched.
- Worktree .worktrees/rclonex-alignment left in place, matching the other existing worktrees.

## Second pass, new rclonex commits

- New rclonex commits since 2448f2376: 10ff8d5ed release bump for v2026.11.29.1-alpha (VERSION and fs/versiontag.go only) and c397e2a2f README rewrite with upstream credits. No rclonex behavior changed, so no code or test change was warranted.
- Ported the two new user-facing facts into README.md and CHANGELOG.md: unsupported spanned or multi-disk ZIPs and multi-part TAR archives, and RCLONE_7ZIP_LIB for manual installs that keep the 7-Zip library elsewhere.
- Verified after the edit: 437 pass, 0 fail, 2213 expect() calls. Commit 976d374 contains only README.md and CHANGELOG.md.
- The operator updated AGENTS.md in a separate session. It is uncommitted in the parent checkout and was left untouched. It says to fetch and rebase onto origin/main before the next push.
- Fetched origin. origin/main is at 90ead3d, a release commit on 2dcd034, and does not contain this local work. No push was requested, so no rebase was done.

## Data shape

```ts
export type ExtractResult =
  | { kind: "extracted"; files: number }
  | { kind: "would-extract"; files: number }
  | { kind: "stopped"; files: number };

// Outcome gains: extractResult?: ExtractResult
```

`parseExtractResultLine(line: string): ExtractResult | null` is a pure parser at
the process-output boundary in src/rclone.ts. `streamTransfer` records the last
match in `Outcome`. It never suppresses or rewrites a raw line. The engine uses
the result for run-level diagnostics only and never gates success on its presence.

## Principles applied

- Foundational Thinking: single typed result shape, one owner for the parser.
- Laziness Protocol: no new module, no new config, no abstraction for one parser.
- Boundary Discipline: parse raw process output once in streamTransfer.
- Type System Discipline: discriminated union instead of a string plus number.
- Test Behavior Not Implementation: assert observable diagnostics and preserved raw lines.
- Prove It Works: run the real suite and read the diff.
- Sequence Work into Verifiable Units: parser and tests first, then docs.
- Technical Writing and Unslop for README, views, CHANGELOG.
