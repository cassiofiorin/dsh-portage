/**
 * Cross-machine / cross-OS portability of a DSH home: sessions (the real
 * conversation context), workspace registry, attachments, profile config and
 * small integration state. Everything is packed into a plain ZIP that opens on
 * Windows, Linux and macOS. Session event history is preserved byte-for-byte;
 * only the header `cwd` is rewritten when a workspace path is remapped.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createZip, readZip } from './zip.js';
import {
  projectKey, pickArtifact, isArtifactName, headerFromBuffer, rewriteCwdBuffer, firstFrameEnd,
} from './session-log.js';

const FORMAT = 'dsh-portage';
const FORMAT_VERSION = 1;

export function resolveHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function normPath(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

function isWinPath(p) {
  const n = normPath(p);
  return /^[A-Za-z]:\//.test(n) || n.startsWith('//');
}

/**
 * Remap a workspace path using longest-prefix mappings. Separators are
 * normalized; Windows-style paths compare case-insensitively. Unmatched paths
 * fall back to defaultWorkspace, else keep the original.
 */
export function mapCwd(cwd, mappings, defaultWorkspace) {
  const n = normPath(cwd);
  let best = null;
  for (const m of mappings || []) {
    if (!m || !m.from || !m.to) continue;
    const f = normPath(m.from);
    const ci = isWinPath(m.from) || isWinPath(cwd) || process.platform === 'win32';
    const a = ci ? n.toLowerCase() : n;
    const b = ci ? f.toLowerCase() : f;
    if (a === b || a.startsWith(b + '/')) {
      if (!best || f.length > best.fromLen) best = { to: m.to, fromLen: f.length };
    }
  }
  if (best) {
    const suffix = n.slice(best.fromLen);
    const sep = best.to.includes('\\') ? '\\' : '/';
    const to = best.to.replace(/[\\/]+$/, '');
    return to + suffix.replace(/\//g, sep);
  }
  if (defaultWorkspace) return defaultWorkspace;
  return cwd;
}

/** Recursively list regular files under dir as forward-slash relative paths. */
function walk(dir, rel = '', skip = () => false) {
  const out = [];
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (skip(r, e)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(abs, r, skip));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.isSymbolicLink())
      .map(e => e.name);
  } catch {
    return [];
  }
}

