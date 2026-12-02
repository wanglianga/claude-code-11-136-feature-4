// IndexedDB 持久化：实验以原文、输入与执行设置保存；
// 重新打开时不恢复旧结果，而是按同一语义重新编译、重新匹配。
// 扫描会话（暂停进度）单独存放：只保存可续跑的元数据与已确认命中列表，
// 不保存命中正文（正文按源字节范围重读）；重开时须先核对来源身份。

import type { EngineKind, MatchBudget } from './engine/types';
import type { PausedScan } from './scan/scan';
import type { SourceIdentity } from './scan/source';

export interface SavedExperiment {
  id: string;
  name: string;
  pattern: string;
  input: string;
  engine: EngineKind;
  budget: MatchBudget;
  createdAt: number;
  updatedAt: number;
}

/** 扫描会话：绑定来源身份，暂停可续跑；不携带任何未确认记录的正文。 */
export interface SavedScanSession {
  id: string;
  name: string;
  pattern: string;
  paused: PausedScan;
  createdAt: number;
  updatedAt: number;
}

const DB_NAME = 'regex-lab-db';
const DB_VERSION = 2;
const STORE = 'experiments';
const SCAN_STORE = 'scanSessions';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains(SCAN_STORE)) {
        const store = db.createObjectStore(SCAN_STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(storeName, mode);
        const req = fn(t.objectStore(storeName));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function listExperiments(): Promise<SavedExperiment[]> {
  const all = await tx<SavedExperiment[]>(STORE, 'readonly', (s) => s.getAll() as IDBRequest<SavedExperiment[]>);
  return [...all].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveExperiment(exp: SavedExperiment): Promise<void> {
  await tx(STORE, 'readwrite', (s) => s.put(exp));
}

export async function deleteExperiment(id: string): Promise<void> {
  await tx(STORE, 'readwrite', (s) => s.delete(id));
}

export async function listScanSessions(): Promise<SavedScanSession[]> {
  const all = await tx<SavedScanSession[]>(SCAN_STORE, 'readonly', (s) => s.getAll() as IDBRequest<SavedScanSession[]>);
  return [...all].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveScanSession(session: SavedScanSession): Promise<void> {
  await tx(SCAN_STORE, 'readwrite', (s) => s.put(session));
}

export async function deleteScanSession(id: string): Promise<void> {
  await tx(SCAN_STORE, 'readwrite', (s) => s.delete(id));
}

/** 来源身份核对结果：只有完全一致才允许直接续跑，否则要求重扫。 */
export type SourceCheck =
  | { ok: true }
  | { ok: false; reason: string };

export function checkSource(saved: SourceIdentity, current: SourceIdentity): SourceCheck {
  if (saved.name !== current.name) {
    return { ok: false, reason: `来源文件名不同（${saved.name} ≠ ${current.name}）` };
  }
  if (saved.size !== current.size) {
    return { ok: false, reason: `文件大小变化（${saved.size} → ${current.size} 字节），同名但不是同一来源，需重扫` };
  }
  if (saved.lastModified !== current.lastModified) {
    return { ok: false, reason: '文件修改时间变化，同名但不是同一来源，需重扫' };
  }
  if (saved.fingerprint !== current.fingerprint) {
    return { ok: false, reason: '同名文件首尾指纹变化，内容已被替换，需重扫' };
  }
  return { ok: true };
}

export function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'exp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
