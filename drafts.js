/* IndexedDB generation check and write always share one readwrite transaction. */
import { PROJECT_V2_MAX_BYTES } from './storage-limits.js';
const DATABASE = 'SHtrihLiteHD';
const STORE = 'drafts';
const KEY = 'current';
const token = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

function stamp(record) {
  if (record == null) return null;
  // Older drafts did not have a generation. The additional fields distinguish
  // their first replacement without discarding the old Blob.
  return JSON.stringify([
    typeof record.generation === 'string' || Number.isSafeInteger(record.generation) ? record.generation : null,
    typeof record.owner === 'string' ? record.owner : null,
    typeof record.date === 'number' || typeof record.date === 'string' ? record.date : null,
    typeof record.name === 'string' ? record.name : null,
    record.file instanceof Blob ? record.file.size : null
  ]);
}
function storeError(cause) {
  const quota = cause?.name === 'QuotaExceededError';
  const error = new Error(quota
    ? 'Автосохранение отключено: недостаточно места в IndexedDB. Проект остаётся в памяти; сохраните .shtrih-lite вручную.'
    : 'Автосохранение отключено: IndexedDB недоступна или запись не завершилась. Проект остаётся в памяти; сохраните .shtrih-lite вручную.');
  error.code = quota ? 'DRAFT_QUOTA' : 'DRAFT_STORAGE';
  error.name = quota ? 'QuotaExceededError' : 'DraftStorageError';
  return error;
}
function conflictError(current) {
  const error = new Error('Черновик изменён в другой вкладке. Автозапись приостановлена. Сохраните текущий проект вручную и явно выберите восстановление или перезапись новой версии.');
  error.name = 'DraftConflictError'; error.code = 'DRAFT_CONFLICT'; error.current = current ?? null;
  return error;
}
function decisionError() {
  const error = new Error('Сначала выберите восстановление или подтверждённую перезапись существующего черновика.');
  error.name = 'DraftDecisionError'; error.code = 'DRAFT_DECISION'; return error;
}
function notify(callback, error) { try { callback?.(error); } catch { /* Notification must not break a completed transaction. */ } }

export class DraftStore {
  constructor({ onConflict, onError } = {}) {
    this.onConflict = onConflict; this.onError = onError;
    this.owner = token(); this.db = null; this.opening = null;
    this.accepted = false; this.expected = null; this.generation = null;
    this.disabled = false; this.closed = false; this.lastRevision = -1;
    this.queue = Promise.resolve();
  }
  async open() {
    if (this.closed) throw new Error('Хранилище черновиков закрыто.');
    if (this.disabled) throw storeError();
    if (this.db) return this.db;
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      let request, settled = false;
      const fail = cause => {
        if (settled) return;
        settled = true; this.disabled = true;
        const error = storeError(cause); notify(this.onError, error); reject(error);
      };
      try {
        if (!globalThis.indexedDB) throw new Error('IndexedDB отсутствует.');
        request = indexedDB.open(DATABASE, 1);
      } catch (error) { fail(error); return; }
      request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE); };
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail(new Error('Открытие базы заблокировано другой вкладкой.'));
      request.onsuccess = () => {
        if (settled) { request.result.close(); return; }
        if (this.closed) { request.result.close(); fail(new Error('Хранилище закрыто.')); return; }
        settled = true; this.db = request.result;
        this.db.onversionchange = () => {
          this.db?.close(); this.db = null; this.disabled = true;
          notify(this.onError, storeError(new Error('Версия базы изменилась.')));
        };
        resolve(this.db);
      };
    });
    try { return await this.opening; }
    finally { this.opening = null; }
  }
  async inspect() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      let record = null;
      let transaction;
      try {
        transaction = db.transaction(STORE, 'readonly');
        const request = transaction.objectStore(STORE).get(KEY);
        request.onsuccess = () => { record = request.result ?? null; };
      } catch (cause) {
        this.disabled = true; const error = storeError(cause); notify(this.onError, error); reject(error); return;
      }
      transaction.oncomplete = () => resolve(record);
      transaction.onabort = () => {
        this.disabled = true; const error = storeError(transaction.error); notify(this.onError, error); reject(error);
      };
      transaction.onerror = () => {};
    });
  }
  async accept(entry) {
    await this.queue;
    if (this.closed) throw new Error('Хранилище черновиков закрыто.');
    if (this.disabled) throw storeError();
    // Call only after the user explicitly resolves an existing draft. A later
    // competing write is still caught by the atomic transaction below.
    this.expected = stamp(entry); this.accepted = true;
    this.generation = entry?.generation ?? null; this.lastRevision = -1;
  }
  save(file, { name, revision }) {
    if (!(file instanceof Blob) || file.size < 12 || file.size > PROJECT_V2_MAX_BYTES || typeof name !== 'string' || name.length > 100 || !Number.isSafeInteger(revision) || revision < 0) {
      return Promise.reject(new Error('Не удалось подготовить корректный снимок черновика.'));
    }
    const task = this.queue.then(() => this.write(file, { name, revision }));
    this.queue = task.catch(() => undefined);
    return task;
  }
  async write(file, { name, revision }) {
    if (!this.accepted) throw decisionError();
    const db = await this.open();
    if (revision < this.lastRevision) return { revision: this.lastRevision, generation: this.generation, skipped: true };
    return new Promise((resolve, reject) => {
      let transaction, next, failure;
      try {
        transaction = db.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        const request = store.get(KEY);
        request.onsuccess = () => {
          const current = request.result ?? null;
          if (stamp(current) !== this.expected) {
            failure = conflictError(current); this.accepted = false;
            transaction.abort(); return;
          }
          try {
            next = { file, date: Date.now(), name, generation: token(), owner: this.owner, revision };
            store.put(next, KEY);
          } catch (cause) {
            failure = storeError(cause); this.disabled = true; transaction.abort();
          }
        };
      } catch (cause) {
        this.disabled = true; const error = storeError(cause); notify(this.onError, error); reject(error); return;
      }
      transaction.oncomplete = () => {
        this.expected = stamp(next); this.generation = next.generation; this.lastRevision = revision;
        resolve({ revision, generation: next.generation });
      };
      transaction.onabort = () => {
        if (failure?.code === 'DRAFT_CONFLICT') { notify(this.onConflict, failure); reject(failure); }
        else { this.disabled = true; const error = failure ?? storeError(transaction.error); notify(this.onError, error); reject(error); }
      };
      // Let the transaction abort normally. onabort is the single failure path.
      transaction.onerror = () => {};
    });
  }
  async reconnect() {
    await this.queue;
    if (this.closed) throw new Error('Хранилище черновиков закрыто.');
    this.db?.close(); this.db = null; this.disabled = false;
    // Reconnection never silently adopts another owner's generation.
    const current = await this.inspect();
    if (this.accepted && stamp(current) !== this.expected) {
      this.accepted = false; const error = conflictError(current);
      notify(this.onConflict, error); throw error;
    }
    return current;
  }
  async close() {
    await this.queue;
    this.closed = true;
    this.db?.close(); this.db = null;
  }
}
