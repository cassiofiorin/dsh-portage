/**
 * dsh-portage — carry a DSH home (sessions, workspaces, attachments, profile
 * config) to another computer or operating system through a plain ZIP, and keep
 * two machines in sync automatically.
 *
 * Host-only bundle; registers four tools and no UI:
 *   portage_export / portage_inspect / portage_import  — manual primitives
 *   portage_sync                                       — manual export+import
 *
 * Automatic behaviour (configured per machine in <DSH_HOME>/portage-config.json
 * or through the profile entry config):
 *   - on close: export the durable home into a rotating pair of archives on a
 *     shared drive, skipping when nothing changed;
 *   - on startup (deferred): import the newest foreign archive, rewriting session
 *     cwd to the local workspace map and attaching through workspaceRegistry;
 *   - optional periodic export while running.
 *
 * No external dependency: only node builtins and the bundled ./lib modules, so
 * the plugin runs from a linked checkout on a shared drive on any OS.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportPortage, inspectPortage, importPortage, resolveHome, readState } from './lib/portage.js';
import { autoExportOnce, runAutoImport, autoImportPlan, attachImportedSessions } from './lib/sync.js';

export const inject = ['tools'];

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  autoExport: true,
  autoImport: true,
  // Shared-drive folder reachable from every OS; defaults next to the plugin so
  // a linked checkout on the shared drive syncs both machines with no setup.
  exportDir: path.join(PLUGIN_DIR, 'portage-exports'),
  importDir: '', // empty => same as exportDir
  keep: 2,
  exportIntervalMs: 0, // 0 => export on close only
  importDelayMs: 2000,
  autoImportOverwrite: true,
  workspaces: [],
  map: [],
  defaultWorkspace: '',
  includeCredentials: false,
  includeRewind: false,
};

const jsonOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
};

function runningVersion(ctx) {
  try {
    const v = ctx.runtime?.getVersion?.();
    if (typeof v === 'string') return v;
    if (v && typeof v.version === 'string') return v.version;
  } catch { /* version is informational only */ }
  return null;
}

