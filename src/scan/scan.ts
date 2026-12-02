// 记录级流式扫描：把可重读的 UTF-8 文件按块读入，逐记录做基础表达式的整串匹配。
//
// 边界语义（严格按需求）：
//   - 只用 LF(0x0A) 分记录，LF 不进入被匹配文本；
//   - CR(0x0D) 是普通内容，保留在记录里；
//   - 前导 LF 形成一条空记录；末尾 LF 不再额外产生记录；
//   - 文件最后没有 LF 的余段仍是最后一条记录；
//   - 记录边界只在 LF（或文件真正结束）处确认，绝不把“尚可补字符”的前缀当作最终成功。
//
// 两种记录处理策略：
//   - line  ：缓存整条当前记录，遇行尾再一次性整串匹配。实现简单、可复用完整输入执行，
//             但内存随最长记录增长，且行尾集中计算。
//   - carry ：让 Thompson 自动机的活跃配置随块推进（只保留解码尾、偏移与定长预览）。
//             记录缓冲近似常数，行尾只做接受态检查；暂停时完整还原活跃集合。
//             carry 只对 NFA 模拟机成立；对回溯机会退化为 line（回溯机需要完整输入回退）。
//
// 无论哪种策略，草稿记录在遇到 LF / EOF 前都不产生结论。

import { runMatch, SCAN_OPTIONS, type CompiledRegex } from '../engine/index';
import type { EngineKind, MatchBudget, Nfa } from '../engine/types';
import { DEFAULT_BUDGET } from '../engine/types';
import type { SourceIdentity, ByteSource } from './source';
import { Utf8Incremental, decodeUtf8, type DecodeError, type DecodeSink, type Utf8Tail } from './utf8';

export type ScanStrategy = 'line' | 'carry';

export interface ScanOptions {
  engine: EngineKind;
  strategy: ScanStrategy;
  /** 每次最多读入的原始字节数（分块边界可落在任意位置，包括多字节字符内部）。 */
  chunkSize: number;
  /** 每条记录保留的定长预览码点数；命中原文始终按字节范围重读，不依赖常驻正文。 */
  previewChars: number;
  budget: MatchBudget;
  /** 结果表最多保留多少条命中（防止大文件撑爆内存）；超出后只累计计数。 */
  maxResults: number;
}

export const DEFAULT_SCAN_OPTIONS: ScanOptions = {
  engine: 'backtrack',
  strategy: 'line',
  chunkSize: 4096,
  previewChars: 32,
  budget: { maxEvents: 20000, maxExpansions: 200000 },
  maxResults: 2000,
};

/** 实际生效的策略：carry 仅对 NFA 成立，回溯机退化为 line。 */
export function effectiveStrategy(options: ScanOptions): ScanStrategy {
  return options.strategy === 'carry' && options.engine === 'nfa' ? 'carry' : 'line';
}

export type RecordVerdict = 'match' | 'reject' | 'budget';

export interface RecordResult {
  /** 1 起算的记录行号。 */
  line: number;
  /** 记录正文的源字节半开范围 [byteStart, byteEnd)，不含分隔 LF。 */
  byteStart: number;
  byteEnd: number;
  /** 记录正文的码点长度。 */
  cpLength: number;
  verdict: RecordVerdict;
  /** 定长预览（前 previewChars 个码点），仅供列表显示；正文按需重读。 */
  preview: string;
}

export interface ScanStats {
  /** 已确认记录数。 */
  recordsConfirmed: number;
  matches: number;
  rejects: number;
  /** 执行预算耗尽、无法给出布尔结论的记录数。 */
  budget: number;
  codepoints: number;
  /** 峰值记录缓冲（码点数）；line 随最长记录增长，carry 约等于预览上限。 */
  peakBufferedChars: number;
  /** 峰值记录缓冲（UTF-8 字节数）；carry 只保留预览，近似为 0。 */
  peakBufferedBytes: number;
  /** 行尾集中执行的工作量（展开次数）。line 策略全部记在这里。 */
  workAtLineEnd: number;
  /** 随块推进、在行尾之外完成的工作量。carry 策略的自动机推进记在这里。 */
  workIncremental: number;
  /** 工作总量。 */
  workTotal: number;
  /** 因超过 maxResults 而未列入结果表的命中数。 */
  droppedMatches: number;
}

