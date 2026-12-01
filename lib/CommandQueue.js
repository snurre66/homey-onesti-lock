'use strict';

/**
 * Async FIFO command queue (mutex) for sleepy Zigbee EndDevice locks.
 * Ensures only one command sequence talks to the lock at a time and tracks
 * active timers so shutdown/device deletion cleanly aborts pending waits.
 */
class CommandQueue {
  constructor() {
    this._tail = Promise.resolve();
    this._timers = new Set();
    this._destroyed = false;
  }

  /**
   * Enqueue an async task to execute strictly in FIFO order.
   * Individual task failures never poison subsequent queued tasks.
   *
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  enqueue(task) {
    if (this._destroyed) {
      return Promise.reject(new Error('CommandQueue has been destroyed'));
    }

    const run = this._tail.then(() => {
      if (this._destroyed) {
        throw new Error('CommandQueue has been destroyed');
      }
      return task();
    });

    // Keep the chain alive even if this task rejects
    this._tail = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  /**
   * Non-blocking cancellable delay tracked by this queue.
   *
   * @param {number} ms
   * @returns {Promise<void>}
   */
  sleep(ms) {
    if (this._destroyed) {
      return Promise.reject(new Error('CommandQueue has been destroyed'));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const entry = { timer: null, reject };
      entry.timer = setTimeout(() => {
        this._timers.delete(entry);
        resolve();
      }, ms);
      this._timers.add(entry);
    });
  }

  /**
   * Cancel all pending sleeps and reject future enqueued tasks.
   */
  destroy() {
    this._destroyed = true;
    for (const entry of this._timers) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CommandQueue destroyed'));
    }
    this._timers.clear();
  }
}

module.exports = CommandQueue;
