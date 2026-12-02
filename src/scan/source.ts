// 可重读字节来源与来源身份。
// 文件扫描按需读取字节范围：扫描过程中不把整个文件常驻内存，
// 点击命中结果时再按源字节半开范围重读窗口显示原文。
// 身份用于暂停/恢复校验：同名但内容被替换（大小/修改时间/指纹变化）时必须重扫。

export interface ByteSource {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  /** 读取 [offset, offset+length) 的原始字节，可重读、无副作用。 */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface SourceIdentity {
  name: string;
  size: number;
  lastModified: number;
  /** 采样指纹：首尾采样 + 大小的 FNV-1a，用于发现“同名不同内容”。 */
  fingerprint: string;
}

const SAMPLE = 16 * 1024;

function fnv1a32(bytes: Uint8Array, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 对首尾各最多 16 KiB 采样计算指纹；只读很小一部分，不随文件线性变慢。 */
export async function computeIdentity(source: ByteSource): Promise<SourceIdentity> {
  const size = source.size;
  const headLen = Math.min(SAMPLE, size);
  const tailLen = size > SAMPLE ? Math.min(SAMPLE, size - headLen) : 0;
  const head = headLen > 0 ? await source.read(0, headLen) : new Uint8Array(0);
  const tail = tailLen > 0 ? await source.read(size - tailLen, tailLen) : new Uint8Array(0);
  let h = fnv1a32(head, 0x811c9dc5);
  h = fnv1a32(tail, h);
  h = fnv1a32(new Uint8Array([size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, (size >>> 24) & 0xff]), h);
  return {
    name: source.name,
    size,
    lastModified: source.lastModified,
    fingerprint: h.toString(16).padStart(8, '0'),
  };
}

export function sameIdentity(a: SourceIdentity, b: SourceIdentity): boolean {
  return a.size === b.size && a.lastModified === b.lastModified && a.fingerprint === b.fingerprint;
}

export function identityReason(a: SourceIdentity, b: SourceIdentity): string | null {
  if (sameIdentity(a, b)) return null;
  if (a.size !== b.size) return `文件大小变化（${a.size} → ${b.size} 字节），不是同一来源`;
  if (a.lastModified !== b.lastModified) return '文件修改时间变化，不是同一来源';
  if (a.fingerprint !== b.fingerprint) return '同名文件的首尾指纹变化，内容已被替换，不是同一来源';
  return '来源身份不一致';
}

/** 浏览器 File 的字节来源实现。 */
export class FileByteSource implements ByteSource {
  constructor(private readonly file: File) {}
  get name(): string {
    return this.file.name;
  }
  get size(): number {
    return this.file.size;
  }
  get lastModified(): number {
    return this.file.lastModified;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    const blob = this.file.slice(offset, offset + length);
    return new Uint8Array(await blob.arrayBuffer());
  }
}

/** 内存字节来源（测试与内置基准使用）。 */
export class MemoryByteSource implements ByteSource {
  readonly size: number;
  constructor(
    readonly name: string,
    private readonly bytes: Uint8Array,
    readonly lastModified = 0,
  ) {
    this.size = bytes.length;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    return this.bytes.slice(offset, offset + length);
  }
}

export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

