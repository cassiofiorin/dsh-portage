/**
 * Automatic, idempotent cross-machine sync built on the portage primitives.
 *
 * Design goals (see docs/INSTALL.md):
 *  - Export the durable home content on close, into a rotating pair of archives
 *    (current + previous) on a shared drive reachable from every OS.
 *  - Import the newest foreign archive on startup, rewriting session cwd to the
 *    local workspace mapping and attaching sessions through the live
 *    workspaceRegistry service (never a racy direct write to workspace.json).
 *  - Do nothing when nothing changed: an OS-invariant fingerprint plus a
 *    per-machine id make reopen-on-the-same-machine a no-op, and stop a machine
 *    from importing its own export.
 *
 * This module has no DSH dependency; the Cordis context is passed in only where
 * a live service (workspaceRegistry) is needed.
 */
import { randomUUID } from 'node:crypto';
import {
  resolveHome, exportRotating, latestExport, fingerprintHome,
  readState, writeState, importPortage,
} from './portage.js';

/** Stable per-home machine id, persisted in portage-state.json. */
export function ensureMachineId(home = resolveHome()) {
  const state = readState(home);
  if (state.machineId) return state.machineId;
  const machineId = randomUUID();
  writeState(home, { machineId });
  return machineId;
}

/**
 * Export once, skipping when the durable content is unchanged since the last
 * sync AND the newest rotating archive already carries that exact content.
 * @returns {{skipped:boolean, reason?:string, fingerprint?:string, outFile?:string,
 *   sessions?:number, kept?:string[], removed?:string[], warnings?:string[]}}
 */
export function autoExportOnce(opts = {}) {
  const home = opts.home || resolveHome();
  const exportDir = opts.exportDir;
  if (!exportDir) throw new Error('autoExportOnce requires opts.exportDir');
  const workspaces = opts.workspaces || [];
  const machineId = ensureMachineId(home);
  const fp = fingerprintHome(home, workspaces);
  const state = readState(home);
  const latest = latestExport(exportDir);
  if (state.lastSyncedFingerprint === fp.fingerprint && latest && latest.fingerprint === fp.fingerprint) {
    return { skipped: true, reason: 'unchanged', fingerprint: fp.fingerprint, sessions: fp.sessions, attachments: fp.attachments };
  }
  const res = exportRotating({
    home, exportDir, workspaces,
    includeCredentials: opts.includeCredentials,
    includeRewind: opts.includeRewind,
    keep: opts.keep,
    dshVersion: opts.dshVersion,
    machine: machineId,
  });
  writeState(home, {
    lastSyncedFingerprint: res.fingerprint,
    lastExportAt: new Date().toISOString(),
    lastExportFile: res.outFile,
  });
  return { skipped: false, ...res };
}

/**
 * Decide whether the newest archive in importDir should be imported here.
 * Skips when there is no archive, when it was produced by this machine, or when
 * its fingerprint was already synced into this home.
 * @returns {{action:'none', reason:string, fingerprint?:string}|{action:'import', file:string, fingerprint:string, manifest:object}}
 */
export function autoImportPlan(opts = {}) {
  const home = opts.home || resolveHome();
  const importDir = opts.importDir;
  if (!importDir) return { action: 'none', reason: 'no-import-dir' };
  const latest = latestExport(importDir);
  if (!latest) return { action: 'none', reason: 'no-export' };
  const state = readState(home);
  const sourceMachine = latest.manifest && latest.manifest.source && latest.manifest.source.machine;
  if (state.machineId && sourceMachine === state.machineId) {
    return { action: 'none', reason: 'own-export', fingerprint: latest.fingerprint };
  }
  if (state.lastSyncedFingerprint === latest.fingerprint) {
    return { action: 'none', reason: 'already-synced', fingerprint: latest.fingerprint };
  }
  return { action: 'import', file: latest.file, fingerprint: latest.fingerprint, manifest: latest.manifest };
}

/**
 * Attach imported sessions to local workspaces through the live registry.
 * Creates a workspace registration for a mapped directory when absent. Every
 * failure is collected as a warning rather than aborting the whole import.
 */
export async function attachImportedSessions(ctx, importedSessions, warnings = []) {
  const registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined;
  if (!registry) {
    warnings.push('workspaceRegistry unavailable: sessions were written but not attached to workspaces');
    return { created: 0, attached: 0 };
  }
  let created = 0;
  let attached = 0;
  const byPath = new Map();
  for (const s of importedSessions || []) {
    const target = s.toCwd;
    if (!target) continue;
    try {
      let ws = byPath.get(target);
      if (!ws) {
        ws = await registry.resolveByPath(target);
        if (!ws) { ws = await registry.create(target); created++; }
        byPath.set(target, ws);
      }
      await ws.attachSession(s.id);
      attached++;
    } catch (error) {
      warnings.push(`attach session '${s.id}' to '${target}': ${error && error.message ? error.message : error}`);
    }
  }
  return { created, attached };
}

/**
 * Run the startup import when the plan calls for it. Uses the live registry to
 * attach sessions; falls back to the offline workspace.json merge only when no
 * registry service is present.
 */
export async function runAutoImport(ctx, opts = {}) {
  const home = opts.home || resolveHome();
  const plan = autoImportPlan({ home, importDir: opts.importDir });
  if (plan.action !== 'import') {
    return { action: 'none', reason: plan.reason, fingerprint: plan.fingerprint };
  }
  ensureMachineId(home);
  const hasRegistry = !!(ctx && typeof ctx.get === 'function' && ctx.get('workspaceRegistry'));
  const res = importPortage({
    file: plan.file,
    home,
    map: opts.map || [],
    defaultWorkspace: opts.defaultWorkspace || '',
    overwrite: !!opts.overwrite,
    includeCredentials: !!opts.includeCredentials,
    dshVersion: opts.dshVersion,
    mergeWorkspaceFile: !hasRegistry,
  });
  const attach = await attachImportedSessions(ctx, res.importedSessions, res.warnings);
  writeState(home, {
    lastSyncedFingerprint: plan.fingerprint,
    lastImportAt: new Date().toISOString(),
    lastImportFile: plan.file,
  });
  return {
    action: 'imported',
    file: plan.file,
    fingerprint: plan.fingerprint,
    sessions: res.imported.sessions,
    skipped: res.skipped.sessions,
    attached: attach.attached,
    created: attach.created,
    pendingBundles: res.pendingBundles,
    warnings: res.warnings,
  };
}
