// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  checkSource,
  deleteExperiment,
  deleteScanSession,
  listExperiments,
  listScanSessions,
  newId,
  saveExperiment,
  saveScanSession,
} from './db';
import type { SavedExperiment, SavedScanSession } from './db';
import { compile } from './engine/index';
import { MemoryByteSource, computeIdentity } from './scan/source';
import { createScanState, DEFAULT_SCAN_OPTIONS, pauseScan } from './scan/scan';

function makeExp(over: Partial<SavedExperiment> = {}): SavedExperiment {
  const now = Date.now();
  return {
    id: newId(),
    name: '实验',
    pattern: 'a*',
    input: 'aaa',
    engine: 'backtrack',
    budget: { maxEvents: 100, maxExpansions: 100 },
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

describe('IndexedDB 实验持久化', () => {
  beforeEach(async () => {
    // 每个用例从空库开始。
    const all = await listExperiments();
    await Promise.all(all.map((e) => deleteExperiment(e.id)));
    const sessions = await listScanSessions();
    await Promise.all(sessions.map((s) => deleteScanSession(s.id)));
  });

  it('保存后可列出，按 updatedAt 倒序', async () => {
    const a = makeExp({ name: 'A', updatedAt: 1000 });
    const b = makeExp({ name: 'B', updatedAt: 2000 });
    await saveExperiment(a);
    await saveExperiment(b);
    const list = await listExperiments();
    expect(list.map((e) => e.name)).toEqual(['B', 'A']);
  });

  it('同 id 再保存为更新而非重复', async () => {
    const e = makeExp({ name: '旧名' });
    await saveExperiment(e);
    await saveExperiment({ ...e, name: '新名', updatedAt: e.updatedAt + 1 });
    const list = await listExperiments();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('新名');
  });

  it('删除后不再出现', async () => {
    const e = makeExp();
    await saveExperiment(e);
    await deleteExperiment(e.id);
    expect(await listExperiments()).toEqual([]);
  });

  it('重开语义：只持久化原文/输入/设置，结果由引擎重算', async () => {
    // 库里不保存 verdict/events，重开时拿持久化字段重新编译匹配。
    const e = makeExp({ pattern: '(a?)*', input: '' });
    await saveExperiment(e);
    const [reopened] = await listExperiments();
    expect(reopened).toEqual(e);
    expect(Object.keys(reopened)).not.toContain('verdict');
    expect(Object.keys(reopened)).not.toContain('events');
  });
});

describe('IndexedDB 扫描会话持久化', () => {
  beforeEach(async () => {
    const sessions = await listScanSessions();
    await Promise.all(sessions.map((s) => deleteScanSession(s.id)));
  });

  async function makeSession(name = '会话'): Promise<SavedScanSession> {
    const src = new MemoryByteSource('data.txt', new TextEncoder().encode('aaaab\naaaac\n'), 1000);
    const identity = await computeIdentity(src);
    const c = compile('a+b');
    if (!c.ok || !c.compiled) throw new Error('compile');
    const state = createScanState(identity, { ...DEFAULT_SCAN_OPTIONS, chunkSize: 3 });
    void state;
    void c;
    const now = Date.now();
    return {
      id: newId(),
      name,
      pattern: 'a+b',
      paused: pauseScan(state, identity),
      createdAt: now,
      updatedAt: now,
    };
  }

  it('保存扫描会话绝不携带命中正文，只保存元数据与范围', async () => {
    const s = await makeSession();
    await saveScanSession(s);
    const [back] = await listScanSessions();
    const json = JSON.stringify(back);
    // 记录正文（例如 'aaaab'）不应出现在快照里
    expect(json).not.toContain('aaaab');
    expect(back.paused.identity.name).toBe('data.txt');
    expect(back.paused.results).toEqual([]);
  });

  it('同 id 再保存为更新，按 updatedAt 倒序', async () => {
    const a = await makeSession('A');
    const b = await makeSession('B');
    b.updatedAt = a.updatedAt + 10;
    await saveScanSession(a);
    await saveScanSession(b);
    const list = await listScanSessions();
    expect(list.map((x) => x.name)).toEqual(['B', 'A']);
  });

  it('来源身份校验：完全一致才允许续跑，同名变更要求重扫', async () => {
    const base = await computeIdentity(new MemoryByteSource('data.txt', new Uint8Array([1, 2, 3, 4]), 500));
    expect(checkSource(base, base)).toEqual({ ok: true });
    const sameBytesNewTime = await computeIdentity(new MemoryByteSource('data.txt', new Uint8Array([1, 2, 3, 4]), 501));
    expect(checkSource(base, sameBytesNewTime).ok).toBe(false);
    const sameNameDifferent = await computeIdentity(new MemoryByteSource('data.txt', new Uint8Array([1, 2, 3, 5]), 500));
    expect(checkSource(base, sameNameDifferent).ok).toBe(false);
    const renamed = await computeIdentity(new MemoryByteSource('other.txt', new Uint8Array([1, 2, 3, 4]), 500));
    expect(checkSource(base, renamed).ok).toBe(false);
  });
});
