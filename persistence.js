/* Download acknowledgement and scheduling, without Canvas or DOM dependencies. */
export class SaveAcknowledgement {
  constructor(revision = 0) { this.confirmedRevision = revision; this.pending = null; this.sequence = 0; }
  reset(revision) { this.confirmedRevision = revision; this.pending = null; this.sequence++; }
  initiated(revision, name) { this.pending = { revision, name, token: ++this.sequence }; return this.pending; }
  confirm(token) {
    if (!this.pending || this.pending.token !== token) return false;
    this.confirmedRevision = this.pending.revision; this.pending = null; return true;
  }
  dirty(revision) { return revision !== this.confirmedRevision; }
}
export const DRAFT_DEBOUNCE_MS = 2200;
export const DRAFT_MAX_WAIT_MS = 15000;
/** Saves the latest completed immutable document, including during a long live
 * stroke. maxWait bounds encoding start while idle. Encoding, storage and an
 * event-loop stall add latency; no crash or pagehide durability is promised. */
export class DraftScheduler {
  constructor(save, { now = () => Date.now(),
    // Window timer methods are Web-IDL methods: invoking a detached reference
    // with DraftScheduler as `this` throws "Illegal invocation" in browsers.
    // Keep the wrappers as defaults while allowing deterministic test clocks.
    setTimer = (...args) => globalThis.setTimeout(...args),
    clearTimer = (...args) => globalThis.clearTimeout(...args),
    debounce = DRAFT_DEBOUNCE_MS, maxWait = DRAFT_MAX_WAIT_MS, onError = () => {} } = {}) {
    Object.assign(this, { save, now, setTimer, clearTimer, debounce, maxWait, onError });
    this.timer = null; this.pending = null; this.firstPendingAt = null;
    this.running = false; this.enabled = true; this.completedRevision = -1;
  }
  offer(snapshot, revision) {
    if (!this.enabled || revision === this.completedRevision || this.pending?.revision === revision) return;
    this.pending = { snapshot, revision };
    if (this.firstPendingAt === null) this.firstPendingAt = this.now();
    this.lastOfferedAt = this.now(); this.arm();
  }
  arm() {
    if (this.timer !== null) this.clearTimer(this.timer); this.timer = null;
    if (!this.enabled || this.running || !this.pending) return;
    const due = Math.min(this.lastOfferedAt + this.debounce, this.firstPendingAt + this.maxWait);
    this.timer = this.setTimer(() => { this.timer = null; void this.flush(); }, Math.max(0, due - this.now()));
  }
  async flush() {
    if (!this.enabled || this.running || !this.pending) return;
    if (this.timer !== null) this.clearTimer(this.timer); this.timer = null;
    const job = this.pending; this.pending = null; this.firstPendingAt = null; this.running = true;
    try { await this.save(job.snapshot, job.revision); this.completedRevision = job.revision; }
    catch (error) { this.onError(error, job); }
    finally { this.running = false; this.arm(); }
  }
  pause() {
    this.enabled = false; if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null; this.pending = null; this.firstPendingAt = null;
  }
  resume() { this.enabled = true; this.arm(); }
  reset() { this.pause(); this.completedRevision = -1; this.enabled = true; }
}
export function needsUnloadWarning({ projectDirty = false, stroke = false, unsavedAI = false, pendingAI = false } = {}) {
  return Boolean(projectDirty || stroke || unsavedAI || pendingAI);
}
