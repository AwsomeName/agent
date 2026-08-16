const QUEUE_CANCELLED = 'QUEUE_CANCELLED';

function cancellationError(reason) {
  if (reason instanceof Error) return reason;
  const error = new Error(reason || 'Cancelled');
  error.code = QUEUE_CANCELLED;
  return error;
}

class ProcessQueue {
  constructor(options = {}) {
    this._maxConcurrency = options.maxConcurrency || 5;
    this._maxQueueSize = options.maxQueueSize || 50;
    this._queueTimeout = options.queueTimeout || 5 * 60 * 1000;
    this._activeCount = 0;
    // _sessions: Map<sessionID, { active: boolean, queue: [{taskFn, resolve, reject, timer}] }>
    this._sessions = new Map();
    // FIFO order across sessions for fairness
    this._globalOrder = [];
  }

  enqueue(sessionID, taskFn, metadata = {}) {
    return new Promise((resolve, reject) => {
      // Check queue overflow
      const totalQueued = this._globalOrder.length;
      if (totalQueued >= this._maxQueueSize) {
        return reject(new Error('Queue full (' + totalQueued + ' pending). Try again later.'));
      }

      let sess = this._sessions.get(sessionID);
      if (!sess) {
        sess = { active: false, queue: [] };
        this._sessions.set(sessionID, sess);
      }

      const entry = {
        taskFn,
        resolve,
        reject,
        timer: null,
        sessionID,
        requestID: String(metadata.requestID || metadata.requestId || ''),
      };

      // Set timeout
      entry.timer = setTimeout(() => {
        this._removeEntry(entry);
        reject(new Error('Request timed out after ' + Math.round(this._queueTimeout / 1000) + 's in queue'));
      }, this._queueTimeout);
      entry.timer.unref?.();

      sess.queue.push(entry);
      this._globalOrder.push(entry);
      this._tryRunNext();
    });
  }

  cancelAll(reason) {
    this._cancelEntries([...this._globalOrder], reason);
  }

  cancelSession(sessionID, reason) {
    const sess = this._sessions.get(sessionID);
    if (!sess || sess.queue.length === 0) return 0;

    const queued = [...sess.queue];
    this._cancelEntries(queued, reason);

    if (!sess.active && sess.queue.length === 0) {
      this._sessions.delete(sessionID);
    }
    return queued.length;
  }

  cancelRequest(sessionID, requestID, reason) {
    const normalizedRequestID = String(requestID || '');
    if (!normalizedRequestID) return 0;
    const sess = this._sessions.get(sessionID);
    if (!sess || sess.queue.length === 0) return 0;

    const queued = sess.queue.filter(entry => entry.requestID === normalizedRequestID);
    this._cancelEntries(queued, reason);
    if (!sess.active && sess.queue.length === 0) {
      this._sessions.delete(sessionID);
    }
    return queued.length;
  }

  getStatus() {
    return { activeCount: this._activeCount, queuedCount: this._globalOrder.length };
  }

  _removeEntry(entry) {
    // Remove from global order
    const idx = this._globalOrder.indexOf(entry);
    if (idx !== -1) this._globalOrder.splice(idx, 1);
    // Remove from session queue
    const sess = this._sessions.get(entry.sessionID);
    if (sess) {
      const sqIdx = sess.queue.indexOf(entry);
      if (sqIdx !== -1) sess.queue.splice(sqIdx, 1);
    }
  }

  _cancelEntries(entries, reason) {
    for (const entry of entries) {
      this._removeEntry(entry);
      clearTimeout(entry.timer);
      entry.reject(cancellationError(reason));
    }
  }

  _tryRunNext() {
    while (this._activeCount < this._maxConcurrency && this._globalOrder.length > 0) {
      // Find first entry whose session has no active task
      let found = null;
      for (let i = 0; i < this._globalOrder.length; i++) {
        const entry = this._globalOrder[i];
        const sess = this._sessions.get(entry.sessionID);
        if (sess && !sess.active) {
          found = entry;
          break;
        }
      }
      if (!found) break; // All sessions with pending items are active

      // Remove from queues
      this._removeEntry(found);
      clearTimeout(found.timer);

      const sess = this._sessions.get(found.sessionID);
      sess.active = true;
      this._activeCount++;

      // Run the task
      Promise.resolve().then(() => found.taskFn()).then(
        (result) => {
          this._onTaskComplete(found.sessionID);
          found.resolve(result);
        },
        (err) => {
          this._onTaskComplete(found.sessionID);
          found.reject(err);
        }
      );
    }
  }

  _onTaskComplete(sessionID) {
    this._activeCount--;
    const sess = this._sessions.get(sessionID);
    if (sess) {
      sess.active = false;
      // Clean up empty session entries
      if (sess.queue.length === 0) this._sessions.delete(sessionID);
    }
    this._tryRunNext();
  }
}

module.exports = { ProcessQueue, QUEUE_CANCELLED };
