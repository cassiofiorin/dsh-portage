# dsh-portage

Carry a DeepSeek Harness (DSH) home to another computer or operating system — and keep two
machines in sync **automatically**.

## Why "portage"?

*To portage* (an English verb, also a French word) means to carry a boat or
canoe and its cargo overland from one body of water to another: when the river
ends or a waterfall blocks the way, you lift the canoe out, carry it along a
trail, and set it back down in another river to continue the journey.

That is exactly what this plugin does. The **canoe** is your DSH home (sessions,
context, attachments, profile config); the **two rivers** are two machines or
operating systems; the **portage** is carrying your context overland — the ZIP —
from one machine and setting it back down in the other, so the conversation
continues where it left off. Hence the opening line: "**Carry** a DeepSeek Harness
home to another computer…". The name also echoes the Latin root *port-* ("to
carry"), as in *portable* and *transport*.

> Not related to Gentoo's Portage package manager — the sense here is "carrying
> the canoe between rivers", not package management.

This host-only bundle registers four tools:

- `portage_export` — pack sessions, workspaces, attachments and profile config into a plain ZIP.
- `portage_inspect` — read an archive's manifest before importing.
- `portage_import` — re-home sessions to mapped workspace paths and attach them to local workspaces.
- `portage_sync` — run the automatic export+import now and report what each side did.

Session event history is preserved byte-for-byte; only the header `cwd` is rewritten when a
workspace path is remapped.

## Automatic sync (v2)

Once installed, the plugin works on its own — no command needed:

- **On close** it exports the durable home into a **rotating pair** of archives
  (`portage-<timestamp>.zip`, current + previous) in a shared-drive folder, **skipping when
  nothing changed**. A third file never accumulates: the oldest is pruned.
- **On startup** (deferred a couple of seconds) it imports the **newest foreign archive**,
  rewriting each session's `cwd` to your local workspace map and attaching sessions through the
  live `workspaceRegistry`. It skips archives it already synced and archives it produced itself.
- An **OS-invariant fingerprint** (session event bytes + attachment names, excluding `cwd` and
  volatile caches) makes reopening on the same machine a no-op, and lets two machines converge.

The shared folder defaults to `portage-exports/` next to the plugin, so a checkout linked from a
shared drive syncs both Linux and Windows with no extra setup. Per-machine settings (the workspace
path map above all) live in `<DSH_HOME>/portage-config.json`.

See [docs/INSTALL.md](docs/INSTALL.md) for installation and the per-machine config, and
[docs/DETAIL.md](docs/DETAIL.md) for the full workflow, what is included/excluded, and limitations.

## Manual quick start

1. On the source machine: `portage_export` (optionally `outFile` on a shared drive).
2. Move the ZIP to the destination machine.
3. On the destination: `portage_inspect`, then `portage_import` with `map` entries that translate
   source workspace paths to local ones (e.g. `/run/media/system/Drive/Amplia` → `J:\Amplia`).
4. Install any `pendingBundles` the import reports, via `plugin_manager install_bundle`.

No external dependencies; the ZIP is written/read in pure JS and opens on Windows, Linux and macOS.
