import { describe, expect, it } from 'vitest';
import { compile } from '../engine/index';
import { MemoryByteSource, computeIdentity, utf8Encode } from './source';
import {
  advanceScan,
  cancelScan,
  createScanState,
  DEFAULT_SCAN_OPTIONS,
  effectiveStrategy,
  finalizeScan,
  pauseScan,
  pendingReason,
  processScanChunk,
  readRecordWindow,
  resumeScan,
  summarizeScan,
  type ScanOptions,
} from './scan';
import { decodeUtf8, Utf8Incremental } from './utf8';

const compiledOrThrow = (src: string) => {
  const c = compile(src);
  if (!c.ok || !c.compiled) throw new Error('compile failed: ' + src);
  return c.compiled;
};

const opts = (over: Partial<ScanOptions> = {}): ScanOptions => ({ ...DEFAULT_SCAN_OPTIONS, ...over });

async function sourceOf(text: string, name = 'test.txt'): Promise<MemoryByteSource> {
  return new MemoryByteSource(name, utf8Encode(text));
}

/** 用一个固定块大小把整段扫完，返回结束状态。 */
async function scanAll(text: string, pattern: string, over: Partial<ScanOptions> = {}, chunkSize = 4096) {
  const src = await sourceOf(text);
  const c = compiledOrThrow(pattern);
  const identity = await computeIdentity(src);
  const state = createScanState(identity, opts({ chunkSize, ...over }));
  while (await advanceScan(state, src, c)) {
    /* 推进 */
  }
  return { state, src, compiled: c, identity };
}

describe('严格增量 UTF-8 解码', () => {
  it('跨块保留未完整字符：表情的四字节被逐字节切开仍是一个码点', () => {
    const bytes = utf8Encode('😀');
    for (let split = 1; split < bytes.length; split++) {
      const dec = new Utf8Incremental();
      const cps: number[] = [];
      const sink = { char: (cp: number) => cps.push(cp), lineFeed: () => undefined };
      const a = dec.feed(bytes.slice(0, split), 0, sink);
      expect(a.error).toBeUndefined();
      expect(cps).toEqual([]); // 前缀还不是完整字符，暂不出码点
      expect(dec.pendingBytes).toBe(split);
      const b = dec.feed(bytes.slice(split), split, sink);
      expect(b.error).toBeUndefined();
      expect(cps).toEqual([0x1f600]);
      expect(dec.finish()).toBeUndefined();
    }
  });

  it('非法 UTF-8 定位到源字节并中止，不插入替代字符', () => {
    // 0xE4 0xB8 是合法前缀，0xFF 打断为非法续字节
    const bytes = new Uint8Array([0x61, 0xe4, 0xb8, 0xff, 0x62]);
    const dec = new Utf8Incremental();
    const chars: string[] = [];
    const r = dec.feed(bytes, 0, { char: (cp) => chars.push(String.fromCodePoint(cp)), lineFeed: () => undefined });
    expect(chars).toEqual(['a']);
    expect(r.error?.offset).toBe(1);
    expect(r.error?.byte).toBe(0xff);
    expect(r.error?.reason).toContain('非续字节');
  });

  it('非法续字节、过长编码、代理区与越界起始字节均被拒绝', () => {
    const lone = new Utf8Incremental();
    expect(lone.feed(new Uint8Array([0x80]), 0, { char: () => undefined, lineFeed: () => undefined }).error?.reason).toContain('孤立');
    const overlong = decodeUtf8(new Uint8Array([0xe0, 0x80, 0x80]));
    expect('error' in overlong && overlong.error.reason).toContain('过长');
    const surrogate = decodeUtf8(new Uint8Array([0xed, 0xa0, 0x80]));
    expect('error' in surrogate && surrogate.error.reason).toContain('代理');
    const beyond = decodeUtf8(new Uint8Array([0xf4, 0x90, 0x80, 0x80]));
    expect('error' in beyond && beyond.error.reason).toContain('U+10FFFF');
    const lead = decodeUtf8(new Uint8Array([0xf5]));
    expect('error' in lead && lead.error.reason).toContain('U+10FFFF');
  });

  it('文件结束时仍不完整的序列定位到序列起点', () => {
    const dec = new Utf8Incremental();
    dec.feed(new Uint8Array([0x61, 0xe4, 0xb8]), 0, { char: () => undefined, lineFeed: () => undefined });
    const err = dec.finish();
    expect(err?.offset).toBe(1);
    expect(err?.reason).toContain('不完整');
  });

  it('LF 触发记录边界，CR 作为内容保留', () => {
    const r = decodeUtf8(utf8Encode('a\rb\nc'));
    expect('text' in r && r.text).toBe('a\rb\nc');
  });
});

