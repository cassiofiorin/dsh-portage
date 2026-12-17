# Context Portage — details

## What it does

`dsh-portage` moves a DSH home between computers and operating systems so the same project keeps
its conversation context across every test machine (Linux, Windows, macOS). It packs the meaningful
state into a **plain ZIP** that opens in Explorer, Finder and any unzip tool — no platform-specific
archive format, no external dependencies.

## Tools

### `portage_export`
Packs this DSH home into a portable ZIP.

| Argument | Default | Meaning |
| --- | --- | --- |
| `outFile` | `<DSH_HOME>/portage-export-<timestamp>.zip` | Absolute path of the ZIP to create. Point it at a shared drive to move it between machines. |
| `workspaces` | all | Restrict to these workspace directories (matched against each session header `cwd`). |
| `includeCredentials` | `false` | Include API keys / auth tokens (`.credentials.yaml`, plugin auth). Only for trusted destinations. |
| `includeRewind` | `false` | Include rewind snapshots. |

### `portage_inspect`
Reads an archive's manifest without importing: source machine / OS / DSH version, workspaces with
session counts, bundled plugins, and a per-area file count. Use it to plan path mappings.

### `portage_import`
Imports an archive into this DSH home.

| Argument | Default | Meaning |
| --- | --- | --- |
| `file` | — | Absolute path of the portage ZIP (required). |
| `map` | `[]` | `[{from, to}]` workspace path mappings. Longest prefix wins; separators normalized; Windows paths compare case-insensitively. |
| `defaultWorkspace` | — | Target workspace for sessions whose source path matches no mapping. Without it, unmatched sessions keep their original paths. |
| `overwrite` | `false` | Replace existing sessions/files (backed up first). Default keeps local. |
| `includeCredentials` | `false` | Import credentials if present in the archive. |
| `dryRun` | `false` | Report the plan only; write nothing. |

The import result also carries `importedSessions` (`[{id, fromCwd, toCwd, targetSlug, action}]`).
When the live `workspaceRegistry` service is present, imported sessions are attached through it
(`resolveByPath`/`create` + `attachSession`) so they appear immediately in the sidebar; the direct
`storages/workspace.json` merge is only a fallback for when no registry is mounted.

### `portage_sync`
Runs the automatic export+import on demand and reports each side.

| Argument | Default | Meaning |
| --- | --- | --- |
| `direction` | `both` | `both`, `export`, or `import`. |
| `exportDir` | shared folder | Override the export directory for this run. |
| `importDir` | = exportDir | Override the import directory for this run. |

Returns `{ export: {skipped|outFile,…}, import: {action: none|imported, …} }`. `import.action` is
`none` with a `reason` of `no-export`, `own-export`, or `already-synced` when there is nothing to do.

## Automatic sync (v2)

The plugin works on its own once installed — see [INSTALL.md](INSTALL.md) for setup.

- **Export on close**: a Cordis disposer exports the durable home into a rotating pair of archives
  (`portage-<timestamp>.zip`, current + previous) in the shared folder, then prunes any older third
  file. It skips when nothing changed. A graceful close runs the disposer; an abrupt kill does not
  (set `exportIntervalMs` for periodic exports if your runtime rarely closes gracefully).
- **Import on startup**: a deferred timer (`importDelayMs`, default 2 s) imports the newest foreign
  archive, remapping each session `cwd` via the local `map` and attaching through the registry. It
  skips archives this machine produced (`own-export`) and archives already synced (`already-synced`).
- **OS-invariant fingerprint**: sha256 over session event bytes (excluding the header `cwd`) and
  attachment object names. Reopening the same machine with no changes is a no-op; two machines
  converge to the same fingerprint once each has imported the other's sessions.
- **State**: `<DSH_HOME>/portage-state.json` holds `machineId` (a persistent uuid), `lastExport`,
  `lastImport`, and `lastSyncedFingerprint`.
- **Settings**: `<DSH_HOME>/portage-config.json` (per machine) merged over defaults; the `map` is
  the main per-OS value. Defaults: `autoExport/autoImport` true, `keep` 2, `exportDir`
  `<plugin>/portage-exports`, `importDelayMs` 2000, `exportIntervalMs` 0, `autoImportOverwrite` true.

## What is included

- **Sessions** (`home/sessions/…`): the full event history, verbatim. Only the header `cwd` is
  rewritten on import when a workspace is remapped; every event byte is preserved.
- **Workspace registry** (`storages/workspace.json`): merged into the local registry — new workspaces
  are added with remapped paths, existing ones keep their id and gain the imported session ids. When
  the live registry is mounted, sessions are attached through it instead (see `portage_import`).
- **Attachments** (`attachments/v1/objects/…`): content-addressed objects referenced by sessions.
- **Profile config**: `cordis.patch.yml`, `cordis.yml`, `.npmrc`, plus a reference copy of
  `package.json` / `pnpm-lock.yaml` / `pnpm-workspace.yaml`.
- **Small state**: `integrations/`, `llm-deepseek/`, and JSON storage state.
- **Opt-in**: credentials and rewind snapshots.

## What is excluded (and why)

- `node_modules`, platform binaries (`office/`, runtime caches) — rebuilt/reinstalled on the target.
- Rebuildable indexes (`*.sqlite`, `*-wal`, `*-shm`, `session_projcache`) — derived, large, and tied
  to local absolute paths.
- Machine-local identity (`.anonymous-user-id`, pid/token files) — must not leak across machines.
- `link:` / `file:` profile dependencies — these are app-internal plugins recreated by the target app.

## Import safety

- The **live profile is never overwritten**. Its reference config is extracted to
  `<DSH_HOME>/portage-imports/<timestamp>/`, and plugins missing locally are returned as
  `pendingBundles` for you to install with `plugin_manager install_bundle`.
- Existing sessions/files are kept unless `overwrite:true`; replacements are backed up to
  `<DSH_HOME>/portage-backups/<timestamp>/` first.
- `dryRun:true` previews the whole plan (session mappings, pending bundles, warnings) with no writes.

## Limitations

- Requires Node ≥ 24 (zstd) on both machines; the DSH host runtime provides it.
- Session logs are the source of truth; search indexes rebuild on the target after import.
- Credentials are off by default — enable only for trusted destinations.
- Workspace path mappings are manual: the source path is lossy-encoded in the directory slug, so the
  exact `cwd` is read from each session header and remapped via `map` / `defaultWorkspace`.
