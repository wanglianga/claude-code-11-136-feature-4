// 严格增量 UTF-8 解码。
// 关键约束：
//   - 跨块保留“未完整的字符”，只有解码完成的多字节序列才产生码点；
//   - 非法字节（孤立续字节、过长编码、代理区、超出 U+10FFFF、被 LF 打断的序列、
//     文件结束时仍不完整）定位到源字节偏移并立即报错，绝不插入替代字符继续；
//   - 只有 LF(0x0A) 触发记录边界；LF 永远不会出现在多字节序列内部，
//     因此分块位置不会改变任何记录或码点结果。

export interface DecodeError {
  /** 非法序列的起始源字节偏移。 */
  offset: number;
  /** 触发错误的那个源字节偏移（序列起点越界时为起点）。 */
  byteOffset: number;
  /** 触发错误的字节值；文件结束时截断为 -1。 */
  byte: number;
  /** 人类可读原因。 */
  reason: string;
}

export interface DecodeSink {
  /** 一个完整码点；byteStart/byteEnd 为它在源文件中的半开字节范围。 */
  char(cp: number, byteStart: number, byteEnd: number): void;
  /** 一个记录结束（LF），lfOffset 为该 LF 的源字节偏移；分隔符不进入记录文本。 */
  lineFeed(lfOffset: number): void;
}

export interface Utf8Tail {
  /** 尚未构成完整字符的原始字节（0..3）。 */
  bytes: number[];
  /** 第一个待定字节的源偏移。 */
  startOffset: number;
}

function expectedLen(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

function hex(b: number): string {
  return '0x' + b.toString(16).toUpperCase().padStart(2, '0');
}

function invalidLeadReason(b: number): string {
  if (b >= 0x80 && b <= 0xbf) return `孤立的续字节 ${hex(b)} 不能作为字符起始`;
  if (b === 0xc0 || b === 0xc1) return `过长编码的起始字节 ${hex(b)}`;
  return `超出 U+10FFFF 的起始字节 ${hex(b)}`;
}

function decodeScalar(bytes: number[]): { cp: number } | { error: string } {
  const n = bytes.length;
  if (n === 2) {
    const cp = ((bytes[0] & 0x1f) << 6) | (bytes[1] & 0x3f);
    return { cp };
  }
  if (n === 3) {
    const cp = ((bytes[0] & 0x0f) << 12) | ((bytes[1] & 0x3f) << 6) | (bytes[2] & 0x3f);
    if (cp < 0x800) return { error: `过长编码（U+${cp.toString(16).toUpperCase()}）` };
    if (cp >= 0xd800 && cp <= 0xdfff) return { error: `代理区码点（U+${cp.toString(16).toUpperCase()}）不是 Unicode 标量` };
    return { cp };
  }
  const cp =
    ((bytes[0] & 0x07) << 18) | ((bytes[1] & 0x3f) << 12) | ((bytes[2] & 0x3f) << 6) | (bytes[3] & 0x3f);
  if (cp < 0x10000) return { error: `过长编码（U+${cp.toString(16).toUpperCase()}）` };
  if (cp > 0x10ffff) return { error: `码点超出 U+10FFFF（U+${cp.toString(16).toUpperCase()}）` };
  return { cp };
}

/** 流式解码器：可跨任意多块推进，状态（待定字节）可序列化后暂停/恢复。 */
export class Utf8Incremental {
  private pending: number[] = [];
  private pendingStart = 0;
  private need = 0;

  constructor(tail?: Utf8Tail) {
    if (tail && tail.bytes.length > 0) {
      this.pending = [...tail.bytes];
      this.pendingStart = tail.startOffset;
      this.need = expectedLen(tail.bytes[0]) || tail.bytes.length;
    }
  }

  tail(): Utf8Tail {
    return { bytes: [...this.pending], startOffset: this.pendingStart };
  }

  /** 已消费但尚未构成完整字符的字节数。 */
  get pendingBytes(): number {
    return this.pending.length;
  }

  feed(data: Uint8Array, base: number, sink: DecodeSink): { error?: DecodeError; consumed: number } {
    let i = 0;
    while (i < data.length) {
      const b = data[i];
      const abs = base + i;
      if (this.need === 0) {
        if (b === 0x0a) {
          sink.lineFeed(abs);
          i += 1;
          continue;
        }
        if (b < 0x80) {
          sink.char(b, abs, abs + 1);
          i += 1;
          continue;
        }
        const len = expectedLen(b);
        if (len === 0) {
          return {
            error: { offset: abs, byteOffset: abs, byte: b, reason: invalidLeadReason(b) },
            consumed: i,
          };
        }
        this.need = len;
        this.pending = [b];
        this.pendingStart = abs;
        i += 1;
        continue;
      }

      // 序列中间：必须是 0x80..0xBF 的续字节。
      if (b < 0x80 || b > 0xbf) {
        return {
          error: {
            offset: this.pendingStart,
            byteOffset: abs,
            byte: b,
            reason: `多字节序列中出现非续字节 ${hex(b)}（序列从字节 ${this.pendingStart} 开始）`,
          },
          consumed: i,
        };
      }
      this.pending.push(b);
      if (this.pending.length < this.need) {
        i += 1;
        continue;
      }

      const start = this.pendingStart;
      const end = abs + 1;
      const seq = this.pending;
      this.pending = [];
      this.need = 0;
      const r = decodeScalar(seq);
      if ('error' in r) {
        return {
          error: { offset: start, byteOffset: start, byte: seq[0], reason: r.error },
          consumed: i,
        };
      }
      sink.char(r.cp, start, end);
      i += 1;
    }
    return { consumed: i };
  }

  /** 文件真正结束时调用：仍有待定字节 => 截断的多字节序列，定位到其起点。 */
  finish(): DecodeError | undefined {
    if (this.pending.length > 0) {
      return {
        offset: this.pendingStart,
        byteOffset: this.pendingStart,
        byte: -1,
        reason: `文件结束时多字节序列不完整（已收到 ${this.pending.length}/${this.need} 字节）`,
      };
    }
    return undefined;
  }
}

/** 严格解码一整段字节（用于按字节范围重读记录窗口）。 */
export function decodeUtf8(bytes: Uint8Array, base = 0): { text: string } | { error: DecodeError } {
  const dec = new Utf8Incremental();
  let text = '';
  const err = dec.feed(bytes, base, {
    char: (cp) => {
      text += String.fromCodePoint(cp);
    },
    lineFeed: () => {
      text += '\n';
    },
  });
  if (err.error) return { error: err.error };
  const tailErr = dec.finish();
  if (tailErr) return { error: tailErr };
  return { text };
}
