// Own host registrations for one plugin generation or one conversation binding.
export class PluginDisposables {
  constructor(onError = () => {}) {
    this.onError = onError;
    this.entries = new Set();
    this.closed = false;
  }

  reportError() {
    try { this.onError(); } catch {}
  }

  add(dispose) {
    if (typeof dispose !== 'function') return () => {};
    let disposed = false;
    const release = () => {
      if (disposed) return;
      disposed = true;
      this.entries.delete(release);
      try {
        const result = dispose();
        if (result?.then) Promise.resolve(result).catch(() => this.reportError());
      } catch {
        this.reportError();
      }
    };
    if (this.closed) release();
    else this.entries.add(release);
    return release;
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const release of [...this.entries].reverse()) release();
  }
}