describe('记录边界语义', () => {
  it('只用 LF 分记录，LF 不进入文本，CR 按内容处理', async () => {
    const { state } = await scanAll('a\r\nb\n\nc', '.*', { previewChars: 8 });
    // 记录：'a\r', 'b', '', 'c'
    expect(state.stats.recordsConfirmed).toBe(4);
    expect(state.stats.matches).toBe(4);
    const lens = state.results.map((r) => r.cpLength);
    expect(lens).toEqual([2, 1, 0, 1]); // 'a\r' 是 2 个码点，CR 保留
  });

  it('前导 LF 形成空记录', async () => {
    const { state } = await scanAll('\nabc', '.*');
    expect(state.stats.recordsConfirmed).toBe(2);
    expect(state.results[0]).toMatchObject({ line: 1, cpLength: 0 });
    expect(state.results[1]).toMatchObject({ line: 2, cpLength: 3 });
  });

  it('末尾 LF 不再额外产生记录', async () => {
    const { state } = await scanAll('abc\n', '.*');
    expect(state.stats.recordsConfirmed).toBe(1);
    expect(state.lineNumber).toBe(2);
  });

  it('最后无 LF 的余段仍是末条记录', async () => {
    const { state } = await scanAll('a\nbb', '.*');
    expect(state.stats.recordsConfirmed).toBe(2);
    expect(state.results[1].cpLength).toBe(2);
  });

  it('仅有 LF 的文件是单条空记录；空文件为零条记录', async () => {
    const onlyLf = await scanAll('\n', '.*');
    expect(onlyLf.state.stats.recordsConfirmed).toBe(1);
    const empty = await scanAll('', '.*');
    expect(empty.state.stats.recordsConfirmed).toBe(0);
  });

  it('源字节半开范围不含分隔 LF', async () => {
    const { state } = await scanAll('ab\ncd', '.*');
    expect(state.results[0]).toMatchObject({ byteStart: 0, byteEnd: 2 });
    expect(state.results[1]).toMatchObject({ byteStart: 3, byteEnd: 5 });
  });
});

describe('整串匹配语义（非词法、非子串）', () => {
  it('a+b 对 aaaab 匹配、对 aaaa 不匹配、对 aaaac 不匹配', async () => {
    const hit = await scanAll('aaaab', 'a+b');
    expect(hit.state.stats.matches).toBe(1);
    const miss = await scanAll('aaaa', 'a+b');
    expect(miss.state.stats.matches).toBe(0);
    const missC = await scanAll('aaaac', 'a+b');
    expect(missC.state.stats.matches).toBe(0);
  });

  it('不做子串查找：aba 中的 ab 不算整串匹配', async () => {
    const { state } = await scanAll('aba', 'ab');
    expect(state.stats.matches).toBe(0);
  });
});

