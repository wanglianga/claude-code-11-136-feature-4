// 正则引擎公共类型定义。
// 本引擎不依赖浏览器 RegExp：语法、解析、NFA、匹配全部自行实现。

/** 抽象语法树节点。span 为表达式源码中的 UTF-16 下标区间 [start, end)。 */
export type AstNode =
  | { kind: 'empty'; span: Span }
  | { kind: 'char'; cp: number; span: Span }
  | { kind: 'dot'; span: Span }
  | { kind: 'class'; ranges: CharRange[]; span: Span }
  | { kind: 'concat'; children: AstNode[]; span: Span }
  | { kind: 'alt'; options: AstNode[]; span: Span }
  | { kind: 'repeat'; child: AstNode; op: '*' | '+' | '?'; span: Span };

export interface CharRange {
  /** 闭区间，按 Unicode 码点；lo <= hi，由解析器保证递增。 */
  lo: number;
  hi: number;
  /** 该边界在表达式源码中的 UTF-16 位置，便于 UI 定位。 */
  loPos: number;
  hiPos: number;
}

export interface Span {
  start: number;
  end: number;
}

export interface ParseError {
  message: string;
  /** 出错位置（UTF-16 下标），用于在编辑器中精确标红。 */
  pos: number;
  /** 错误分类，UI 可据此给出针对性的修复提示。 */
  code:
    | 'lone-surrogate'
    | 'dangling-escape'
    | 'bad-escape'
    | 'reversed-range'
    | 'empty-class'
    | 'unclosed-class'
    | 'unclosed-group'
    | 'quantifier-target'
    | 'consecutive-quantifier'
    | 'extra-paren'
    | 'empty-alt-atom';
}

/** 一次匹配使用的引擎策略。 */
export type EngineKind = 'backtrack' | 'nfa';

/** 单条迁移的触发条件。null 表示 epsilon（零长）迁移。 */
export type Guard = CharTest | null;

export interface CharTest {
  /** 展示用标签，例如字面量 a、点号 . 或区间 [a-z]。 */
  label: string;
  /** 真正的判定函数；点号对换行也返回 true。 */
  test: (cp: number) => boolean;
  /** 对应 AST 节点源码区间，供界面联动高亮。 */
  span: Span;
}

/** Thompson NFA 的一个状态（程序状态）。 */
export interface NfaState {
  id: number;
  /** 出边；epsilon 边 guard 为 null。 */
  transitions: { to: number; guard: Guard }[];
  /** 该状态由哪个 AST 节点生成，界面联动源码片段时使用。 */
  origin: Span;
}

export interface Nfa {
  states: NfaState[];
  start: number;
  accept: number;
}

/** 追踪事件：单步执行的最小可检查单位。 */
export interface TraceEvent {
  /** 事件序号，从 0 开始。 */
  seq: number;
  /** 当前输入位置（码点下标，0..codepoints.length）。 */
  pos: number;
  /** 事件类型，见各引擎实现。 */
  type: string;
  /** 人类可读的说明。 */
  detail: string;
  /** 本事件涉及的程序状态（NFA 状态 id 或回溯机配置 id）。 */
  states: number[];
  /** 本事件之后同时存活的配置数量（回溯机为存活栈深度，NFA 为去重后活跃状态数）。 */
  liveConfigs: number;
  /** 本事件之后真实存活的候选程序状态（回溯机为栈上状态序列，NFA 为去重活跃集合），单步时直接展示。 */
  candidates: number[];
  /** 本事件消费的码点；未消费为 null。 */
  consumedCp: number | null;
  /** 关联的源码区间，用于编辑器联动。 */
  span: Span | null;
}

export interface MatchBudget {
  /** 最多记录/执行的事件数，超出后明确报告“尚未完成”。 */
  maxEvents: number;
  /** 回溯机最多展开的候选配置数。 */
  maxExpansions: number;
}

export const DEFAULT_BUDGET: MatchBudget = {
  maxEvents: 20000,
  maxExpansions: 50000,
};

/** 执行选项。collectEvents=false 时只求结论与统计，不保留逐事件轨迹（供文件扫描逐记录执行复用）。 */
export interface MatchOptions {
  collectEvents?: boolean;
}

export type MatchVerdict = 'match' | 'reject' | 'budget';

export interface MatchResult {
  verdict: MatchVerdict;
  /** 完整事件流（受预算截断）。 */
  events: TraceEvent[];
  /** 候选配置展开总次数。 */
  expansions: number;
  /** 整个执行过程中同时存活配置的峰值。 */
  peakConfigs: number;
  /** 输入码点总数。 */
  inputLength: number;
  engine: EngineKind;
  /** verdict 为 budget 时的说明。 */
  budgetNote?: string;
  /** 拒绝时给出最后停在的输入位置与原因摘要。 */
  rejectAt?: number;
  rejectReason?: string;
}