function ensureDirFor(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export function exportPortage(opts = {}) {
  const home = opts.home || resolveHome();
  const profile = opts.profile || process.env.DSH_PROFILE || 'desktop';
  const profileDir = (process.env.DSH_PROFILE_DIR && profile === (process.env.DSH_PROFILE || 'desktop'))
    ? process.env.DSH_PROFILE_DIR
    : path.join(home, 'profiles', profile);
  const warnings = [];
  const entries = [];
  const addFile = (abs, name) => {
    try {
      entries.push({ name, data: fs.readFileSync(abs) });
    } catch (err) {
      warnings.push(`read failed ${abs}: ${err.message}`);
    }
  };

  // Sessions — the core context.
  const sessionsRoot = path.join(home, 'sessions');
  const wanted = (opts.workspaces || []).map(normPath);
  const workspaceCounts = new Map();
  let sessionCount = 0;
  for (const slug of listDirs(sessionsRoot)) {
    for (const id of listDirs(path.join(sessionsRoot, slug))) {
      const sdir = path.join(sessionsRoot, slug, id);
      const names = fs.readdirSync(sdir).filter(n => n !== 'session.lock');
      const artifact = pickArtifact(names);
      if (!artifact) continue;
      let cwd;
      try {
        cwd = headerFromBuffer(fs.readFileSync(path.join(sdir, artifact)), artifact.endsWith('.zstd')).cwd;
      } catch (err) {
        warnings.push(`session ${id}: unreadable header (${err.message}); skipped`);
        continue;
      }
      if (wanted.length && !(cwd && wanted.includes(normPath(cwd)))) continue;
      for (const n of names) {
        if (n.endsWith('-wal') || n.endsWith('-shm')) continue;
        addFile(path.join(sdir, n), `home/sessions/${slug}/${id}/${n}`);
      }
      sessionCount++;
      const key = cwd || '(no workspace)';
      workspaceCounts.set(key, (workspaceCounts.get(key) || 0) + 1);
    }
  }

  // Attachments (content-addressed objects; skip tmp).
  for (const rel of walk(path.join(home, 'attachments', 'v1', 'objects'), '', r => r.startsWith('tmp'))) {
    addFile(path.join(home, 'attachments', 'v1', 'objects', rel), `home/attachments/v1/objects/${rel}`);
  }

  // Storages: workspace registry + JSON state; skip rebuildable sqlite indexes.
  const storageSkip = r => /(^|\/)session_projcache(\/|$)/.test(r)
    || r.endsWith('-wal') || r.endsWith('-shm') || r.endsWith('.sqlite');
  for (const rel of walk(path.join(home, 'storages'), '', storageSkip)) {
    addFile(path.join(home, 'storages', rel), `home/storages/${rel}`);
  }

  // Profile config (never node_modules).
  for (const f of ['cordis.patch.yml', 'cordis.yml', '.npmrc']) {
    const abs = path.join(profileDir, f);
    if (fs.existsSync(abs)) addFile(abs, `home/profiles/${profile}/${f}`);
  }
  const pkgPath = path.join(profileDir, 'package.json');
  const pkg = readJsonSafe(pkgPath);
  const bundles = [];
  if (pkg) {
    addFile(pkgPath, 'reference/profile-package.json');
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    for (const [name, spec] of Object.entries(deps)) {
      bundles.push({ name, spec, internal: /^(link|file):/.test(String(spec)) });
    }
  }
  for (const f of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    const abs = path.join(profileDir, f);
    if (fs.existsSync(abs)) addFile(abs, `reference/${f}`);
  }

  // Small integration / provider state.
  for (const rel of walk(path.join(home, 'integrations'))) {
    addFile(path.join(home, 'integrations', rel), `home/integrations/${rel}`);
  }
  for (const rel of walk(path.join(home, 'llm-deepseek'))) {
    addFile(path.join(home, 'llm-deepseek', rel), `home/llm-deepseek/${rel}`);
  }

  // Opt-in secrets and rewind snapshots.
  if (opts.includeCredentials) {
    const cred = path.join(home, '.credentials.yaml');
    if (fs.existsSync(cred)) addFile(cred, 'home/.credentials.yaml');
    for (const rel of walk(path.join(home, 'plugins'))) {
      addFile(path.join(home, 'plugins', rel), `home/plugins/${rel}`);
    }
  }
  if (opts.includeRewind) {
    for (const rel of walk(path.join(home, 'rewind-snapshots'))) {
      addFile(path.join(home, 'rewind-snapshots', rel), `home/rewind-snapshots/${rel}`);
    }
  }

  const manifest = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    source: {
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      dshVersion: opts.dshVersion || process.env.DSH_VERSION || null,
      profile,
      dshHome: home,
      machine: opts.machine || null,
    },
    workspaces: [...workspaceCounts].map(([cwd, count]) => ({ cwd, sessionCount: count })),
    bundles,
    options: { credentials: !!opts.includeCredentials, rewind: !!opts.includeRewind },
    counts: { sessions: sessionCount, files: entries.length + 1 },
  };
  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });

  const zip = createZip(entries);
  const outFile = opts.outFile || path.join(home, `portage-export-${timestamp()}.zip`);
  ensureDirFor(outFile);
  fs.writeFileSync(outFile, zip);
  return {
    outFile,
    bytes: zip.length,
    sessions: sessionCount,
    files: entries.length,
    workspaces: manifest.workspaces,
    bundles: bundles.filter(b => !b.internal).map(b => b.name),
    fingerprint: fingerprintEntries(entries).fingerprint,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

export function inspectPortage(file) {
  const entries = readZip(fs.readFileSync(file));
  const m = entries.find(e => e.name === 'manifest.json');
  if (!m) throw new Error('not a dsh-portage archive: manifest.json missing');
  const manifest = JSON.parse(m.data.toString('utf8'));
  if (manifest.format !== FORMAT) throw new Error(`unexpected archive format: ${manifest.format}`);
  const areas = {};
  for (const e of entries) {
    const top = e.name.split('/').slice(0, 2).join('/');
    areas[top] = (areas[top] || 0) + 1;
  }
  return { file, manifest, areas, entryCount: entries.length };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function mergeWorkspaces(archived, local, mappings, defaultWorkspace, existingSessionIds) {
  const mapPath = p => mapCwd(p, mappings, defaultWorkspace);
  const filterIds = ids => (ids || []).filter(id => existingSessionIds.has(id));
  if (!local) {
    const out = JSON.parse(JSON.stringify(archived));
    for (const ws of Object.values(out.tables?.workspaces || {})) {
      ws.path = mapPath(ws.path);
      ws.sessionIds = filterIds(ws.sessionIds);
    }
    return out;
  }
  const out = JSON.parse(JSON.stringify(local));
  out.tables = out.tables || {};
  out.tables.workspaces = out.tables.workspaces || {};
  out.global = out.global || {};
  out.global.workspaceIds = out.global.workspaceIds || [];
  const byPath = new Map();
  for (const [id, ws] of Object.entries(out.tables.workspaces)) byPath.set(normPath(ws.path), id);
  const now = new Date().toISOString();
  for (const [aid, aws] of Object.entries(archived.tables?.workspaces || {})) {
    const targetPath = mapPath(aws.path);
    const key = normPath(targetPath);
    const sessionIds = filterIds(aws.sessionIds);
    if (byPath.has(key)) {
      const lws = out.tables.workspaces[byPath.get(key)];
      lws.sessionIds = [...new Set([...(lws.sessionIds || []), ...sessionIds])];
      lws.updatedAt = now;
    } else {
      let nid = aid;
      if (out.tables.workspaces[nid]) nid = randomUUID();
      out.tables.workspaces[nid] = {
        path: targetPath,
        title: aws.title || path.basename(targetPath),
        sessionIds,
        createdAt: aws.createdAt || now,
        updatedAt: now,
      };
      byPath.set(key, nid);
      if (!out.global.workspaceIds.includes(nid)) out.global.workspaceIds.push(nid);
    }
  }
  return out;
}

export function importPortage(opts = {}) {
  if (!opts.file) throw new Error('import requires opts.file');
  const home = opts.home || resolveHome();
  const entries = readZip(fs.readFileSync(opts.file));
  const byName = new Map(entries.map(e => [e.name, e.data]));
  const manifestBuf = byName.get('manifest.json');
  if (!manifestBuf) throw new Error('not a dsh-portage archive: manifest.json missing');
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  if (manifest.format !== FORMAT) throw new Error(`unexpected archive format: ${manifest.format}`);
  if (manifest.formatVersion > FORMAT_VERSION) {
    throw new Error(`archive formatVersion ${manifest.formatVersion} is newer than supported ${FORMAT_VERSION}`);
  }

  const mappings = opts.map || [];
  const warnings = [];
  const ts = timestamp();
  const backupsDir = path.join(home, 'portage-backups', ts);
  const importsDir = path.join(home, 'portage-imports', ts);
  const overwrite = !!opts.overwrite;

  // Group session files.
  const sessions = new Map();
  for (const e of entries) {
    const m = /^home\/sessions\/([^/]+)\/([^/]+)\/(.+)$/.exec(e.name);
    if (!m) continue;
    const key = `${m[1]}/${m[2]}`;
    if (!sessions.has(key)) sessions.set(key, { slug: m[1], id: m[2], files: new Map() });
    sessions.get(key).files.set(m[3], e.data);
  }

  const plans = [];
  const unmapped = new Set();
  for (const { id, files } of sessions.values()) {
    const artifact = pickArtifact([...files.keys()]);
    let fromCwd;
    if (artifact) {
      try {
        fromCwd = headerFromBuffer(files.get(artifact), artifact.endsWith('.zstd')).cwd;
      } catch (err) {
        warnings.push(`session ${id}: unreadable header (${err.message})`);
      }
    }
    const toCwd = fromCwd ? mapCwd(fromCwd, mappings, opts.defaultWorkspace) : undefined;
    if (fromCwd && toCwd === fromCwd && !opts.defaultWorkspace
      && !mappings.some(mm => normPath(mm.from) && (normPath(fromCwd) === normPath(mm.from) || normPath(fromCwd).startsWith(normPath(mm.from) + '/')))) {
      unmapped.add(fromCwd);
    }
    const targetSlug = toCwd ? projectKey(toCwd) : '_no-cwd';
    const targetDir = path.join(home, 'sessions', targetSlug, id);
    const exists = fs.existsSync(targetDir);
    const action = exists ? (overwrite ? 'overwrite' : 'skip') : 'import';
    plans.push({ id, fromCwd: fromCwd || null, toCwd: toCwd || null, targetSlug, targetDir, action, fileCount: files.size, files, artifact });
  }

  // Pending bundles: non-internal archive deps missing from the local profile.
  const localProfile = process.env.DSH_PROFILE || 'desktop';
  const localPkg = readJsonSafe(path.join(home, 'profiles', localProfile, 'package.json')) || {};
  const localDeps = new Set(Object.keys({ ...(localPkg.dependencies || {}), ...(localPkg.devDependencies || {}) }));
  const pendingBundles = (manifest.bundles || [])
    .filter(b => !b.internal && !localDeps.has(b.name))
    .map(b => ({ name: b.name, spec: b.spec }));

  if (manifest.source?.dshVersion && (opts.dshVersion || process.env.DSH_VERSION)
    && manifest.source.dshVersion !== (opts.dshVersion || process.env.DSH_VERSION)) {
    warnings.push(`DSH version differs: archive ${manifest.source.dshVersion}, local ${opts.dshVersion || process.env.DSH_VERSION}`);
  }
  if (unmapped.size) {
    warnings.push(`workspaces kept at original path (no mapping): ${[...unmapped].join(', ')}`);
  }
  if (manifest.options?.credentials && !opts.includeCredentials) {
    warnings.push('archive contains credentials; they were NOT imported (pass includeCredentials:true to import them)');
  }

  const result = {
    file: opts.file,
    dryRun: !!opts.dryRun,
    sessions: plans.map(p => ({ id: p.id, fromCwd: p.fromCwd, toCwd: p.toCwd, action: p.action, files: p.fileCount })),
    pendingBundles,
    warnings,
    imported: { sessions: 0, attachments: 0, storageFiles: 0, otherFiles: 0 },
    skipped: { sessions: 0 },
    importedSessions: [],
    backupsDir: null,
    profileImportDir: null,
  };

  if (opts.dryRun) return result;

  let backedUp = false;
  const backup = (absTarget, rel) => {
    if (!fs.existsSync(absTarget)) return;
    const dest = path.join(backupsDir, rel);
    ensureDirFor(dest);
    fs.copyFileSync(absTarget, dest);
    backedUp = true;
  };
  const writeIfAbsent = (absTarget, data, rel, counter) => {
    const exists = fs.existsSync(absTarget);
    if (exists && !overwrite) return false;
    if (exists) backup(absTarget, rel);
    ensureDirFor(absTarget);
    fs.writeFileSync(absTarget, data);
    result.imported[counter]++;
    return true;
  };

  // Sessions.
  for (const p of plans) {
    if (p.action === 'skip') {
      result.skipped.sessions++;
      continue;
    }
    if (p.action === 'overwrite') {
      for (const rel of walk(p.targetDir)) backup(path.join(p.targetDir, rel), `sessions/${p.targetSlug}/${p.id}/${rel}`);
    }
    for (const [name, data] of p.files) {
      if (name === 'session.lock' || name.endsWith('-wal') || name.endsWith('-shm')) continue;
      let bytes = data;
      if (isArtifactName(name) && p.toCwd && p.fromCwd && p.toCwd !== p.fromCwd) {
        bytes = rewriteCwdBuffer(data, name.endsWith('.zstd'), p.toCwd);
      }
      const abs = path.join(p.targetDir, name);
      ensureDirFor(abs);
      fs.writeFileSync(abs, bytes);
    }
    result.imported.sessions++;
    result.importedSessions.push({ id: p.id, fromCwd: p.fromCwd, toCwd: p.toCwd, targetSlug: p.targetSlug, action: p.action });
  }

  // Attachments (content-addressed; write-if-missing).
  for (const e of entries) {
    const m = /^home\/attachments\/(.+)$/.exec(e.name);
    if (!m) continue;
    writeIfAbsent(path.join(home, 'attachments', m[1]), e.data, `attachments/${m[1]}`, 'attachments');
  }

  // Storages (workspace.json merged separately below).
  for (const e of entries) {
    const m = /^home\/storages\/(.+)$/.exec(e.name);
    if (!m || m[1] === 'workspace.json') continue;
    writeIfAbsent(path.join(home, 'storages', m[1]), e.data, `storages/${m[1]}`, 'storageFiles');
  }

  // Other small state.
  for (const prefix of ['integrations', 'llm-deepseek', 'rewind-snapshots']) {
    for (const e of entries) {
      const m = new RegExp(`^home/${prefix}/(.+)$`).exec(e.name);
      if (!m) continue;
      writeIfAbsent(path.join(home, prefix, m[1]), e.data, `${prefix}/${m[1]}`, 'otherFiles');
    }
  }

  // Credentials only when explicitly requested.
  if (opts.includeCredentials) {
    const cred = byName.get('home/.credentials.yaml');
    if (cred) writeIfAbsent(path.join(home, '.credentials.yaml'), cred, '.credentials.yaml', 'otherFiles');
    for (const e of entries) {
      const m = /^home\/plugins\/(.+)$/.exec(e.name);
      if (!m) continue;
      writeIfAbsent(path.join(home, 'plugins', m[1]), e.data, `plugins/${m[1]}`, 'otherFiles');
    }
  }

  // Workspace registration. The live registry (ctx.workspaceRegistry) owns
  // storages/workspace.json in memory and writes through its domain chain, so a
  // direct file merge is only safe when no registry service is running (offline
  // / CLI import). When the caller has the service it attaches sessions through
  // the API instead (see attachImportedSessions); pass mergeWorkspaceFile:true
  // to force the legacy offline file merge.
  if (opts.mergeWorkspaceFile) {
    const existingSessionIds = new Set();
    for (const slug of listDirs(path.join(home, 'sessions'))) {
      for (const id of listDirs(path.join(home, 'sessions', slug))) existingSessionIds.add(id);
    }
    const archivedWsBuf = byName.get('home/storages/workspace.json');
    if (archivedWsBuf) {
      const archivedWs = JSON.parse(archivedWsBuf.toString('utf8'));
      const localWsPath = path.join(home, 'storages', 'workspace.json');
      const localWs = readJsonSafe(localWsPath);
      const merged = mergeWorkspaces(archivedWs, localWs, mappings, opts.defaultWorkspace, existingSessionIds);
      if (localWs) backup(localWsPath, 'storages/workspace.json');
      ensureDirFor(localWsPath);
      fs.writeFileSync(localWsPath, JSON.stringify(merged, null, 2), 'utf8');
      result.imported.storageFiles++;
    }
  }

  // Profile reference — never overwrite the live profile.
  let wroteProfile = false;
  for (const e of entries) {
    let rel = null;
    if (e.name.startsWith('reference/')) rel = e.name;
    else {
      const m = /^home\/profiles\/[^/]+\/(.+)$/.exec(e.name);
      if (m) rel = `profile/${m[1]}`;
    }
    if (!rel) continue;
    const abs = path.join(importsDir, rel);
    ensureDirFor(abs);
    fs.writeFileSync(abs, e.data);
    wroteProfile = true;
  }
  if (wroteProfile) result.profileImportDir = importsDir;
  if (backedUp) result.backupsDir = backupsDir;

  return result;
}

// ---------------------------------------------------------------------------
// Change detection (OS-invariant fingerprint), rotating exports, sync state
// ---------------------------------------------------------------------------

/** Bytes of a session artifact AFTER the header frame/line (cwd-invariant). */
function eventBytesOf(buf, isZstd) {
  if (isZstd) {
    let end = null;
    try { end = firstFrameEnd(buf); } catch { end = null; }
    return end != null ? buf.subarray(end) : buf;
  }
  const nl = buf.indexOf(0x0a);
  return nl === -1 ? Buffer.alloc(0) : buf.subarray(nl + 1);
}

function hashSessionsAndAttachments(sessionItems, attachmentNames) {
  const s = sessionItems.map(x => `${x.id}\0${x.eventHash}`).sort();
  const a = [...attachmentNames].sort();
  const h = createHash('sha256');
  h.update(`sessions:${s.length}\n`);
  for (const line of s) h.update(line + '\n');
  h.update(`attachments:${a.length}\n`);
  for (const n of a) h.update(n + '\n');
  return h.digest('hex');
}

/**
 * Fingerprint of the durable portable content of a set of ZIP entries: session
 * event history (header/cwd excluded) plus content-addressed attachment names.
 * Volatile caches are never part of it, so the value is stable across machines
 * and across reopens that add no new content.
 */
export function fingerprintEntries(entries) {
  const sessions = new Map();
  const attachments = [];
  for (const e of entries) {
    let m = /^home\/sessions\/([^/]+)\/([^/]+)\/(.+)$/.exec(e.name);
    if (m) {
      const key = `${m[1]}/${m[2]}`;
      if (!sessions.has(key)) sessions.set(key, { id: m[2], files: new Map() });
      sessions.get(key).files.set(m[3], e.data);
      continue;
    }
    m = /^home\/attachments\/v1\/objects\/(.+)$/.exec(e.name);
    if (m && !m[1].startsWith('tmp')) attachments.push(m[1]);
  }
  const items = [];
  for (const { id, files } of sessions.values()) {
    const art = pickArtifact([...files.keys()]);
    if (!art) continue;
    const buf = files.get(art);
    items.push({ id, eventHash: createHash('sha256').update(eventBytesOf(buf, art.endsWith('.zstd'))).digest('hex') });
  }
  return { fingerprint: hashSessionsAndAttachments(items, attachments), sessions: items.length, attachments: attachments.length };
}

/** Same fingerprint as {@link fingerprintEntries}, computed from the live home. */
export function fingerprintHome(home = resolveHome(), workspaces = []) {
  const wanted = (workspaces || []).map(normPath);
  const sessionsRoot = path.join(home, 'sessions');
  const items = [];
  for (const slug of listDirs(sessionsRoot)) {
    for (const id of listDirs(path.join(sessionsRoot, slug))) {
      const sdir = path.join(sessionsRoot, slug, id);
      let names;
      try { names = fs.readdirSync(sdir).filter(n => n !== 'session.lock'); } catch { continue; }
      const art = pickArtifact(names);
      if (!art) continue;
      let buf; let cwd;
      try {
        buf = fs.readFileSync(path.join(sdir, art));
        cwd = headerFromBuffer(buf, art.endsWith('.zstd')).cwd;
      } catch { continue; }
      if (wanted.length && !(cwd && wanted.includes(normPath(cwd)))) continue;
      items.push({ id, eventHash: createHash('sha256').update(eventBytesOf(buf, art.endsWith('.zstd'))).digest('hex') });
    }
  }
  const attachments = walk(path.join(home, 'attachments', 'v1', 'objects'), '', r => r.startsWith('tmp'));
  return { fingerprint: hashSessionsAndAttachments(items, attachments), sessions: items.length, attachments: attachments.length };
}

const EXPORT_RE = /^portage-(\d{17})\.zip$/;

/** Millisecond-precision UTC timestamp that sorts lexicographically. */
function sortableTs() {
  return new Date().toISOString().replace(/\D/g, '').slice(0, 17);
}

/** Rotating export files in dir, newest first (name is a sortable timestamp). */
export function listExportFiles(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isFile() || !EXPORT_RE.test(e.name)) continue;
    const abs = path.join(dir, e.name);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    out.push({ file: abs, name: e.name, mtime: st.mtimeMs });
  }
  out.sort((a, b) => b.name.localeCompare(a.name) || b.mtime - a.mtime);
  return out;
}

