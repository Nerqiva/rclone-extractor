# Temp-tree inspection rework

## Playbook steps (Feature)
1. Trace the affected subsystem. done
2. architect for the shape. skip: design already agreed with the operator in plan mode
3. Throughput checkpoint:
   - Blocking first steps: remove pre-extract inspection and its callers before adding the timer.
   - Independent workstreams: n/a - all edits land in one shared engine/UI/docs tree.
   - Shared mutable state: one per-job verdict map owned by runEngine; timer writes a flag, processArchive finalizes.
   - Smallest safe decomposition: one owner, verified in four phases.
4. Delegate code-writing. skip: operator asked for direct implementation; single coherent diff.
5. Verify on the matching surface: `bun test --isolate`.
6. Rebase into small ordered commits. skip: no commit requested.
7. interrogate if contested. skip: choices confirmed by operator.
8. Opening a PR. skip: no PR requested.

## Work
- [x] Phase 1: remove archive-list pre-inspection, grouping, Skip inspection, archive_list_extra_flags
- [x] Phase 2: temp-tree inspection (post-extract all reasons + timed auto-skip) and inspection_delay_minutes setting
- [x] Phase 3: failed-extract byte-size comparison -> awaiting_review vs failed
- [x] Phase 4: tests, README, CHANGELOG, full suite (470 pass, 0 fail; typecheck clean)
