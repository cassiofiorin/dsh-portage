# Compatibility

## Declared compatibility

- `engines.dsh`: `>=0.3.0-rc.2`
- `engines.node`: `>=24.0.0`
- Host-only bundle (no `dsh.client`). Registers four tools: `portage_export`,
  `portage_inspect`, `portage_import`, `portage_sync`.
- Dependencies: Node built-ins only (`node:fs`, `node:path`, `node:crypto`,
  `node:zlib`, `node:os`). No runtime npm dependencies; nothing to install.

## Test evidence (2026-12-17)

- **End-to-end sync test — 26/26 assertions passed.** Run with Node against a
  throwaway `DSH_HOME` (never the real home). Coverage:
  - OS-invariant content fingerprint (same logical home → same fingerprint on
    Linux and Windows path styles).
  - Skip-unchanged export (no new archive when the fingerprint is unchanged).
  - Cross-OS import with workspace `cwd` rewrite and **byte-verbatim** session
    event history.
  - Re-attach of imported sessions to the live `workspaceRegistry`.
  - Already-synced skip and own-export guard (a machine never imports its own
    archive).
  - A↔B convergence (two homes reach the same state after mutual sync).
  - Keep-2 rotation + prune of older archives.
  - Corrupt-zip fallback (newest archive unreadable → fall back to the previous).
  - `dryRun` plan + `importedSessions` reporting.
- **Module syntax:** `node --check` passed on `index.js`, `lib/portage.js`,
  `lib/sync.js`, `lib/session-log.js`, `lib/zip.js`.
- **Live registration:** all four tools confirmed present via the runtime
  `Tool.listTools` after installation into the `desktop` profile.
- **Production smoke:** automatic export-on-close produced a valid archive
  (16 sessions, 5 workspaces, 830 attachments) from a real DSH home; the
  deferred startup import correctly skipped the machine's own export.

## Platform coverage

- **Verified on Linux** (Bazzite, x64, Node 24).
- Cross-OS workspace remapping (`J:\…` ↔ `/run/media/…` ↔ macOS paths) is
  exercised in the end-to-end test via simulated Linux↔Windows path styles.
- Physical **Windows / macOS** runtime execution is designed for but not yet
  exercised on those machines; the ZIP format and remapping are OS-agnostic.