interface PendingLine {
  /** 当前草稿记录的起始源字节偏移（首字符字节起点；空记录等于其 LF 偏移）。 */
  byteStart: number;
  /** 已解码的码点数。 */
  cpLength: number;
  /** 定长预览。 */
  preview: string;
  /** line 策略：整条当前记录的文本缓冲；carry 策略下恒为空。 */
  text: string[];
  /** line 策略已累计的正文 UTF-8 字节数。 */
  byteLength: number;
}

/** carry 策略中随块推进的自动机状态。 */
interface CarryState {
  /** 当前记录内已完成 ε 闭包的活跃状态集合。 */
  active: number[];
  /** 当前记录已消费的码点数。 */
  pos: number;
  /** 是否已求过初始闭包（用于区分空记录与尚未开始）。 */
  seeded: boolean;
  /** 记录内是否已无可达状态。 */
  dead: boolean;
}

export interface ScanState {
  options: ScanOptions;
  effective: ScanStrategy;
  /** 下一个待读的源字节偏移。 */
  nextOffset: number;
  /** 已确认记录（含末尾 LF）的源字节上界；未扫描区间从它开始。 */
  confirmedByteEnd: number;
  /** 解码器尚未构成完整字符的尾字节。 */
  decodeTail: Utf8Tail;
  /** 下一条记录的行号（1 起算）。 */
  lineNumber: number;
  pending: PendingLine;
  /** carry 策略的自动机状态；line 策略为 null。 */
  carry: CarryState | null;
  /** 草稿记录是否已开始（已消费过字节，含空记录的分隔符）。 */
  hasPending: boolean;
  results: RecordResult[];
  stats: ScanStats;
  /** 解码失败：已定位到源字节，扫描中止，已确认结果保留。 */
  error: DecodeError | null;
  /** 是否到达文件末尾（正常或出错）。 */
  finished: boolean;
  /** 是否被用户取消：已确认范围保留，未扫描区间独立标示。 */
  cancelled: boolean;
}

function emptyStats(): ScanStats {
  return {
    recordsConfirmed: 0,
    matches: 0,
    rejects: 0,
    budget: 0,
    codepoints: 0,
    peakBufferedChars: 0,
    peakBufferedBytes: 0,
    workAtLineEnd: 0,
    workIncremental: 0,
    workTotal: 0,
    droppedMatches: 0,
  };
}

function emptyPending(byteStart: number): PendingLine {
  return { byteStart, cpLength: 0, preview: '', text: [], byteLength: 0 };
}

export function createScanState(identity: SourceIdentity, options: ScanOptions): ScanState {
  const effective = effectiveStrategy(options);
  return {
    options,
    effective,
    nextOffset: 0,
    confirmedByteEnd: 0,
    decodeTail: { bytes: [], startOffset: 0 },
    lineNumber: 1,
    pending: emptyPending(0),
    carry: effective === 'carry' ? { active: [], pos: 0, seeded: false, dead: false } : null,
    hasPending: false,
    results: [],
    stats: emptyStats(),
    error: null,
    finished: identity.size === 0,
    cancelled: false,
  };
}

/** 记录开始：重置草稿与（carry 的）自动机配置。 */
function startRecord(state: ScanState, byteStart: number): void {
  state.pending = emptyPending(byteStart);
  state.hasPending = true;
  if (state.carry) state.carry = { active: [], pos: 0, seeded: false, dead: false };
}