describe('分块位置不改变任何结果', () => {
  const text = '😀ab\n😀😀\r\n\nx😀y\nfoo';
  it('line 策略：遍历块大小与命中/拒绝结论完全一致', async () => {
    const baseline = await scanAll(text, '.*', { strategy: 'line' }, 4096);
    for (const cs of [1, 2, 3, 4, 5, 7, 11, 4096]) {
      const r = await scanAll(text, '.*', { strategy: 'line' }, cs);
      expect(r.state.stats.recordsConfirmed).toBe(baseline.state.stats.recordsConfirmed);
      expect(r.state.results).toEqual(baseline.state.results);
    }
  });

  it('carry 策略：与 line 结论一致，且块大小无关', async () => {
    const pattern = '[a-z😀]+';
    const base = await scanAll(text, pattern, { strategy: 'line', engine: 'nfa' }, 4096);
    for (const cs of [1, 2, 3, 4, 5, 8, 13, 4096]) {
      const r = await scanAll(text, pattern, { strategy: 'carry', engine: 'nfa' }, cs);
      expect(r.state.stats.recordsConfirmed).toBe(base.state.stats.recordsConfirmed);
      expect(r.state.results.map((x) => [x.line, x.verdict])).toEqual(
        base.state.results.map((x) => [x.line, x.verdict]),
      );
    }
  });

  it('点号把被切成多块的多字节字符仍当且仅当一个码点', async () => {
    const emojiText = '😀\n😎😎';
    for (const cs of [1, 2, 3]) {
      const r = await scanAll(emojiText, '.+', { strategy: 'line' }, cs);
      expect(r.state.stats.matches).toBe(2);
      expect(r.state.results.map((x) => x.cpLength)).toEqual([1, 2]);
    }
  });
});

describe('非法 UTF-8 中止扫描', () => {
  it('定位到源字节、保留已确认记录、未扫描区间独立', async () => {
    const src = new MemoryByteSource('bad.bin', new Uint8Array([0x6f, 0x6b, 0x0a, 0xff, 0x6f, 0x6b]));
    const c = compiledOrThrow('.*');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ chunkSize: 2 }));
    while (await advanceScan(state, src, c)) {
      /* 推进 */
    }
    expect(state.error).not.toBeNull();
    const summary = summarizeScan(state, src.size);
    expect(summary.complete).toBe(false);
    expect(summary.allReject).toBeNull();
    expect(summary.error?.offset).toBe(3);
    expect(summary.confirmedByteEnd).toBe(3); // 已确认 'ok\n'
    expect(summary.unscannedStart).toBe(3);
  });
});

describe('两类长行的执行与内存对照', () => {
  const N = 4000;
  const longA = 'a'.repeat(N) + 'b';
  const longC = 'a'.repeat(N) + 'c';

  async function scanOne(text: string, strategy: 'line' | 'carry', engine: 'backtrack' | 'nfa') {
    const src = await sourceOf(text);
    const c = compiledOrThrow('a+b');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ strategy, engine, chunkSize: 64 }));
    while (await advanceScan(state, src, c)) {
      /* 推进 */
    }
    return state;
  }

  it('line：峰值记录缓冲随最长记录增长，工作集中在行尾', async () => {
    const s = await scanOne(longA, 'line', 'nfa');
    expect(s.stats.recordsConfirmed).toBe(1);
    expect(s.stats.peakBufferedChars).toBe(N + 1);
    expect(s.stats.workIncremental).toBe(0);
    expect(s.stats.workAtLineEnd).toBeGreaterThan(0);
    const hit = s.results[0];
    expect(hit.verdict).toBe('match');
  });

  it('carry：峰值记录缓冲约等于预览上限，工作随块推进、行尾几乎为零', async () => {
    const s = await scanOne(longA, 'carry', 'nfa');
    expect(s.stats.recordsConfirmed).toBe(1);
    expect(s.stats.peakBufferedChars).toBeLessThanOrEqual(DEFAULT_SCAN_OPTIONS.previewChars);
    expect(s.stats.peakBufferedBytes).toBe(0);
    expect(s.stats.workIncremental).toBeGreaterThan(0);
    expect(s.stats.workAtLineEnd).toBeLessThan(20); // 只剩收尾闭包检查
    expect(s.results[0].verdict).toBe('match');
  });

  it('两路都到记录边界才确认：以 c 结束的相似长行为不匹配', async () => {
    for (const strategy of ['line', 'carry'] as const) {
      const s = await scanOne(longC, strategy, 'nfa');
      expect(s.stats.recordsConfirmed).toBe(1);
      expect(s.stats.matches).toBe(0);
    }
  });

  it('回溯机不支持 carry，退化为 line', () => {
    expect(effectiveStrategy(opts({ strategy: 'carry', engine: 'backtrack' }))).toBe('line');
    expect(effectiveStrategy(opts({ strategy: 'carry', engine: 'nfa' }))).toBe('carry');
  });
});