function readConfigFile(home) {
  try {
    const raw = fs.readFileSync(path.join(home, 'portage-config.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

/** defaults < per-machine config file < profile entry config. */
function resolveSettings(ctx, config = {}) {
  const home = resolveHome();
  const file = readConfigFile(home);
  const s = { ...DEFAULTS, ...file, ...(config && typeof config === 'object' ? config : {}) };
  const resolveDir = (d) => (path.isAbsolute(d) ? d : path.resolve(home, d));
  s.exportDir = resolveDir(s.exportDir || DEFAULTS.exportDir);
  s.importDir = s.importDir ? resolveDir(s.importDir) : s.exportDir;
  s.home = home;
  s.dshVersion = runningVersion(ctx);
  return s;
}

function logger(ctx) {
  const l = ctx.logger || (typeof ctx.get === 'function' ? ctx.get('logger') : undefined);
  return {
    info: (...a) => { try { l?.info?.(...a); } catch { /* best effort */ } },
    warn: (...a) => { try { l?.warn?.(...a); } catch { /* best effort */ } },
  };
}

function syncOpts(s) {
  return {
    home: s.home,
    exportDir: s.exportDir,
    importDir: s.importDir,
    keep: s.keep,
    workspaces: s.workspaces,
    map: s.map,
    defaultWorkspace: s.defaultWorkspace,
    includeCredentials: s.includeCredentials,
    includeRewind: s.includeRewind,
    dshVersion: s.dshVersion,
  };
}

export function apply(ctx, config = {}) {
  const settings = resolveSettings(ctx, config);
  const log = logger(ctx);

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register({
        name: 'portage_export',
        description:
          'Pack this DSH home into a portable ZIP for another computer or OS: session histories (verbatim), '
          + 'workspace registry, attachments, profile config (cordis patches + package reference), and small '
          + 'integration state. Credentials and rewind snapshots are excluded unless explicitly requested. '
          + 'Platform binaries, node_modules and rebuildable caches are never included. '
          + 'After transferring the ZIP, run portage_import on the destination machine.',
        parameters: {
          type: 'object',
          properties: {
            outFile: {
              type: 'string',
              description: 'Absolute path of the .zip to create. Default: <DSH_HOME>/portage-export-<timestamp>.zip. Use a shared drive to move it between machines.',
            },
            workspaces: {
              type: 'array',
              items: { type: 'string' },
              description: 'Restrict the export to these workspace directories (absolute paths, matched against each session header cwd). Default: all workspaces.',
            },
            includeCredentials: {
              type: 'boolean',
              description: 'Include API keys and auth tokens (.credentials.yaml, plugin auth files). Default false. Only enable for trusted destinations.',
            },
            includeRewind: {
              type: 'boolean',
              description: 'Include rewind snapshots. Default false.',
            },
          },
          additionalProperties: false,
        },
        output: jsonOutput,
        timeoutMs: 600000,
        async execute(args) {
          return exportPortage({ ...args, dshVersion: runningVersion(ctx) });
        },
      }),
      ctx.tools.register({
        name: 'portage_inspect',
        description:
          'Read the manifest of a dsh-portage ZIP without importing anything: source machine/OS/DSH version, '
          + 'workspaces with session counts, bundled plugins, and what the archive contains. '
          + 'Use it before portage_import to plan workspace path mappings.',
        parameters: {
          type: 'object',
          properties: {
            file: { type: 'string', description: 'Absolute path of the portage .zip.' },
          },
          required: ['file'],
          additionalProperties: false,
        },
        output: jsonOutput,
        timeoutMs: 120000,
        async execute(args) {
          return inspectPortage(args.file);
        },
      }),
      ctx.tools.register({
        name: 'portage_import',
        description:
          'Import a dsh-portage ZIP into this DSH home. Sessions are re-homed to mapped workspace paths '
          + '(header cwd rewritten, event history preserved byte-for-byte) and attached to local workspaces '
          + 'through the live workspaceRegistry. Existing sessions/files are kept unless overwrite:true '
          + '(backed up first). The live profile is never overwritten: its reference config is extracted to '
          + '<DSH_HOME>/portage-imports/<timestamp>/ and missing plugins are returned as pendingBundles — '
          + 'install those with plugin_manager install_bundle. Use dryRun:true first to preview the plan.',
        parameters: {
          type: 'object',
          properties: {
            file: { type: 'string', description: 'Absolute path of the portage .zip.' },
            map: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  from: { type: 'string', description: 'Source workspace path prefix as recorded on the source machine.' },
                  to: { type: 'string', description: 'Target workspace path prefix on this machine.' },
                },
                required: ['from', 'to'],
                additionalProperties: false,
              },
              description: 'Workspace path mappings source→target, e.g. /run/media/system/Drive/Amplia → J:\\Amplia. Longest prefix wins; separators normalized; Windows paths compare case-insensitively.',
            },
            defaultWorkspace: {
              type: 'string',
              description: 'Target workspace for sessions whose source path matches no mapping. Without it, unmatched sessions keep their original paths.',
            },
            overwrite: {
              type: 'boolean',
              description: 'Replace existing sessions/files (backed up to <DSH_HOME>/portage-backups/<timestamp>/ first). Default false: keep local.',
            },
            includeCredentials: {
              type: 'boolean',
              description: 'Import credentials if the archive contains them. Default false.',
            },
            dryRun: {
              type: 'boolean',
              description: 'Only report the plan (sessions, mappings, pending bundles, warnings); write nothing. Default false.',
            },
          },
          required: ['file'],
          additionalProperties: false,
        },
        output: jsonOutput,
        timeoutMs: 600000,
        async execute(args) {
          const res = importPortage({ ...args, dshVersion: runningVersion(ctx) });
          if (!args.dryRun && res.importedSessions && res.importedSessions.length) {
            const attach = await attachImportedSessions(ctx, res.importedSessions, res.warnings);
            res.attached = attach.attached;
            res.createdWorkspaces = attach.created;
          }
          return res;
        },
      }),
      ctx.tools.register({
        name: 'portage_sync',
        description:
          'Run the automatic cross-machine sync now: export this home into the rotating shared-drive archives '
          + '(skipped when unchanged) and import the newest foreign archive (skipped when already synced or own). '
          + 'Reports the per-machine config, sync state, and what each side did. Use direction to limit to one side.',
        parameters: {
          type: 'object',
          properties: {
            direction: {
              type: 'string',
              enum: ['both', 'export', 'import'],
              description: 'Which side to run. Default both.',
            },
            exportDir: { type: 'string', description: 'Override the rotating export folder for this call.' },
            importDir: { type: 'string', description: 'Override the import folder for this call.' },
          },
          additionalProperties: false,
        },
        output: jsonOutput,
        timeoutMs: 600000,
        async execute(args) {
          const s = { ...settings };
          if (args.exportDir) s.exportDir = path.resolve(s.home, args.exportDir);
          if (args.importDir) s.importDir = path.resolve(s.home, args.importDir);
          const direction = args.direction || 'both';
          const out = { direction, exportDir: s.exportDir, importDir: s.importDir, state: readState(s.home) };
          if (direction === 'both' || direction === 'export') {
            out.export = autoExportOnce(syncOpts(s));
          }
          if (direction === 'both' || direction === 'import') {
            out.importPlan = autoImportPlan({ home: s.home, importDir: s.importDir });
            out.import = await runAutoImport(ctx, { ...syncOpts(s), overwrite: s.autoImportOverwrite });
          }
          out.state = readState(s.home);
          return out;
        },
      }),
    ];

    // Optional periodic export while running (in-process; no child process).
    let interval = null;
    if (settings.autoExport && Number(settings.exportIntervalMs) > 0) {
      interval = setInterval(() => {
        try {
          const r = autoExportOnce(syncOpts(settings));
          if (!r.skipped) log.info(`dsh-portage: periodic export ${r.outFile} (${r.sessions} sessions)`);
        } catch (error) {
          log.warn(`dsh-portage: periodic export failed: ${error?.message || error}`);
        }
      }, Number(settings.exportIntervalMs));
      if (typeof interval.unref === 'function') interval.unref();
    }

    // Deferred startup import: let the registry/persistence services come up first.
    let importTimer = null;
    if (settings.autoImport) {
      importTimer = setTimeout(() => {
        runAutoImport(ctx, { ...syncOpts(settings), overwrite: settings.autoImportOverwrite })
          .then((r) => {
            if (r.action === 'imported') {
              log.info(`dsh-portage: imported ${r.sessions} session(s) from ${r.file} (attached ${r.attached}, created ${r.created} workspace(s))`);
              if (r.warnings?.length) log.warn(`dsh-portage: import warnings: ${r.warnings.join('; ')}`);
            }
          })
          .catch((error) => log.warn(`dsh-portage: startup import failed: ${error?.message || error}`));
      }, Number(settings.importDelayMs) || 0);
      if (typeof importTimer.unref === 'function') importTimer.unref();
    }

    return () => {
      if (interval) clearInterval(interval);
      if (importTimer) clearTimeout(importTimer);
      for (const d of disposers) d();
      // Export on close: synchronous so it completes inside the awaited dispose.
      if (settings.autoExport) {
        try {
          const r = autoExportOnce(syncOpts(settings));
          if (!r.skipped) log.info(`dsh-portage: close export ${r.outFile} (${r.sessions} sessions)`);
        } catch (error) {
          log.warn(`dsh-portage: close export failed: ${error?.message || error}`);
        }
      }
    };
  });
}
