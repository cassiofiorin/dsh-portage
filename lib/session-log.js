/**
 * Session-log primitives copied from the DSH jsonl persistence backend
 * (dsh-session-persistence-jsonl): project-directory keys, session-segment
 * escaping, and the concatenated-zstd-frame container. The session artifact is
 * a sequence of independent checksummed zstd frames — the first frame holds
 * only the session header line (which carries `cwd`), later frames hold event
 * batches. Rewriting the header frame and keeping every other byte intact
 * preserves the full event history verbatim.
 */
import fs from 'node:fs';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = 4247762216;
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

/** Encode one path segment injectively (verbatim from the backend). */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

/** Readable, lossy project-directory key for a workspace path (verbatim). */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/**
 * End offset of the first complete zstd frame, without decompressing blocks.
 * Throws on structural corruption; returns null when the frame is incomplete.
 */
export function firstFrameEnd(buffer) {
  let offset = 0;
  if (buffer.length - offset < 4) return null;
  if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('invalid zstd frame magic');
  offset += 4;
  if (offset === buffer.length) return null;
  const descriptor = buffer.readUInt8(offset);
  offset += 1;
  if ((descriptor & 24) !== 0) throw new Error('reserved zstd frame-header bit');
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 32) !== 0;
  const checksum = (descriptor & 4) !== 0;
  const dictionaryFlag = descriptor & 3;
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
  if (buffer.length - offset < remainingHeaderBytes) return null;
  offset += remainingHeaderBytes;
  for (;;) {
    if (buffer.length - offset < 3) return null;
    const blockHeader = buffer.readUIntLE(offset, 3);
    offset += 3;
    const lastBlock = (blockHeader & 1) !== 0;
    const blockType = (blockHeader >>> 1) & 3;
    const blockSize = blockHeader >>> 3;
    if (blockType === 3) throw new Error('reserved zstd block type');
    const payloadBytes = blockType === 1 ? 1 : blockSize;
    if (buffer.length - offset < payloadBytes) return null;
    offset += payloadBytes;
    if (lastBlock) break;
  }
  if (checksum) {
    if (buffer.length - offset < 4) return null;
    offset += 4;
  }
  return offset;
}

const ARTIFACT_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

/**
 * Pick the highest canonical generation among artifact file names, preferring
 * the compressed form on a tie (the backend default).
 * @param {string[]} names
 * @returns {string|null}
 */
export function pickArtifact(names) {
  let best = null;
  let bestScore = -1;
  for (const name of names) {
    const m = ARTIFACT_RE.exec(name);
    if (!m) continue;
    const score = (m[1] ? parseInt(m[1], 10) : 0) * 2 + (m[2] ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = name;
    }
  }
  return best;
}

export function isArtifactName(name) {
  return ARTIFACT_RE.test(name);
}

/** Parse the session header (first JSONL line) from artifact bytes. */
export function headerFromBuffer(buf, isZstd) {
  let text;
  if (isZstd) {
    const end = firstFrameEnd(buf);
    if (end === null) throw new Error('session artifact: incomplete header frame');
    text = zstdDecompressSync(buf.subarray(0, end)).toString('utf8');
  } else {
    text = buf.toString('utf8');
  }
  const nl = text.indexOf('\n');
  return JSON.parse(nl === -1 ? text : text.slice(0, nl));
}

/**
 * Rewrite the header's `cwd` in artifact bytes, preserving every event byte.
 * For zstd artifacts only the first frame is recompressed (with checksum);
 * all later frames are copied verbatim.
 */
export function rewriteCwdBuffer(buf, isZstd, newCwd) {
  if (isZstd) {
    const end = firstFrameEnd(buf);
    if (end === null) throw new Error('session artifact: incomplete header frame');
    const text = zstdDecompressSync(buf.subarray(0, end)).toString('utf8');
    const nl = text.indexOf('\n');
    const header = JSON.parse(nl === -1 ? text : text.slice(0, nl));
    header.cwd = newCwd;
    const rest = nl === -1 ? '' : text.slice(nl);
    const frame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n' + rest, 'utf8'), CHECKSUM_OPTIONS);
    return Buffer.concat([frame, buf.subarray(end)]);
  }
  const text = buf.toString('utf8');
  const nl = text.indexOf('\n');
  const header = JSON.parse(nl === -1 ? text : text.slice(0, nl));
  header.cwd = newCwd;
  const rest = nl === -1 ? '' : '\n' + text.slice(nl + 1);
  return Buffer.from(JSON.stringify(header) + rest, 'utf8');
}

/** Read the header of an artifact file on disk. */
export function readHeaderFile(filePath) {
  return headerFromBuffer(fs.readFileSync(filePath), filePath.endsWith('.zstd'));
}
