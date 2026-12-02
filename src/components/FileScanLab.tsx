// 文件流扫描实验台：把可重读的 UTF-8 文件按块读入，逐记录（LF 分隔）做基础表达式的整串匹配。
// 页面可以：选文件、调块大小、开始/推进一块/暂停/取消/继续扫描；
// 看当前草稿记录仍待定的原因、已确认与未扫描范围；点击命中按源字节范围重读原文窗口；
// 并对“长 a 串 + b / + c”两行比较两种策略的峰值记录缓冲与行尾执行工作。

import { useEffect, useMemo, useRef, useState } from 'react';
import { compile } from '../engine/index';
import type { EngineKind } from '../engine/types';
import { DEFAULT_BUDGET } from '../engine/types';
import {
  checkSource,
  deleteScanSession,
  listScanSessions,
  newId,
  saveScanSession,
  type SavedScanSession,
} from '../db';
import {
  advanceScan,
  cancelScan,
  createScanState,
  DEFAULT_SCAN_OPTIONS,
  effectiveStrategy,
  pauseScan,
  pendingReason,
  readRecordWindow,
  resumeScan,
  summarizeScan,
  type RecordResult,
  type ScanOptions,
  type ScanState,
  type ScanStrategy,
} from '../scan/scan';
import {
  computeIdentity,
  FileByteSource,
  type ByteSource,
  type SourceIdentity,
} from '../scan/source';
import { decodeUtf8 } from '../scan/utf8';

interface Props {
  pattern: string;
  onPatternChange: (pattern: string) => void;
  /** 测试/嵌入用：预置字节来源，省去真实文件选择。 */
  initialSource?: ByteSource;
}

type RunPhase = 'idle' | 'paused' | 'complete' | 'error' | 'cancelled';

interface WindowView {
  line: number;
  text: string;
  truncated: boolean;
  error: string | null;
}

const MAX_STEPS = 200000;

