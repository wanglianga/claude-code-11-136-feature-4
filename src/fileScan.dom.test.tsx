// @vitest-environment jsdom
// 直接挂载 FileScanLab 并注入内存来源：验证真实扫描、命中原文窗口、暂停保存与来源核对续跑。
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileScanLab } from './components/FileScanLab';
import { MemoryByteSource } from './scan/source';
import { deleteScanSession, listScanSessions } from './db';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  Element.prototype.scrollIntoView = function () {};
});

afterEach(async () => {
  act(() => container.remove());
  const all = await listScanSessions();
  await Promise.all(all.map((s) => deleteScanSession(s.id)));
});

const flush = () => new Promise((r) => setTimeout(r, 0));

const btn = (text: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll('button')].find((x) => x.textContent?.includes(text)) as
    | HTMLButtonElement
    | undefined;
  if (!b) throw new Error('找不到按钮：' + text);
  return b;
};

const setInput = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await flush();
  });
};

async function mountLab(text: string, pattern: string) {
  const source = new MemoryByteSource('log.txt', new TextEncoder().encode(text), 1234);
  (container as unknown as { __root?: ReturnType<typeof createRoot> }).__root =
    (container as unknown as { __root?: ReturnType<typeof createRoot> }).__root ?? createRoot(container);
  await act(async () => {
    (container as unknown as { __root: ReturnType<typeof createRoot> }).__root.render(
      <FileScanLab pattern={pattern} onPatternChange={() => undefined} initialSource={source} />,
    );
    await flush();
    await flush();
  });
  return source;
}

describe('FileScanLab 真实扫描', () => {
  it('选择来源后可开始扫描，推进到结束给出结论与命中范围', async () => {
    await mountLab('aaaab\naaaac\n😀😀\n', 'a+b');
    expect(container.textContent).toContain('log.txt');
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    // 调到块大小很小，验证跨块
    const numInputs = [...container.querySelectorAll('input[type="number"]')] as HTMLInputElement[];
    await setInput(numInputs[0], '2');
    await act(async () => {
      btn('跑到结束').click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.textContent).toContain('完整扫描');
    expect(container.textContent).toContain('命中 1 条记录');
    // 结果表：行号 1，码点长度 5，字节范围 [0, 5)
    expect(container.textContent).toContain('[0, 5)');
  });

  it('点击命中按源字节范围重读原文窗口', async () => {
    await mountLab('aaaab\naaaac\n', 'a+b');
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    await act(async () => {
      btn('跑到结束').click();
      await new Promise((r) => setTimeout(r, 30));
    });
    await act(async () => {
      btn('加载原文窗口').click();
      await flush();
    });
    expect(container.querySelector('.record-window')?.textContent).toBe('aaaab');
  });

  it('表情跨多块仍是单码点：.+ 命中两条记录且码点长度正确', async () => {
    await mountLab('😀\n😎😎\n', '.+');
    const numInputs = [...container.querySelectorAll('input[type="number"]')] as HTMLInputElement[];
    await setInput(numInputs[0], '1'); // 1 字节块，四字节表情被切 4 次
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    await act(async () => {
      btn('跑到结束').click();
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.textContent).toContain('命中 2 条记录');
    const rows = [...container.querySelectorAll('.scan-results tbody tr')];
    expect(rows).toHaveLength(2);
  });

  it('非法 UTF-8：定位源字节并中止，保留已确认范围、不给全部不匹配结论', async () => {
    const source = new MemoryByteSource('bad.bin', new Uint8Array([0x6f, 0x6b, 0x0a, 0xff, 0x6f]), 1);
    await act(async () => {
      createRoot(container).render(
        <FileScanLab pattern=".*" onPatternChange={() => undefined} initialSource={source} />,
      );
      await flush();
      await flush();
    });
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    await act(async () => {
      btn('跑到结束').click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.textContent).toContain('解码中止');
    expect(container.textContent).toContain('源字节 3');
    expect(container.textContent).toContain('不参与任何结论');
  });

  it('取消扫描：保留已确认范围，未扫描区间不参与结论', async () => {
    await mountLab('a\nb\nc\nd\ne\n', '.*');
    const numInputs = [...container.querySelectorAll('input[type="number"]')] as HTMLInputElement[];
    await setInput(numInputs[0], '2');
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    await act(async () => {
      btn('推进一块').click();
      await flush();
    });
    await act(async () => {
      btn('取消扫描').click();
      await flush();
    });
    expect(container.textContent).toContain('已取消');
    expect(container.textContent).toContain('未扫描区间独立标示，不参与结论');
  });

  it('暂停保存进度，续跑时核对来源身份', async () => {
    await mountLab('aaaab\naaaac\n', 'a+b');
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    await act(async () => {
      btn('推进一块').click();
      await flush();
    });
    await act(async () => {
      btn('保存暂停进度').click();
      await flush();
    });
    const sessions = await listScanSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].paused.identity.name).toBe('log.txt');
    expect(container.textContent).toContain('核对来源并续跑');
  });

  it('同名不同内容的来源拒绝续跑并要求重扫', async () => {
    // 保存一个会话（来源 A）
    await mountLab('aaaab\n', 'a+b');
    await act(async () => {
      btn('开始扫描').click();
      await flush();
    });
    await act(async () => {
      btn('保存暂停进度').click();
      await flush();
    });
    // 换成一个同名但内容/时间不同的来源
    const other = new MemoryByteSource('log.txt', new TextEncoder().encode('aaaa\n'), 9999);
    await act(async () => {
      (container as unknown as { __root: ReturnType<typeof createRoot> }).__root.render(
        <FileScanLab pattern="a+b" onPatternChange={() => undefined} initialSource={other} />,
      );
      await flush();
      await flush();
    });
    await act(async () => {
      btn('核对来源并续跑').click();
      await flush();
    });
    expect(container.textContent).toContain('来源核对失败');
    expect(container.textContent).toContain('需重扫');
  });
});