/** Newest valid portage export in dir (falls back to the previous one). */
export function latestExport(dir) {
  for (const f of listExportFiles(dir)) {
    try {
      const entries = readZip(fs.readFileSync(f.file));
      const m = entries.find(e => e.name === 'manifest.json');
      if (!m) continue;
      const manifest = JSON.parse(m.data.toString('utf8'));
      if (manifest.format !== FORMAT) continue;
      return { file: f.file, fingerprint: fingerprintEntries(entries).fingerprint, manifest };
    } catch { /* corrupt newest: try the previous generation */ }
  }
  return null;
}

/** Keep only the newest `keep` rotating exports; remove older generations. */
export function pruneExports(dir, keep = 2) {
  const files = listExportFiles(dir);
  const removed = [];
  for (const f of files.slice(Math.max(1, keep))) {
    try { fs.unlinkSync(f.file); removed.push(f.file); } catch { /* best effort */ }
  }
  return removed;
}

/**
 * Export to a rotating pair (current + previous) in exportDir. The new archive
 * is written to a temp file and atomically renamed, then older generations beyond
 * `keep` (default 2) are removed — so a third file never accumulates.
 */
export function exportRotating(opts = {}) {
  const dir = opts.exportDir;
  if (!dir) throw new Error('exportRotating requires opts.exportDir');
  fs.mkdirSync(dir, { recursive: true });
  const finalName = `portage-${sortableTs()}.zip`;
  const finalPath = path.join(dir, finalName);
  const tmpPath = path.join(dir, `.${finalName}.tmp`);
  const res = exportPortage({ ...opts, outFile: tmpPath });
  fs.renameSync(tmpPath, finalPath);
  const removed = pruneExports(dir, opts.keep == null ? 2 : opts.keep);
  return { ...res, outFile: finalPath, kept: listExportFiles(dir).map(f => f.file), removed };
}

const STATE_FILE = 'portage-state.json';

export function readState(home = resolveHome()) {
  const s = readJsonSafe(path.join(home, STATE_FILE));
  return s && typeof s === 'object' ? s : { version: 1 };
}

export function writeState(home = resolveHome(), patch = {}) {
  const next = { ...readState(home), ...patch, version: 1 };
  const file = path.join(home, STATE_FILE);
  ensureDirFor(file);
  const tmp = path.join(home, `.portage-state.${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}
