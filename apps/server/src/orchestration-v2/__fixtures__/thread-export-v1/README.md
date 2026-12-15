# `s2code-thread-export.v1` fixture

Three synthetic thread exports and an `agent-homes.json`, as S2Code writes them. The session
indexer (`sess`) keeps an identical copy of the data files and reads them in its own tests, so the
two tools agree on the format without either one running the other.

| File                                                 | Thread                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------- |
| `019a0000-0000-7000-8000-000000000001__….jsonl.zst`  | Top-level, settled, two runs, every item kind a reader caps   |
| `thread_delegated-task_command_3Amcp_…__….jsonl.zst` | Settled subagent child with `delegatedFrom`; hashed file name |
| `019a0000-0000-7000-8000-000000000003__….jsonl.zst`  | Unsettled, no worktree, one provider thread for each driver   |

`SHA256SUMS` covers the three exports and `agent-homes.json` (`sha256sum -c SHA256SUMS`).

Everything in the threads is invented, including the one "secret" a redactor is expected to catch.

## Regenerating

The threads are defined in `apps/server/testkit/ThreadExportFixture.ts`. After changing them or the
format, from `apps/server`:

```sh
T3_WRITE_THREAD_EXPORT_FIXTURE=1 vp test run src/orchestration-v2/ThreadExportFixture.test.ts
```

Then copy the data files to the indexer's `tests/fixtures/s2code-export-v1/`. Without the variable
the same test checks that the serializer still produces the committed streams: it compares the
decompressed bytes and `exportRevision`, because compressed bytes can differ between zstd versions.
