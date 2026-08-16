const { monitorEventLoopDelay } = require('perf_hooks');

function nanosToMillis(value) {
  return Number.isFinite(value) ? Math.round(value / 1e6) : 0;
}

class EventLoopMonitor {
  constructor(options = {}) {
    this.warnMs = options.warnMs ?? 250;
    this.criticalMs = options.criticalMs ?? 1000;
    this.intervalMs = options.intervalMs ?? 10000;
    this.logger = options.logger || console;
    this.activeSummary = options.activeSummary || (() => []);
    this.histogram = options.histogram || monitorEventLoopDelay({ resolution: options.resolutionMs || 20 });
    this.timer = null;
  }

  start() {
    if (this.timer) return this;
    this.histogram.enable?.();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.histogram.disable?.();
  }

  sample() {
    const maxMs = nanosToMillis(this.histogram.max);
    const p99Ms = nanosToMillis(this.histogram.percentile?.(99) || 0);
    const meanMs = nanosToMillis(this.histogram.mean);
    const level = maxMs >= this.criticalMs ? 'critical' : maxMs >= this.warnMs ? 'warn' : 'ok';
    const result = {
      level,
      max_ms: maxMs,
      p99_ms: p99Ms,
      mean_ms: meanMs,
      active_requests: this.activeSummary(),
    };
    if (level !== 'ok') {
      const message = `[EventLoop] level=${level} max_ms=${maxMs} p99_ms=${p99Ms} mean_ms=${meanMs} active=${JSON.stringify(result.active_requests)}`;
      if (level === 'critical') this.logger.error(message);
      else this.logger.warn(message);
    }
    this.histogram.reset?.();
    return result;
  }
}

module.exports = { EventLoopMonitor, nanosToMillis };