describe('暂停/恢复绑定来源身份', () => {
  it('暂停后从快照恢复继续扫描，结果与不中断一致', async () => {
    const text = 'aaaab\naaaac\n😀\nfoo\n';
    const src = await sourceOf(text);
    const c = compiledOrThrow('.*');
    const identity = await computeIdentity(src);

    const full = createScanState(identity, opts({ chunkSize: 3 }));
    while (await advanceScan(full, src, c)) {
      /* 推进 */
    }

    const state = createScanState(identity, opts({ chunkSize: 3 }));
    await advanceScan(state, src, c); // 只推进一块
    const paused = pauseScan(state, identity);
    const resumed = resumeScan(paused);
    while (await advanceScan(resumed, src, c)) {
      /* 继续 */
    }
    expect(resumed.stats.recordsConfirmed).toBe(full.stats.recordsConfirmed);
    expect(resumed.results).toEqual(full.results);
  });

  it('carry 策略暂停后完整还原活跃状态', async () => {
    const text = '😀😀x\nyyy\n';
    const src = await sourceOf(text);
    const c = compiledOrThrow('[😀a-z]+');
    const identity = await computeIdentity(src);

    const full = createScanState(identity, opts({ strategy: 'carry', engine: 'nfa', chunkSize: 2 }));
    while (await advanceScan(full, src, c)) {
      /* 推进 */
    }
    const state = createScanState(identity, opts({ strategy: 'carry', engine: 'nfa', chunkSize: 2 }));
    // 推进到记录中部暂停（此时解码尾与活跃集合都有内容）
    await advanceScan(state, src, c);
    await advanceScan(state, src, c);
    const resumed = resumeScan(pauseScan(state, identity));
    while (await advanceScan(resumed, src, c)) {
      /* 继续 */
    }
    expect(resumed.results.map((r) => [r.line, r.verdict])).toEqual(full.results.map((r) => [r.line, r.verdict]));
  });
});

describe('取消与未扫描范围', () => {
  it('取消保留已确认范围，未扫描区间不参与全部不匹配结论', async () => {
    const src = await sourceOf('ok\nbad\nmore\n');
    const c = compiledOrThrow('ok');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ chunkSize: 3 }));
    await advanceScan(state, src, c);
    await advanceScan(state, src, c);
    cancelScan(state);
    const summary = summarizeScan(state, src.size);
    expect(summary.complete).toBe(false);
    expect(summary.allReject).toBeNull();
    expect(summary.confirmedByteEnd).toBeGreaterThan(0);
    expect(summary.unscannedStart).toBe(summary.confirmedByteEnd);
    expect(summary.confirmedByteEnd).toBeLessThan(src.size);
  });
});

describe('命中原文按字节范围重读', () => {
  it('窗口解码与扫描记录一致，且不依赖常驻正文', async () => {
    const src = await sourceOf('hello\n😀world\nbye');
    const c = compiledOrThrow('😀.*');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ chunkSize: 4 }));
    while (await advanceScan(state, src, c)) {
      /* 推进 */
    }
    expect(state.results).toHaveLength(1);
    const hit = state.results[0];
    const win = await readRecordWindow(src, hit.byteStart, hit.byteEnd);
    expect(win.error).toBeNull();
    expect(win.text).toBe('😀world');
    expect(hit.verdict).toBe('match');
  });
});

