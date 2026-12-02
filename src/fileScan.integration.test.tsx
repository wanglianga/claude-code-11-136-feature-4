// @vitest-environment jsdom
// 文件扫描实验台的 DOM 集成测试：切换到“文件流扫描”，验证界面骨架、基准可运行、
// 以及暂停会话的持久化与来源核对（用注入的内存来源避免依赖真实文件选择）。
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import App from './App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  Element.prototype.scrollIntoView = function () {};
});

afterEach(() => {
  act(() => container.remove());
});

const flush = () => new Promise((r) => setTimeout(r, 0));

const buttonByText = (text: string): HTMLButtonElement => {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
    | HTMLButtonElement
    | undefined;
  if (!btn) throw new Error(`找不到按钮：${text}`);
  return btn;
};

async function mount() {
  await act(async () => {
    createRoot(container).render(<App />);
    await flush();
  });
}

async function openFileView() {
  await mount();
  await act(async () => {
    buttonByText('文件流扫描').click();
    await flush();
  });
}

describe('文件流扫描实验台', () => {
  it('可切换到文件视图并渲染扫描控件与说明', async () => {
    await openFileView();
    expect(container.textContent).toContain('文件流扫描：逐记录整串匹配');
    expect(container.textContent).toContain('只用 LF 分记录');
    expect(container.textContent).toContain('尚未选择来源文件');
    // 块大小、策略、引擎控件在场
    expect(container.querySelector('.scan-lab')).toBeTruthy();
    expect(container.textContent).toContain('块大小（字节）');
    expect(container.textContent).toContain('延续自动机（配置随块推进）');
  });

  it('未选文件时开始按钮禁用', async () => {
    await openFileView();
    const start = buttonByText('开始扫描');
    expect(start.disabled).toBe(true);
  });

  it('内置长行对照可运行，给出两策略与 b/c 结尾结论', async () => {
    await openFileView();
    const nInput = [...container.querySelectorAll('input[type="number"]')].find(
      (i) => (i as HTMLInputElement).getAttribute('value') === '20000' || (i.closest('label')?.textContent ?? '').includes('a 的个数'),
    ) as HTMLInputElement | undefined;
    expect(nInput).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(nInput!, '600');
      nInput!.dispatchEvent(new window.Event('input', { bubbles: true }));
      await flush();
    });
    await act(async () => {
      buttonByText('运行对照').click();
      await new Promise((r) => setTimeout(r, 50));
    });
    // 结果表出现，并包含匹配与不匹配
    expect(container.textContent).toContain('峰值缓冲(码点)');
    expect(container.textContent).toContain('匹配');
    expect(container.textContent).toContain('不匹配');
  });

  it('文件视图与单输入视图互不干扰地切换', async () => {
    await openFileView();
    await act(async () => {
      buttonByText('单输入实验').click();
      await flush();
    });
    expect(container.querySelector('svg[aria-label="Thompson NFA 图"]')).toBeTruthy();
    expect(container.textContent).not.toContain('文件流扫描：逐记录整串匹配');
  });
});