/** 零长 ε 闭包（无事件、计工作量），返回去重后的状态集合。 */
function closure(nfa: Nfa, seeds: Set<number>, work: { n: number }): Set<number> {
  const out = new Set(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const s = queue.shift()!;
    work.n += 1;
    for (const edge of nfa.states[s].transitions) {
      if (edge.guard !== null) continue;
      if (!out.has(edge.to)) {
        out.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return out;
}

/** carry 推进一个码点：消费边 -> 新集合 -> ε 闭包。 */
function carryStep(nfa: Nfa, carry: CarryState, cp: number, work: { n: number }): void {
  if (carry.dead) return;
  if (!carry.seeded) {
    carry.active = [...closure(nfa, new Set([nfa.start]), work)];
    carry.seeded = true;
  }
  const next = new Set<number>();
  for (const s of carry.active) {
    work.n += 1;
    for (const edge of nfa.states[s].transitions) {
      if (edge.guard === null) continue;
      if (edge.guard.test(cp) && !next.has(edge.to)) next.add(edge.to);
    }
  }
  carry.pos += 1;
  if (next.size === 0) {
    carry.dead = true;
    carry.active = [];
    return;
  }
  carry.active = [...closure(nfa, next, work)];
}

/** carry 记录收尾的结论：接受态是否在闭合后的活跃集合中（空记录需先求初始闭包）。 */
function carryVerdict(nfa: Nfa, carry: CarryState, work: { n: number }): boolean {
  let active = carry.active;
  if (!carry.seeded) {
    active = [...closure(nfa, new Set([nfa.start]), work)];
    carry.seeded = true;
  }
  if (carry.dead) return false;
  return active.includes(nfa.accept);
}

function updatePeak(state: ScanState): void {
  const p = state.pending;
  const chars = state.carry ? p.preview.length : p.cpLength;
  const bytes = state.carry ? 0 : p.byteLength;
  if (chars > state.stats.peakBufferedChars) state.stats.peakBufferedChars = chars;
  if (bytes > state.stats.peakBufferedBytes) state.stats.peakBufferedBytes = bytes;
}

function pushPreview(pending: PendingLine, cp: number, max: number): void {
  if (pending.preview.length < max) pending.preview += String.fromCodePoint(cp);
}

function finishRecord(state: ScanState, contentEnd: number, hasLf: boolean, compiled: CompiledRegex): void {
  const p = state.pending;
  const nfa = compiled.nfa;
  let verdict: RecordVerdict;
  if (state.carry) {
    const work = { n: 0 };
    const matched = carryVerdict(nfa, state.carry, work);
    state.stats.workAtLineEnd += work.n;
    state.stats.workTotal += work.n;
    verdict = matched ? 'match' : 'reject';
  } else {
    const text = p.text.join('');
    const r = runMatch(compiled, text, state.options.engine, state.options.budget, SCAN_OPTIONS);
    state.stats.workAtLineEnd += r.expansions;
    state.stats.workTotal += r.expansions;
    verdict = r.verdict === 'budget' ? 'budget' : r.verdict === 'match' ? 'match' : 'reject';
  }

  if (verdict === 'match') state.stats.matches += 1;
  else if (verdict === 'budget') state.stats.budget += 1;
  else state.stats.rejects += 1;

  if (verdict !== 'reject' && state.results.length < state.options.maxResults) {
    state.results.push({
      line: state.lineNumber,
      byteStart: p.byteStart,
      byteEnd: contentEnd,
      cpLength: p.cpLength,
      verdict,
      preview: p.preview,
    });
  } else if (verdict === 'match') {
    state.stats.droppedMatches += 1;
  }

  state.stats.recordsConfirmed += 1;
  state.lineNumber += 1;
  state.confirmedByteEnd = hasLf ? contentEnd + 1 : contentEnd;
  state.hasPending = false;
  state.pending = emptyPending(state.confirmedByteEnd);
  if (state.carry) state.carry = { active: [], pos: 0, seeded: false, dead: false };
}

/**
 * 处理一块原始字节（base 为该块首字节的绝对偏移）。
 * 纯计算、无 IO：便于用任意分块方式测试“分块位置不改变结果”。
 */
export function processScanChunk(state: ScanState, bytes: Uint8Array, base: number, compiled: CompiledRegex): void {
  if (state.finished || state.error || state.cancelled) return;
  const nfa = compiled.nfa;
  const opts = state.options;
  const carryActive = state.carry !== null;

  const sink: DecodeSink = {
    char: (cp, byteStart, byteEnd) => {
      if (!state.hasPending) startRecord(state, byteStart);
      const p = state.pending;
      p.cpLength += 1;
      p.byteLength += byteEnd - byteStart;
      state.stats.codepoints += 1;
      pushPreview(p, cp, opts.previewChars);
      if (carryActive) {
        const work = { n: 0 };
        carryStep(nfa, state.carry!, cp, work);
        state.stats.workIncremental += work.n;
        state.stats.workTotal += work.n;
      } else {
        p.text.push(String.fromCodePoint(cp));
      }
      updatePeak(state);
    },
    lineFeed: (lfOffset) => {
      if (!state.hasPending) startRecord(state, lfOffset); // 前导 LF：形成一条空记录
      finishRecord(state, lfOffset, true, compiled);
    },
  };

  const dec = new Utf8Incremental(state.decodeTail);
  const res = dec.feed(bytes, base, sink);
  state.decodeTail = dec.tail();
  state.nextOffset = base + bytes.length;
  if (res.error) {
    state.error = res.error;
    state.finished = true;
  }
}

/** 读入并处理下一块；返回是否仍有后续（false 表示到 EOF / 出错 / 取消）。 */
export async function advanceScan(state: ScanState, source: ByteSource, compiled: CompiledRegex): Promise<boolean> {
  if (state.finished || state.error || state.cancelled) return false;
  const remaining = source.size - state.nextOffset;
  if (remaining <= 0) {
    finalizeScan(state, compiled);
    return false;
  }
  const len = Math.min(state.options.chunkSize, remaining);
  const bytes = await source.read(state.nextOffset, len);
  processScanChunk(state, bytes, state.nextOffset, compiled);
  if (state.error) return false;
  if (state.nextOffset >= source.size) {
    finalizeScan(state, compiled);
    return false;
  }
  return true;
}

/** 到达文件末尾：校验解码尾，并把没有 LF 的余段当作最后一条记录处理。 */
export function finalizeScan(state: ScanState, compiled: CompiledRegex): void {
  if (state.finished || state.error) return;
  const dec = new Utf8Incremental(state.decodeTail);
  const tailErr = dec.finish();
  if (tailErr) {
    state.error = tailErr;
    state.finished = true;
    return;
  }
  if (state.hasPending) finishRecord(state, state.nextOffset, false, compiled);
  state.finished = true;
}

/** 用户取消：保留已确认范围，草稿记录（未遇行尾）不计入确认。 */
export function cancelScan(state: ScanState): void {
  if (state.cancelled || state.finished) return;
  state.cancelled = true;
  state.hasPending = false;
}

export interface ScanSummary {
  /** 已扫描（已确认）字节上界。 */
  confirmedByteEnd: number;
  /** 未扫描范围起点，独立标示、不参与结论。 */
  unscannedStart: number;
  fileSize: number;
  complete: boolean;
  /** 仅在完整扫描且无错误/取消时给出“所有记录都不匹配”的全局结论；否则为 null。 */
  allReject: boolean | null;
  note: string;
  error: DecodeError | null;
}

export function summarizeScan(state: ScanState, fileSize: number): ScanSummary {
  const complete = state.finished && !state.error && !state.cancelled;
  const confirmedByteEnd = state.confirmedByteEnd;
  // “全部不匹配”只在完整扫描、且没有任何记录因预算未定性时才成立。
  const decisiveAllReject = complete && state.stats.matches === 0 && state.stats.budget === 0;
  const allReject = complete ? decisiveAllReject : null;
  let note: string;
  if (state.error) {
    note = `解码在源字节 ${state.error.offset} 处失败：${state.error.reason}；已确认 [0, ${confirmedByteEnd}) 字节，未扫描区间独立标示，不参与任何结论。`;
  } else if (state.cancelled) {
    note = `已取消：仅确认 [0, ${confirmedByteEnd}) 字节，剩余 [${confirmedByteEnd}, ${fileSize}) 未扫描，不参与“全部不匹配”的结论。`;
  } else if (complete) {
    if (state.stats.matches > 0) {
      note = `已完整扫描 ${fileSize} 字节：命中 ${state.stats.matches} 条记录。`;
    } else if (state.stats.budget > 0) {
      note = `已完整扫描 ${fileSize} 字节：未发现命中，但有 ${state.stats.budget} 条记录因执行预算耗尽未定性，不能断言“全部不匹配”。`;
    } else {
      note = `已完整扫描 ${fileSize} 字节：所有记录均不匹配。`;
    }
  } else {
    note = `扫描进行中：已确认 [0, ${confirmedByteEnd}) 字节，剩余 [${confirmedByteEnd}, ${fileSize}) 未扫描。`;
  }
  return {
    confirmedByteEnd,
    unscannedStart: confirmedByteEnd,
    fileSize,
    complete,
    allReject,
    note,
    error: state.error,
  };
}

/** 当前草稿记录为何尚未定性（UI 展示用）。 */
export function pendingReason(state: ScanState): string {
  if (state.error) return '解码已中止，草稿记录不会定性。';
  if (state.finished) return '文件已结束，无待定记录。';
  if (state.cancelled) return '已取消扫描，草稿记录不计入确认。';
  if (state.decodeTail.bytes.length > 0) {
    return `当前记录末尾有 ${state.decodeTail.bytes.length} 个待补字节的多字节序列；分块可能正好切开一个字符，需等下一块或文件结束才能确认。`;
  }
  if (!state.hasPending) return '位于记录边界，尚未开始新记录。';
  return '当前记录尚未遇到 LF；记录边界未确认，不提前给出结论（可能还会追加码点）。';
}

/** 按源字节半开范围重读命中原文（点击结果时才调用）。 */
export async function readRecordWindow(
  source: ByteSource,
  byteStart: number,
  byteEnd: number,
  limit = 4096,
): Promise<{ text: string; truncated: boolean; error: DecodeError | null }> {
  const length = Math.min(byteEnd - byteStart, limit);
  const bytes = await source.read(byteStart, length);
  const r = decodeUtf8(bytes, byteStart);
  if ('error' in r) return { text: '', truncated: byteEnd - byteStart > length, error: r.error };
  return { text: r.text, truncated: byteEnd - byteStart > length, error: null };
}

/** 暂停快照：绑定来源身份 + 下一字节偏移 + 解码尾 + 当前未结束记录 + 活跃配置。 */
export interface PausedScan {
  identity: SourceIdentity;
  options: ScanOptions;
  nextOffset: number;
  confirmedByteEnd: number;
  decodeTail: Utf8Tail;
  lineNumber: number;
  pending: PendingLine;
  carry: CarryState | null;
  hasPending: boolean;
  results: RecordResult[];
  stats: ScanStats;
  cancelled: boolean;
}

export function pauseScan(state: ScanState, identity: SourceIdentity): PausedScan {
  return {
    identity: { ...identity },
    options: { ...state.options, budget: { ...state.options.budget } },
    nextOffset: state.nextOffset,
    confirmedByteEnd: state.confirmedByteEnd,
    decodeTail: { bytes: [...state.decodeTail.bytes], startOffset: state.decodeTail.startOffset },
    lineNumber: state.lineNumber,
    pending: { ...state.pending, text: [...state.pending.text] },
    carry: state.carry ? { ...state.carry, active: [...state.carry.active] } : null,
    hasPending: state.hasPending,
    results: state.results.map((r) => ({ ...r })),
    stats: { ...state.stats },
    cancelled: state.cancelled,
  };
}

export function resumeScan(paused: PausedScan): ScanState {
  return {
    options: { ...paused.options, budget: { ...paused.options.budget } },
    effective: effectiveStrategy(paused.options),
    nextOffset: paused.nextOffset,
    confirmedByteEnd: paused.confirmedByteEnd,
    decodeTail: { bytes: [...paused.decodeTail.bytes], startOffset: paused.decodeTail.startOffset },
    lineNumber: paused.lineNumber,
    pending: { ...paused.pending, text: [...paused.pending.text] },
    carry: paused.carry ? { ...paused.carry, active: [...paused.carry.active] } : null,
    hasPending: paused.hasPending,
    results: paused.results.map((r) => ({ ...r })),
    stats: { ...paused.stats },
    error: null,
    finished: false,
    cancelled: paused.cancelled,
  };
}

export { DEFAULT_BUDGET };