describe('待定原因', () => {
  it('分块切开字符时说明待补字节', async () => {
    const src = new MemoryByteSource('e.txt', utf8Encode('😀'));
    const c = compiledOrThrow('.');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ chunkSize: 2 }));
    await advanceScan(state, src, c);
    expect(state.decodeTail.bytes.length).toBe(2);
    expect(pendingReason(state)).toContain('待补字节');
  });

  it('记录未遇 LF 前不确认：即使自动机此刻已可接受也不提前给结论', async () => {
    // 'ab' 已被 .* 接受，但记录还没结束（后面还有 'c'），可能追加码点；确认数必须仍为 0。
    const src = await sourceOf('abc');
    const c = compiledOrThrow('.*');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ chunkSize: 1, strategy: 'carry', engine: 'nfa' }));
    await advanceScan(state, src, c); // 读到 'a'
    expect(state.stats.recordsConfirmed).toBe(0);
    expect(state.stats.matches).toBe(0);
    expect(pendingReason(state)).toContain('尚未遇到 LF');
    await advanceScan(state, src, c); // 读到 'b'，仍未遇 LF，也未到文件末尾
    expect(state.stats.recordsConfirmed).toBe(0);
    expect(state.finished).toBe(false);
  });
});

describe('记录缓冲不把拒绝正文常驻', () => {
  it('结果表只收录命中，拒绝仅计数', async () => {
    const lines = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 'aa' : 'bb')).join('\n');
    const { state } = await scanAll(lines, 'a+', { maxResults: 1000 });
    expect(state.stats.recordsConfirmed).toBe(200);
    expect(state.results.every((r) => r.verdict === 'match')).toBe(true);
    expect(state.stats.rejects).toBe(100);
    expect(state.results).toHaveLength(100);
  });

  it('超过 maxResults 的命中只累计计数', async () => {
    const lines = Array.from({ length: 10 }, () => 'aa').join('\n');
    const { state } = await scanAll(lines, 'a+', { maxResults: 3 });
    expect(state.results).toHaveLength(3);
    expect(state.stats.droppedMatches).toBe(7);
  });
});

describe('processScanChunk 纯计算可复现', () => {
  it('逐块喂入与一次性喂入结果一致', async () => {
    const src = await sourceOf('a\nb\nc');
    const c = compiledOrThrow('.*');
    const identity = await computeIdentity(src);
    const one = createScanState(identity, opts());
    const bytes = await src.read(0, src.size);
    processScanChunk(one, bytes, 0, c);
    finalizeScan(one, c);
    const many = createScanState(identity, opts({ chunkSize: 1 }));
    while (await advanceScan(many, src, c)) {
      /* 推进 */
    }
    expect(one.results).toEqual(many.results);
  });
});

describe('预算耗尽不被误报为全部不匹配', () => {
  it('有记录因预算未定性时 allReject 为 null 且说明原因', async () => {
    // 用极小展开预算让长记录的匹配中止于 budget。
    const text = 'a'.repeat(5000);
    const src = await sourceOf(text);
    const c = compiledOrThrow('a+b');
    const identity = await computeIdentity(src);
    const state = createScanState(identity, opts({ budget: { maxEvents: 1, maxExpansions: 10 }, chunkSize: 4096 }));
    while (await advanceScan(state, src, c)) {
      /* 推进 */
    }
    expect(state.stats.budget).toBe(1);
    expect(state.stats.matches).toBe(0);
    const summary = summarizeScan(state, src.size);
    expect(summary.complete).toBe(true);
    // 完整扫描但存在预算未定性的记录：不能断言 allReject，用 false 表达“未证实全部不匹配”。
    expect(summary.allReject).toBe(false);
    expect(summary.note).toContain('预算耗尽');
    expect(summary.note).toContain('不能断言');
  });
});