export function FileScanLab({ pattern, onPatternChange, initialSource }: Props) {
  const [source, setSource] = useState<ByteSource | null>(initialSource ?? null);
  const [identity, setIdentity] = useState<SourceIdentity | null>(null);
  const [chunkSize, setChunkSize] = useState(DEFAULT_SCAN_OPTIONS.chunkSize);
  const [previewChars, setPreviewChars] = useState(DEFAULT_SCAN_OPTIONS.previewChars);
  const [strategy, setStrategy] = useState<ScanStrategy>('line');
  const [engine, setEngine] = useState<EngineKind>('backtrack');
  const [state, setState] = useState<ScanState | null>(null);
  const [phase, setPhase] = useState<RunPhase>('idle');
  const [working, setWorking] = useState(false);
  const [windowView, setWindowView] = useState<WindowView | null>(null);
  const [sessionName, setSessionName] = useState('扫描会话');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SavedScanSession[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const busy = useRef(false);

  const compiled = useMemo(() => compile(pattern), [pattern]);

  const refreshSessions = () => listScanSessions().then(setSessions).catch(() => undefined);
  useEffect(() => {
    refreshSessions();
  }, []);

  // 预置来源：计算一次身份即可开始。
  useEffect(() => {
    if (!initialSource) return;
    let alive = true;
    computeIdentity(initialSource).then((id) => {
      if (alive) setIdentity(id);
    });
    return () => {
      alive = false;
    };
  }, [initialSource]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const options: ScanOptions = useMemo(
    () => ({
      engine,
      strategy,
      chunkSize: Math.max(1, chunkSize),
      previewChars: Math.max(0, previewChars),
      budget: { ...DEFAULT_BUDGET, maxExpansions: 200000 },
      maxResults: DEFAULT_SCAN_OPTIONS.maxResults,
    }),
    [engine, strategy, chunkSize, previewChars],
  );

  const resetRun = () => {
    setState(null);
    setPhase('idle');
    setWindowView(null);
  };

  const handlePickFile = async (file: File) => {
    const src = new FileByteSource(file);
    const id = await computeIdentity(src);
    setSource(src);
    setIdentity(id);
    setSessionId(null);
    resetRun();
    setToast(`已载入「${id.name}」（${id.size} 字节，指纹 ${id.fingerprint}）`);
  };

  const startFresh = () => {
    if (!identity) return;
    setState(createScanState(identity, options));
    setPhase('idle');
    setWindowView(null);
  };

  const stepOnce = async () => {
    if (!source || !state || !compiled.ok || !compiled.compiled) return;
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    try {
      const more = await advanceScan(state, source, compiled.compiled);
      setState({ ...state });
      if (state.error) {
        setPhase('error');
      } else if (state.cancelled) {
        setPhase('cancelled');
      } else if (!more) {
        setPhase('complete');
      }
    } finally {
      busy.current = false;
      setWorking(false);
    }
  };

  const runToEnd = async () => {
    if (!source || !state || !compiled.ok || !compiled.compiled) return;
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    try {
      let more = true;
      let steps = 0;
      while (more && steps < MAX_STEPS) {
        more = await advanceScan(state, source, compiled.compiled);
        steps += 1;
        if (state.error) break;
      }
      setState({ ...state });
      setPhase(state.error ? 'error' : steps >= MAX_STEPS ? 'paused' : 'complete');
    } finally {
      busy.current = false;
      setWorking(false);
    }
  };

  const pause = () => {
    if (!state) return;
    setPhase('paused');
  };

  const cancel = () => {
    if (!state) return;
    cancelScan(state);
    setState({ ...state });
    setPhase('cancelled');
    setToast('已取消扫描：已确认范围保留，剩余区间不参与结论');
  };

  const handleLoadWindow = async (r: RecordResult) => {
    if (!source) return;
    const w = await readRecordWindow(source, r.byteStart, r.byteEnd);
    setWindowView({
      line: r.line,
      text: w.text,
      truncated: w.truncated,
      error: w.error ? `源字节 ${w.error.offset}：${w.error.reason}` : null,
    });
  };

  const handleSaveSession = async () => {
    if (!state || !identity) return;
    const now = Date.now();
    const paused = pauseScan(state, identity);
    const session: SavedScanSession = {
      id: sessionId ?? newId(),
      name: sessionName.trim() || '扫描会话',
      pattern,
      paused,
      createdAt: now,
      updatedAt: now,
    };
    await saveScanSession(session);
    setSessionId(session.id);
    await refreshSessions();
    setToast('扫描进度已保存：绑定来源身份、下一字节偏移、解码余尾与当前未结束记录');
  };

  const handleResumeSession = (s: SavedScanSession) => {
    if (!identity || !source) {
      setToast('请先重新选择来源文件，再核对身份后续跑');
      return;
    }
    const check = checkSource(s.paused.identity, identity);
    if (!check.ok) {
      setToast(`来源核对失败：${check.reason}`);
      return;
    }
    if (s.pattern !== pattern) onPatternChange(s.pattern);
    setSessionId(s.id);
    setSessionName(s.name);
    setState(resumeScan(s.paused));
    setPhase('paused');
    setWindowView(null);
    setToast(`已核对来源一致，从字节 ${s.paused.nextOffset} 续跑「${s.name}」`);
  };

  const handleDeleteSession = async (id: string) => {
    await deleteScanSession(id);
    if (sessionId === id) setSessionId(null);
    await refreshSessions();
  };

  const summary = state && identity ? summarizeScan(state, identity.size) : null;
  const eff = effectiveStrategy(options);
  const canStart = !!identity && compiled.ok;
  const terminal = phase === 'complete' || phase === 'error' || phase === 'cancelled';
  // 异步推进期间（runToEnd/stepOnce）暂时禁用操作，避免重入；不把它混入“暂停”状态。
  const locked = working;

  return (
    <section className="panel scan-lab">
      <h2>文件流扫描：逐记录整串匹配</h2>
      <p className="hint-text">
        文件按块读入，<b>只用 LF 分记录</b>（分隔符不进入被匹配文本，CR 按内容处理）；前导 LF 是空记录，末尾 LF 不额外多一条，
        最后无 LF 的余段仍是末条。记录边界未确认前不给出结论。
      </p>

      <div className="settings-row">
        <label>
          来源文件
          <button onClick={() => fileRef.current?.click()} disabled={locked}>
            选择可重读文件…
          </button>
          <input
            ref={fileRef}
            type="file"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handlePickFile(f);
              e.target.value = '';
            }}
          />
        </label>
        <label>
          表达式
          <input
            className="scan-pattern"
            value={pattern}
            spellCheck={false}
            onChange={(e) => onPatternChange(e.target.value)}
            aria-label="扫描用表达式"
          />
        </label>
      </div>

      {identity ? (
        <p className="hint-text">
          当前来源：<b>{identity.name}</b> · {identity.size} 字节 · 指纹 <code>{identity.fingerprint}</code>
          {compiled.ok ? null : <span className="error-text">　表达式有语法错误，无法扫描。</span>}
        </p>
      ) : (
        <p className="warn-text">尚未选择来源文件。选择后即可调块大小并开始扫描。</p>
      )}

      <div className="settings-row">
        <label>
          块大小（字节）
          <input
            type="number"
            min={1}
            value={chunkSize}
            disabled={locked}
            onChange={(e) => setChunkSize(Math.max(1, Number(e.target.value) || 1))}
          />
        </label>
        <label>
          预览码点数
          <input
            type="number"
            min={0}
            value={previewChars}
            disabled={locked}
            onChange={(e) => setPreviewChars(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          记录策略
          <select value={strategy} onChange={(e) => setStrategy(e.target.value as ScanStrategy)} disabled={locked}>
            <option value="line">整行缓存（行尾整串匹配）</option>
            <option value="carry">延续自动机（配置随块推进）</option>
          </select>
        </label>
        <label>
          引擎
          <select value={engine} onChange={(e) => setEngine(e.target.value as EngineKind)} disabled={locked}>
            <option value="backtrack">回溯机</option>
            <option value="nfa">Thompson 模拟机</option>
          </select>
        </label>
      </div>
      <p className="hint-text">
        实际生效策略：<b>{eff === 'carry' ? '延续自动机' : '整行缓存'}</b>
        {strategy === 'carry' && eff === 'line'
          ? '（回溯机需要完整输入才能回退，无法只靠活跃集合推进，已退化为整行缓存）'
          : ''}
        。
      </p>

      <div className="step-controls wrap">
        <button className="primary" onClick={startFresh} disabled={!canStart || locked}>
          {state ? '重新开始' : '开始扫描'}
        </button>
        <button onClick={stepOnce} disabled={!state || locked || terminal}>
          推进一块 ▶
        </button>
        <button onClick={runToEnd} disabled={!state || locked || terminal}>
          跑到结束 ⏩
        </button>
        <button onClick={pause} disabled={!state || terminal}>
          暂停
        </button>
        <button onClick={cancel} disabled={!state || terminal}>
          取消扫描
        </button>
      </div>

      {state && summary && (
        <>
          <div className={`verdict-badge ${summary.error ? 'reject' : summary.complete ? (summary.allReject ? 'reject' : summary.allReject === false ? 'match' : 'budget') : 'idle'}`}>
            {phase === 'complete' && summary.allReject
              ? '完整扫描：所有记录均不匹配'
              : phase === 'complete' && state.stats.budget > 0 && state.stats.matches === 0
                ? '完整扫描：存在预算耗尽记录，无最终结论'
                : phase === 'complete'
                  ? `完整扫描：命中 ${state.stats.matches} 条记录`
                  : phase === 'error'
                    ? '解码中止：未给出全局结论'
                    : phase === 'cancelled'
                      ? '已取消：仅保留已确认范围'
                      : phase === 'paused'
                        ? '已暂停：尚未给出全局结论'
                        : '扫描进行中：尚未给出全局结论'}
          </div>
          <p className={summary.error ? 'error-text' : 'hint-text'}>{summary.note}</p>

          <div className="range-bar" aria-label="已确认与未扫描范围">
            <div
              className="range-confirmed"
              style={{ width: `${pct(summary.confirmedByteEnd, summary.fileSize)}%` }}
              title={`已确认 [0, ${summary.confirmedByteEnd})`}
            />
            <div
              className="range-unscanned"
              style={{ width: `${pct(summary.unscannedStart, summary.fileSize)}%` }}
              title={`未扫描 [${summary.unscannedStart}, ${summary.fileSize})`}
            />
          </div>
          <p className="hint-text">
            已确认字节 [0, {summary.confirmedByteEnd}) · 未扫描 [ {summary.unscannedStart}, {summary.fileSize}) · 共 {summary.fileSize} 字节
            {summary.confirmedByteEnd < summary.fileSize ? '（未扫描区间独立标示，不参与结论）' : ''}
          </p>
        </>
      )}

      {state && (
        <div className="current-event scan-pending">
          <div className="event-headline">
            <b>草稿记录</b>
            <span>下一条行号 {state.lineNumber}</span>
            <span>下一字节偏移 {state.nextOffset}</span>
            <span>解码余尾 {state.decodeTail.bytes.length} 字节</span>
            {state.carry && <span>活跃状态 {state.carry.active.length}</span>}
          </div>
          <p>{pendingReason(state)}</p>
          {state.pending.cpLength > 0 && (
            <p className="hint-text">
              当前记录已解码 {state.pending.cpLength} 个码点，预览：
              <code>{state.pending.preview || '（空）'}</code>
            </p>
          )}
          {summary?.error && (
            <p className="error-text">
              解码错误：源字节 {summary.error.offset}（字节 {summary.error.byteOffset}，值 {summary.error.byte}）—— {summary.error.reason}。
              已定位到源字节立即中止，绝不以替代字符继续并声称原文匹配。
            </p>
          )}
        </div>
      )}

      {state && (
        <div className="metrics scan-metrics">
          <div><span>已确认记录</span><b>{state.stats.recordsConfirmed}</b></div>
          <div><span>命中 / 拒绝 / 预算</span><b>{state.stats.matches} / {state.stats.rejects} / {state.stats.budget}</b></div>
          <div><span>峰值记录缓冲(码点)</span><b>{state.stats.peakBufferedChars}</b></div>
          <div><span>峰值记录缓冲(字节)</span><b>{state.stats.peakBufferedBytes}</b></div>
          <div><span>行尾集中工作</span><b>{state.stats.workAtLineEnd}</b></div>
          <div><span>随块推进工作</span><b>{state.stats.workIncremental}</b></div>
        </div>
      )}

      {state && state.results.length > 0 && (
        <div className="scan-results">
          <h3>命中记录（点击按源字节范围重读原文窗口）</h3>
          <table className="bench-table">
            <thead>
              <tr>
                <th>行号</th>
                <th>码点长度</th>
                <th>源字节半开范围</th>
                <th>结论</th>
                <th>预览</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {state.results.map((r) => (
                <tr key={`${r.line}-${r.byteStart}`} className={windowView?.line === r.line ? 'current-row' : ''}>
                  <td className="num">{r.line}</td>
                  <td className="num">{r.cpLength}</td>
                  <td className="mono">[{r.byteStart}, {r.byteEnd})</td>
                  <td>
                    <span className={`verdict-badge ${r.verdict === 'match' ? 'match' : r.verdict === 'budget' ? 'budget' : 'reject'}`}>
                      {r.verdict === 'match' ? '匹配' : r.verdict === 'budget' ? '预算耗尽' : '不匹配'}
                    </span>
                  </td>
                  <td className="mono scan-preview">{r.preview || '（空）'}</td>
                  <td className="actions">
                    <button onClick={() => void handleLoadWindow(r)}>加载原文窗口</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {state.stats.droppedMatches > 0 && (
            <p className="warn-text">另有 {state.stats.droppedMatches} 条命中未列入表格（超过结果上限），正文均未常驻。</p>
          )}
          {windowView && (
            <div className="explain-box">
              <h3>
                原文窗口 · 行 {windowView.line}
                {windowView.truncated ? '（仅显示前 4096 字节）' : ''}
              </h3>
              {windowView.error ? (
                <p className="error-text">重读失败：{windowView.error}</p>
              ) : (
                <pre className="record-window">{windowView.text || '（空记录）'}</pre>
              )}
              <p className="hint-text">该窗口按记录源字节范围重新读取文件得到，不依赖扫描期常驻的正文。</p>
            </div>
          )}
        </div>
      )}

      <ScanSessionBar
        name={sessionName}
        onName={setSessionName}
        onSave={handleSaveSession}
        canSave={!!state && !!identity}
        sessions={sessions}
        onResume={handleResumeSession}
        onDelete={handleDeleteSession}
        currentId={sessionId}
      />

      <ScanBenchmark />

      {toast && <div className="toast">{toast}</div>}
    </section>
  );
}

function pct(v: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (v / total) * 100));
}

function ScanSessionBar({
  name,
  onName,
  onSave,
  canSave,
  sessions,
  onResume,
  onDelete,
  currentId,
}: {
  name: string;
  onName: (v: string) => void;
  onSave: () => void;
  canSave: boolean;
  sessions: SavedScanSession[];
  onResume: (s: SavedScanSession) => void;
  onDelete: (id: string) => void;
  currentId: string | null;
}) {
  return (
    <div className="explain-box scan-sessions">
      <h3>暂停进度 / 来源核对</h3>
      <div className="settings-row">
        <input className="name-input" value={name} onChange={(e) => onName(e.target.value)} aria-label="扫描会话名称" />
        <button className="primary" onClick={onSave} disabled={!canSave}>
          保存暂停进度
        </button>
      </div>
      <p className="hint-text">
        进度同时绑定源文件身份（名称/大小/修改时间/首尾指纹）、下一字节偏移、解码余尾与当前未结束记录。
        重开时先选择同一文件并核对身份；换了同名文件则拒绝续跑并要求重扫。
      </p>
      {sessions.length === 0 ? (
        <p className="hint-text">还没有保存的扫描会话。</p>
      ) : (
        <table className="saved-table">
          <thead>
            <tr><th>名称</th><th>表达式</th><th>来源</th><th>下次偏移</th><th>已确认</th><th></th></tr>
          </thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.id} className={s.id === currentId ? 'current-row' : ''}>
                <td>{s.name}</td>
                <td className="mono">{s.pattern}</td>
                <td className="mono">{s.paused.identity.name}</td>
                <td className="num">{s.paused.nextOffset}</td>
                <td className="num">{s.paused.stats.recordsConfirmed}</td>
                <td className="actions">
                  <button onClick={() => onResume(s)}>核对来源并续跑</button>
                  <button className="danger" onClick={() => onDelete(s.id)}>删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

interface BenchRow {
  label: string;
  strategy: ScanStrategy;
  line: string;
  records: number;
  match: boolean;
  peakChars: number;
  peakBytes: number;
  workAtLineEnd: number;
  workIncremental: number;
  workTotal: number;
}

/** 两策略 × 两条长行（大量 a 后接 b / 接 c）的对照基准。 */
function ScanBenchmark() {
  const [n, setN] = useState(20000);
  const [running, setRunning] = useState(false);
  const [rows, setRows] = useState<BenchRow[]>([]);
  const [note, setNote] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    setNote(null);
    try {
      const c = compile('a+b');
      if (!c.ok || !c.compiled) {
        setNote('表达式 a+b 无法编译');
        return;
      }
      const out: BenchRow[] = [];
      for (const ending of ['b', 'c'] as const) {
        const bytes = new Uint8Array(n + 1);
        bytes.fill(0x61, 0, n);
        bytes[n] = ending.charCodeAt(0);
        const real: ByteSource = {
          name: `long-a-${ending}.txt`,
          size: bytes.length,
          lastModified: 0,
          read: async (offset, length) => bytes.slice(offset, offset + length),
        };
        const identity = await computeIdentity(real);
        for (const strat of ['line', 'carry'] as const) {
          const state = createScanState(identity, {
            engine: 'nfa',
            strategy: strat,
            chunkSize: 256,
            previewChars: DEFAULT_SCAN_OPTIONS.previewChars,
            budget: { ...DEFAULT_BUDGET, maxExpansions: 5_000_000 },
            maxResults: 10,
          });
          let more = true;
          let guard = 0;
          while (more && guard < 1_000_000) {
            more = await advanceScan(state, real, c.compiled);
            guard += 1;
          }
          out.push({
            label: `…a${ending}`,
            strategy: strat,
            line: `${n} 个 a + '${ending}'`,
            records: state.stats.recordsConfirmed,
            match: state.stats.matches > 0,
            peakChars: state.stats.peakBufferedChars,
            peakBytes: state.stats.peakBufferedBytes,
            workAtLineEnd: state.stats.workAtLineEnd,
            workIncremental: state.stats.workIncremental,
            workTotal: state.stats.workTotal,
          });
        }
      }
      setRows(out);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="explain-box scan-bench">
      <h3>长行对照：a+b 作用在大量 a 后以 b / c 结束的一条长行</h3>
      <p className="hint-text">
        比较两种记录策略的<b>峰值记录缓冲</b>与<b>行尾执行工作</b>。两次都只有一条记录，
        到行尾才确认结论；“c”结尾的相似长行必须判为不匹配。
      </p>
      <div className="settings-row">
        <label>
          a 的个数
          <input type="number" min={100} step={1000} value={n} onChange={(e) => setN(Math.max(1, Number(e.target.value) || 1))} />
        </label>
        <button onClick={() => void run()} disabled={running}>
          {running ? '计算中…' : '运行对照'}
        </button>
      </div>
      {note && <p className="error-text">{note}</p>}
      {rows.length > 0 && (
        <table className="bench-table">
          <thead>
            <tr>
              <th>长行</th>
              <th>策略</th>
              <th>记录数</th>
              <th>结论</th>
              <th>峰值缓冲(码点)</th>
              <th>峰值缓冲(字节)</th>
              <th>行尾工作</th>
              <th>随块工作</th>
              <th>总工作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.label}-${r.strategy}`}>
                <td className="mono">{r.line}</td>
                <td>{r.strategy === 'line' ? '整行缓存' : '延续自动机'}</td>
                <td className="num">{r.records}</td>
                <td>
                  <span className={`verdict-badge ${r.match ? 'match' : 'reject'}`}>{r.match ? '匹配' : '不匹配'}</span>
                </td>
                <td className="num">{r.peakChars}</td>
                <td className="num">{r.peakBytes}</td>
                <td className="num">{r.workAtLineEnd}</td>
                <td className="num">{r.workIncremental}</td>
                <td className="num">{r.workTotal}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {rows.length > 0 && (
        <p className="hint-text">
          整行缓存：峰值缓冲随最长记录增长，工作集中在行尾。延续自动机：峰值缓冲约等于预览上限，
          工作随块推进、行尾几乎只做接受态检查；代价是暂停要完整还原活跃集合，查看命中原文需按字节范围重读。
        </p>
      )}
    </div>
  );
}

// 供集成测试使用的纯函数：解码一段字节并返回文本（也可在无 DOM 环境下验证解码口径）。
export function decodeWindow(bytes: Uint8Array): string {
  const r = decodeUtf8(bytes);
  return 'text' in r ? r.text : '（解码失败）';
}
