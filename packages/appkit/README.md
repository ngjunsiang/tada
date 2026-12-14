# @memogarden/appkit

MemoGarden platform SDK (`client_platform_specification_v0_1.md` §5): the
store, drain, enrollment, credential, connection, and discovery adapters a
client app MUST use for everything in this surface. One app, one SDK
instance; the SDK spawns no daemons, background processes, or listeners
beyond the app's own process tree (§5.1 service minimalism).

**Zero external runtime npm dependencies.** Node 22+ built-ins only
(`node:fs/promises`, `node:crypto`, `node:path`, `node:os`,
`node:child_process`, native `fetch`). Zero `@tada/*` imports — enforced by
`test/isolation.test.ts` so this package can be extracted unchanged into its
durable home (proposed sibling repo `memogarden-appkit`, before Slice 5.2;
see `notes/tada-electron-slice-plan.md` §2).

## Modules

| Module | Spec | What it gives the app |
|---|---|---|
| `store.ts` | §6, §7.2 | Local JSON store: §6.1 layout, atomic writes, crash-recovery journal, migrations, `remap.json`, `drain_log.ndjson`, `blobs/`, `tmp/`, `app_local/`, read-only-after-drain guard |
| `drain.ts` | §7.2–§7.5 | `DrainClient`: launch/periodic/manual triggers, topological ordering, chunking ≤1000, write-before-POST `drain_log`, crash-resume replay, remap-loss fail-closed |
| `connection.ts` | §8.1 | Shared `instances.json` registry, override > default resolution, lockfile-guarded writes, `instance_id` pinning with fail-closed mismatch |
| `credential.ts` | §2.2, §5.2 | OS-keyring credential adapters — the only path by which key material reaches disk |
| `auth.ts` | §10.3 | RFC-018 native enrollment (`/auth/enrollments`) + `identity_mode` discovery |
| `core.ts` | RFC-005 | `POST /mg` `get`/`query`/`edit` over `X-API-Key` (the live-read and drained-edit lane) |
| `discovery.ts` | §9.2 | Typed URL/IP entry + optional mDNS browse hook (degrades cleanly; zero background daemons) |
| `electron-major.ts` | §4.1 | `electron_major` range validation against the running Electron major |
| `canonical-json.ts` | §6.1 | Deterministic canonical JSON + SHA-256 (journal hashes; reusable by migration verifiers) |

## Contract highlights

- **Fail closed** on corrupt store, unknown future `schema_version`, lost
  `remap.json` with prior acked drains, pinned `instance_id` mismatch, and
  keyring degradation to `basic_text`. The SDK never guesses or resets.
- **`kill -9` safety (§7.5)**: `drain_log.ndjson` is appended (`sent`,
  fsync'd) before every POST; the ack path persists `remap.json` FIRST, then
  the `acked` entry. Unacked batches replay with their original `batch_id`
  and records — `POST /mg/drain` is idempotent on internal uuids
  (`duplicate` is success), so recovery loses nothing and mints nothing
  twice.
- **Read-only after drain (§7.2)**: local mutation of a drained record
  throws `DrainedRecordReadOnlyError`. The only write lane is
  `refreshDrainedCache` after a live Core `op: "edit"` returns 200 OK.
- **`app_local`** is the single app-local payload namespace (§6.2): stripped
  at the drain wire, never sent to Core. `app_local/` files live inside the
  store root and can never escape it.
- **Remap-loss reconciliation (§7.4)**: if `remap.json` is lost while
  `drain_log.ndjson` has acked batches, the client re-derives mappings from
  the ack log and (when a `CoreClient` is wired) a Core-side query. If
  nothing verifiable can be derived, it refuses to drain
  (`RemapReconciliationError`) rather than risk double-minting.
- **Credentials** (`credential.ts`) never write plaintext keys to config
  files; Electron `safeStorage` backends degrading to `basic_text` fail
  closed (`CredentialBackendError`) unless explicitly allowed for tests.

## Repo-home extraction note

This package is the pilot home of the SDK inside the tada Electron
worktree. It is written to move: no `@tada/*` imports, no workspace-relative
imports outside `packages/appkit`, no root-config coupling. Extraction =
`git mv` the directory into the new sibling repo, keep `package.json` (drop
`private`), re-point consumers. The canonical-json module (`canonical-json.ts`)
is deliberately dependency-free so Slice C's migration verifier can import
it verbatim.
