import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

const SQLITE_SIDECARS = Object.freeze(['-wal', '-shm']);

export class PrivateDatabasePathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrivateDatabasePathError';
    this.code = 'unsafe_private_database_path';
  }
}

// Closing ANY descriptor for a file cancels this process's POSIX locks on
// it, including SQLite's in worker threads. Even preparation can be live:
// Voice opens frame.db after the ledger. Only startup preflight, before the
// first SQLite reader, may do the extra O_NOFOLLOW/fstat proof.
export function assertDatabasePathForStartupPreflight(dbPath) {
  inspectDatabase(resolve(String(dbPath)), { preflight: true });
}

export function assertPrivateDatabasePath(dbPath, { allowMissing = false, readOnly = true } = {}) {
  const path = resolve(String(dbPath));
  const entries = inspectDatabase(path, { allowMissing, readOnly });
  return { exists: entries.length > 0, path };
}

function inspectDatabase(filePath, { allowMissing = false, readOnly = true, preflight = false } = {}) {
  const parent = directoryBoundary(dirname(filePath));
  const entries = [];
  for (const suffix of ['', ...SQLITE_SIDECARS]) {
    const path = filePath + suffix;
    const identity = inspectEntry(path, {
      allowMissing: allowMissing || suffix !== '',
      readOnly,
      parent,
      preflight,
    });
    if (identity) entries.push({ path, identity });
    else if (!suffix) return [];
  }
  assertSameDirectory(parent, directoryBoundary(parent.path));
  return entries;
}

// SQLite does not expose a creation-mode or no-follow option. Create the main
// file ourselves with private permissions and exclusive/no-follow flags, then
// validate all restored entries before SQLite opens anything for migration.
export function preparePrivateDatabasePath(dbPath, logger = console) {
  const filePath = resolve(String(dbPath));
  const parentPath = dirname(filePath);
  mkdirSync(parentPath, { recursive: true, mode: 0o700 });

  const existing = assertPrivateDatabasePath(filePath, {
    allowMissing: true,
    readOnly: false,
  });
  if (!existing.exists) {
    createPrivateDatabaseFile(filePath);
  }
  restrictModes(inspectDatabase(filePath, { readOnly: false }), logger);
}

// SQLite creates new WAL/SHM files with the main file's permissions. Tighten
// existing ones before opening and recheck after WAL activation. Validate
// the entire set first, then recheck each identity immediately before chmod.
export function restrictPrivateDatabaseModes(dbPath, logger = console) {
  restrictModes(inspectDatabase(resolve(String(dbPath))), logger);
}

function restrictModes(entries, logger) {
  for (const { path, identity } of entries) {
    assertSameEntry(path, identity, lstatSync(path, { bigint: true }));
    try {
      chmodSync(path, 0o600);
    } catch (error) {
      logger.warn?.(
        `[Pictaria] Could not restrict permissions on ${path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function createPrivateDatabaseFile(filePath) {
  let descriptor;
  try {
    descriptor = openSync(
      filePath,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}

function inspectEntry(filePath, { allowMissing, readOnly, parent, preflight }) {
  let pathStats;
  try {
    pathStats = lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') {
      return null;
    }
    throw unsafe(filePath, error?.code === 'ENOENT' ? 'entry is missing' : error.message);
  }

  requireSingleLinkRegularFile(filePath, pathStats);
  const canonicalPath = realpathSync.native(filePath);
  if (dirname(canonicalPath) !== parent.canonical
    || basename(canonicalPath) !== basename(filePath)) {
    throw unsafe(filePath, `entry escapes configured database directory ${parent.path}`);
  }

  if (preflight) {
    verifyUnopenedEntry(filePath, pathStats);
  } else {
    try {
      accessSync(filePath, readOnly ? constants.R_OK : constants.R_OK | constants.W_OK);
    } catch (error) {
      throw unsafe(filePath, `entry is inaccessible: ${error.message}`);
    }
  }
  assertSameDirectory(parent, directoryBoundary(parent.path));
  assertSameEntry(filePath, pathStats, lstatSync(filePath, { bigint: true }));
  return fileIdentity(pathStats);
}

function assertSameEntry(path, expected, current) {
  requireSingleLinkRegularFile(path, current);
  if (!sameIdentity(expected, current)) {
    throw unsafe(path, 'entry changed while it was being verified');
  }
}

function verifyUnopenedEntry(filePath, expected) {
  let descriptor;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    assertSameEntry(filePath, expected, fstatSync(descriptor, { bigint: true }));
  } catch (error) {
    if (error instanceof PrivateDatabasePathError) throw error;
    throw unsafe(filePath, `entry could not be opened without following links: ${error.message}`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function directoryBoundary(parentPath) {
  let stats;
  try {
    // The configured path is an operator-controlled boundary. Follow links in
    // that path (including a configured bind/symlink), then pin the resolved
    // directory identity while validating the untrusted entries inside it.
    stats = statSync(parentPath, { bigint: true });
  } catch (error) {
    if (error instanceof PrivateDatabasePathError) {
      throw error;
    }
    throw unsafe(parentPath, `database directory is unavailable: ${error.message}`);
  }
  if (!stats.isDirectory()) {
    throw unsafe(parentPath, 'database parent is not a directory');
  }
  return {
    path: parentPath,
    canonical: realpathSync.native(parentPath),
    ...fileIdentity(stats),
  };
}

function requireSingleLinkRegularFile(filePath, stats) {
  if (!stats.isFile()) {
    throw unsafe(filePath, 'entry is not a regular file');
  }
  if (stats.nlink !== 1n) {
    throw unsafe(filePath, 'entry has multiple hard links');
  }
}

function assertSameDirectory(expected, current) {
  if (!sameIdentity(expected, current) || expected.canonical !== current.canonical) {
    throw unsafe(expected.path, 'database directory changed while entries were being verified');
  }
}

function fileIdentity(stats) {
  return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function unsafe(path, reason) {
  return new PrivateDatabasePathError(`Unsafe SQLite path at ${path}: ${reason}.`);
}
