const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ACTIVE_LOCKS_SYMBOL = Symbol.for('chatcc.e2ee.activeStateFileLocks');
const activeLocks = globalThis[ACTIVE_LOCKS_SYMBOL] || new Map();
globalThis[ACTIVE_LOCKS_SYMBOL] = activeLocks;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const CONTENDER_PREFIX = '.e2ee-state.lock.';
const PRIVATE_PREFIX = '.e2ee-state.lock-private.';
const LEGACY_LOCK_NAME = 'e2ee-state.lock';

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function contenderPID(name) {
  const match = /^\.e2ee-state\.lock\.(\d+)\./.exec(name);
  return match ? Number(match[1]) : null;
}

function readParticipant(io, filePath, name, malformedStaleMs) {
  try {
    const raw = JSON.parse(io.readFileSync(filePath, 'utf8'));
    const pid = Number(raw?.pid);
    const valid = Number.isInteger(pid) && pid > 0
      && typeof raw?.token === 'string' && raw.token.length >= 16
      && typeof raw?.contender_file === 'string'
      && raw.contender_file === name
      && path.basename(raw.contender_file) === raw.contender_file
      && typeof raw?.choosing === 'boolean'
      && Number.isSafeInteger(raw?.ticket) && raw.ticket >= 0
      && (raw.released === undefined || typeof raw.released === 'boolean');
    if (valid) {
      if (raw.released === true) return null;
      return processIsAlive(pid) ? { ...raw, pid } : null;
    }
  } catch {}

  // A published contender is always a complete JSON inode. If corruption is
  // observed, a PID encoded in its unique name is enough to fail closed while
  // that process is alive. Unknown recent files also block until they are old.
  const pid = contenderPID(name);
  if (pid && processIsAlive(pid)) return { choosing: true, ticket: 0, name };
  try {
    if (Date.now() - io.statSync(filePath).mtimeMs < malformedStaleMs) {
      return { choosing: true, ticket: 0, name };
    }
  } catch {}
  return null;
}

function shouldCollectParticipant(io, filePath, name, gcStaleMs) {
  let stat;
  try {
    stat = io.statSync(filePath);
  } catch {
    return false;
  }
  try {
    const raw = JSON.parse(io.readFileSync(filePath, 'utf8'));
    const pid = Number(raw?.pid);
    const validIdentity = Number.isInteger(pid) && pid > 0
      && typeof raw?.token === 'string' && raw.token.length >= 16
      && raw?.contender_file === name
      && path.basename(raw.contender_file) === raw.contender_file;
    if (validIdentity
        && raw?.released === true
        && raw?.choosing === false
        && raw?.ticket === 0) return true;
    if (Number.isInteger(pid) && pid > 0 && processIsAlive(pid)) return false;
  } catch {
    const pid = contenderPID(name);
    if (pid && processIsAlive(pid)) return false;
  }
  return Date.now() - stat.mtimeMs >= gcStaleMs;
}

function collectStaleParticipants(io, dir, ownName, gcStaleMs, logger) {
  let names;
  try {
    names = io.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (name === ownName
        || !name.startsWith(CONTENDER_PREFIX)
        || name.startsWith(PRIVATE_PREFIX)) continue;
    const filePath = path.join(dir, name);
    if (!shouldCollectParticipant(io, filePath, name, gcStaleMs)) continue;
    try {
      io.unlinkSync(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger?.warn?.(`[E2EEStateLock] Stale contender cleanup failed code=${error.code || 'UNKNOWN'}`);
      }
    }
  }
}

function readLegacyOwner(io, lockPath, malformedStaleMs) {
  try {
    const owner = JSON.parse(io.readFileSync(lockPath, 'utf8'));
    if (owner?.version === 2
        && owner?.released === true
        && owner?.pid === 0
        && owner?.choosing === false
        && owner?.ticket === 0
        && typeof owner?.token === 'string' && owner.token.length >= 16) return null;
    const pid = Number(owner?.pid);
    if (Number.isInteger(pid) && pid > 0
        && typeof owner?.token === 'string' && owner.token.length >= 16) {
      return processIsAlive(pid) ? owner : null;
    }
  } catch {}
  try {
    return Date.now() - io.statSync(lockPath).mtimeMs < malformedStaleMs
      ? { choosing: true }
      : null;
  } catch {
    return null;
  }
}

