// حد بسيط لكل مرسل: كام تحويل في الدقيقة. في الذاكرة، ومش محتاج Redis
// لأن البوت نسخة واحدة.

export class RateLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
    this.timer = setInterval(() => this.sweep(), Math.max(1000, Math.min(windowMs, 60_000)));
    this.timer.unref?.();
  }

  allow(key) {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  sweep() {
    const now = Date.now();
    for (const [key, times] of this.hits) {
      const recent = times.filter((at) => now - at < this.windowMs);
      if (recent.length === 0) this.hits.delete(key);
      else this.hits.set(key, recent);
    }
  }

  stop() {
    clearInterval(this.timer);
  }
}
