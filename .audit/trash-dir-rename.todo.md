# trash_dir rename + tooltip placement

Goal: move and recolor the three detail tips, rename every trash_subdir trace to trash_dir, accept any rclone remote path, leave no stale code.

- [x] Trace affected subsystem + architect shape (Shape A: parsed TrashDirSpec)
- [x] Baseline: bun test --isolate => 425 pass, 0 fail
- [x] Unit 1: tooltip placement + glyph color, test
- [x] Unit 2: path model (archive/tmpdir/rclone), tests
- [x] Unit 3: wiring (views/actions/engine/logsapi/tmpsweep/db + fixtures), tests
- [x] Unit 4: README + CHANGELOG + stale sweep + full suite (432 pass, 0 fail)
- Throughput checkpoint
  - Blocking first steps: baseline tests and shape decision, done before edits.
  - Independent workstreams: n/a, code-coupled rename spans shared files.
  - Shared mutable state: n/a, one owner writes all files.
  - Smallest safe decomposition: one owner, four sequential verifiable units, every unit touches the same key and schema.
- Skip: none