function sameFile(io, first, second) {
  try {
    const a = io.statSync(first);
    const b = io.statSync(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function writePrivateInode(io, dir, name, state, syncParticipant) {
  const privatePath = path.join(dir, name);
  let fd = null;
  try {
    fd = io.openSync(privatePath, 'wx', 0o600);
    io.writeFileSync(fd, JSON.stringify(state), 'utf8');
    if (syncParticipant) io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    return privatePath;
  } catch (error) {
    if (fd !== null) {
      try { io.closeSync(fd); } catch {}
    }
    try { io.unlinkSync(privatePath); } catch {}
    throw error;
  }
}

function publishParticipant(io, dir, contenderPath, privatePath) {
  io.linkSync(privatePath, contenderPath);
  io.unlinkSync(privatePath);
}

function replaceParticipant(io, contenderPath, privatePath) {
  io.renameSync(privatePath, contenderPath);
}

function listOtherParticipants(io, dir, ownName, malformedStaleMs) {
  let names;
  try {
    names = io.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter(name => name !== ownName
      && name.startsWith(CONTENDER_PREFIX)
      && !name.startsWith(PRIVATE_PREFIX))
    .map(name => ({
      name,
      participant: readParticipant(io, path.join(dir, name), name, malformedStaleMs),
    }))
    .filter(entry => entry.participant);
}

function hasPriority(participant, participantName, ownTicket, ownName) {
  if (participant.choosing) return true;
  if (participant.ticket < ownTicket) return true;
  return participant.ticket === ownTicket && participantName < ownName;
}

function timeoutError() {
  const error = new Error('Timed out waiting for the Agent E2EE state lock');
  error.code = 'E2EE_STATE_LOCK_TIMEOUT';
  return error;
}

function releaseError(cause) {
  const error = new Error(`Failed to release the Agent E2EE state lock safely: ${cause.message}`);
  error.code = 'E2EE_STATE_LOCK_RELEASE_FAILED';
  error.cause = cause;
  return error;
}

function withStateFileLock(stateDir, callback, options = {}) {
  const io = options.fs || fs;
  const dir = path.resolve(stateDir);
  const active = activeLocks.get(dir);
  if (active) {
    active.depth += 1;
    try {
      return callback();
    } finally {
      active.depth -= 1;
    }
  }

  if (!io.existsSync(dir)) io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const timeoutMs = Math.max(100, Number(options.timeoutMs || 2000));
  const syncParticipant = options.syncParticipants !== false;
  const pollMs = Math.max(1, Number(options.pollMs || 10));
  const malformedStaleMs = Math.max(timeoutMs, Number(options.malformedStaleMs || 30000));
  const gcStaleMs = Math.max(
    malformedStaleMs,
    Number(options.gcStaleMs || 5 * 60 * 1000),
  );
  const token = (options.randomUUID || crypto.randomUUID)();
  const contenderName = `${CONTENDER_PREFIX}${process.pid}.${token}`;
  const contenderPath = path.join(dir, contenderName);
  const legacyLockPath = path.join(dir, LEGACY_LOCK_NAME);
  const privateName = `${PRIVATE_PREFIX}${process.pid}.${token}`;
  const privatePath = path.join(dir, privateName);
  const startedAt = Date.now();
  let published = false;
  let legacyAcquired = false;
  let readyState = null;
  let participantState = null;

  try {
    collectStaleParticipants(
      io,
      dir,
      contenderName,
      gcStaleMs,
      options.logger || console,
    );
    const choosingState = {
      version: 2,
      pid: process.pid,
      token,
      contender_file: contenderName,
      // Keeps the transition lock readable by the immediately preceding
      // fixed-path protocol while all new participants use bakery ordering.
      owner_file: `.e2ee-state.owner.compat.${process.pid}.${token}`,
      choosing: true,
      ticket: 0,
      created_at: new Date().toISOString(),
    };
    participantState = choosingState;
    writePrivateInode(io, dir, privateName, choosingState, syncParticipant);
    publishParticipant(io, dir, contenderPath, privatePath);
    published = true;
    options.afterPublishChoosing?.({ contenderPath, token });

    const participants = listOtherParticipants(io, dir, contenderName, malformedStaleMs);
    const maxTicket = participants.reduce(
      (max, entry) => Math.max(max, entry.participant.ticket || 0),
      0,
    );
    if (maxTicket >= Number.MAX_SAFE_INTEGER) {
      const error = new Error('Agent E2EE state lock ticket space is exhausted');
      error.code = 'E2EE_STATE_LOCK_TICKET_EXHAUSTED';
      throw error;
    }
    const ticket = maxTicket + 1;
    readyState = { ...choosingState, choosing: false, ticket };
    participantState = readyState;
    writePrivateInode(io, dir, privateName, readyState, syncParticipant);
    replaceParticipant(io, contenderPath, privatePath);

    while (true) {
      const blocked = listOtherParticipants(io, dir, contenderName, malformedStaleMs)
        .some(entry => hasPriority(entry.participant, entry.name, ticket, contenderName));
      if (!blocked) break;
      if (Date.now() - startedAt >= timeoutMs) throw timeoutError();
      Atomics.wait(sleeper, 0, 0, pollMs);
    }

    // Only the bakery winner may reclaim the retired fixed-path lock. While
    // held, this hard link also makes the new critical section visible to an
    // already-running process which still implements the preceding protocol.
    while (!legacyAcquired) {
      try {
        io.linkSync(contenderPath, legacyLockPath);
        legacyAcquired = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!readLegacyOwner(io, legacyLockPath, malformedStaleMs)) {
          try { io.unlinkSync(legacyLockPath); } catch (unlinkError) {
            if (unlinkError.code !== 'ENOENT') throw unlinkError;
          }
          continue;
        }
        if (Date.now() - startedAt >= timeoutMs) throw timeoutError();
        Atomics.wait(sleeper, 0, 0, pollMs);
      }
    }

    activeLocks.set(dir, { depth: 1, token });
    const result = callback();
    if (result && typeof result.then === 'function') {
      const error = new Error('E2EE state lock callback must be synchronous');
      error.code = 'E2EE_STATE_LOCK_ASYNC_CALLBACK';
      throw error;
    }
    return result;
  } finally {
    let safeReleaseFailure = null;
    if (published) {
      const releasedAt = new Date().toISOString();
      if (legacyAcquired) {
        try {
          const legacyOwner = readLegacyOwner(io, legacyLockPath, malformedStaleMs);
          if (legacyOwner?.token !== token || !sameFile(io, legacyLockPath, contenderPath)) {
            throw new Error('Legacy compatibility lock ownership changed before release');
          }
          writePrivateInode(io, dir, privateName, {
            ...participantState,
            pid: 0,
            choosing: false,
            ticket: 0,
            released: true,
            released_at: releasedAt,
          }, syncParticipant);
          replaceParticipant(io, legacyLockPath, privatePath);
        } catch (error) {
          safeReleaseFailure = releaseError(error);
        }
      }
      try {
        writePrivateInode(io, dir, privateName, {
          ...participantState,
          choosing: false,
          ticket: 0,
          released: true,
          released_at: releasedAt,
        }, syncParticipant);
        replaceParticipant(io, contenderPath, privatePath);
      } catch (error) {
        safeReleaseFailure ||= releaseError(error);
      }
      activeLocks.delete(dir);

      // The fixed compatibility name is shared and must never be unlinked by
      // an old owner after release: another process may already have replaced
      // it. Leave our released marker for the next bakery winner to reclaim.
      // The contender name is unique to this token and is safe to collect.
      try {
        io.unlinkSync(contenderPath);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          (options.logger || console).warn?.(
            `[E2EEStateLock] Released lock cleanup failed code=${error.code || 'UNKNOWN'}`
          );
        }
      }
    } else {
      activeLocks.delete(dir);
    }
    try { io.unlinkSync(privatePath); } catch {}
    if (safeReleaseFailure) throw safeReleaseFailure;
  }
}

module.exports = { withStateFileLock };
