import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySmartTableColumnWidths,
  attachSmartTableFrame,
  computeSmartTableColumnWidths,
} from './smartTableLayout';

function buildComplianceTable(): HTMLTableElement {
  const table = document.createElement('table');
  table.innerHTML = `
    <thead>
      <tr>
        <th>国家</th>
        <th>认证模块</th>
        <th>配件</th>
        <th>标准</th>
        <th>报告日期</th>
        <th>有效期</th>
        <th>报告链接</th>
        <th>意义解读</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>中国</td>
        <td>其他</td>
        <td>凉感坐垫</td>
        <td>GB 18401-2010</td>
        <td>2026-05-22 00:00:00</td>
        <td>1年</td>
        <td><a href="#report-cn">报告</a></td>
        <td>中国纺织产品基本安全技术规范 B 类。（适用市场：中国；针对配件：凉感坐垫；获取方式：内部送检测试；有效期：1年）</td>
      </tr>
      <tr>
        <td>欧盟</td>
        <td>环保</td>
        <td>凉感坐垫</td>
        <td>REACH Annex XVII/PAHs/邻苯二甲酸酯/铅/CAS号/短链氯化石蜡/镉/甲醛/CA Prop 65</td>
        <td>2025-07-29 00:00:00</td>
        <td>1年</td>
        <td><a href="#report-eu">报告</a></td>
        <td>欧美化学法规综合测试（REACH、邻苯、PAHs、重金属、加州 65 等）。（适用市场：欧盟；针对配件：凉感坐垫；获取方式：第三方实验室；有效期：1年）</td>
      </tr>
      <tr>
        <td>美国</td>
        <td>阻燃</td>
        <td>凉感坐垫</td>
        <td>TB 117-2013 / CPSIA Sec.101</td>
        <td>2025-11-10 00:00:00</td>
        <td>2年</td>
        <td><a href="#report-us">报告</a></td>
        <td>美国加州软体家具阻燃性能及消费品总铅限量合规评估。（适用市场：美国；针对配件：凉感坐垫；获取方式：第三方实验室；有效期：2年）</td>
      </tr>
      <tr>
        <td>日本</td>
        <td>抗菌</td>
        <td>透气网布</td>
        <td>JIS L 1902:2015</td>
        <td>2026-02-14 00:00:00</td>
        <td>1年</td>
        <td><a href="#report-jp">报告</a></td>
        <td>日本工业标准纺织品抗菌性能定量评估，要求金黄色葡萄球菌抑菌率 ≥ 99%。（适用市场：日本；针对配件：透气网布；获取方式：第三方实验室；有效期：1年）</td>
      </tr>
    </tbody>
  `;
  return table;
}

function buildNarrowTable(): HTMLTableElement {
  const table = document.createElement('table');
  table.innerHTML = `
    <thead>
      <tr>
        <th>模块</th>
        <th>预算</th>
        <th>状态</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>解析</td>
        <td>20ms</td>
        <td>通过</td>
      </tr>
      <tr>
        <td>首屏绘制</td>
        <td>120ms</td>
        <td>通过</td>
      </tr>
    </tbody>
  `;
  return table;
}

function buildFourColumnCjkAsciiTable(): HTMLTableElement {
  const table = document.createElement('table');
  table.innerHTML = `
    <thead>
      <tr>
        <th>编号</th>
        <th>场景</th>
        <th>关联模块</th>
        <th>一句话核心</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Ch0</td>
        <td>冷启动加载</td>
        <td>UI + DB + FS + Agent</td>
        <td>打开本地仓库立即恢复上次阅读位置，完成目录树索引与文件监听挂载</td>
      </tr>
      <tr>
        <td>Ch1</td>
        <td>专注阅读态</td>
        <td>MD + CM + WK + Theme</td>
        <td>确认切换后顶栏与侧栏柔和退让，主阅读区居中排版并保持行宽与字距稳定</td>
      </tr>
      <tr>
        <td>Ch2</td>
        <td>外部写入·差异合并</td>
        <td>FS + MD + UI + Agent</td>
        <td>检测到磁盘变更后先校验内容哈希，确认无冲突后再无感刷新当前段落</td>
      </tr>
      <tr>
        <td>Ch4B</td>
        <td>大文档分块与后台渲染</td>
        <td>MD + Theme</td>
        <td>首屏五毫秒内完成可见段落绘制，后台空闲帧逐步补齐剩余图表与高亮</td>
      </tr>
      <tr>
        <td>Ch5</td>
        <td>局部审阅回退 + 历史快照</td>
        <td>FS + MD + Agent</td>
        <td>每次辅助修改前自动保存字节级基线快照，支持逐块采纳或一键完整撤回</td>
      </tr>
      <tr>
        <td>Appendix</td>
        <td>导出归档</td>
        <td>UI + DB + FS + Agent</td>
        <td>离线内联样式与本地图片资源，生成单文件独立网页以便跨端分享审阅</td>
      </tr>
    </tbody>
  `;
  return table;
}

function buildSixColumnWideTable(): HTMLTableElement {
  const table = document.createElement('table');
  table.innerHTML = `
    <thead>
      <tr>
        <th>模块名称</th>
        <th>负责团队</th>
        <th>版本号</th>
        <th>发布时间</th>
        <th>依赖清单</th>
        <th>架构变更说明</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>表格布局引擎</td>
        <td>基础排版工程组</td>
        <td>v2.14.0-rc1</td>
        <td>2026-12-08 10:30:00</td>
        <td>smartTableLayout / ResizeObserver / WebKit CSS Mask</td>
        <td>针对窄宽 ASCII 标点与空格降低估值系数，并在可行下界以内按松弛度弹性压缩，避免四列表格溢出。</td>
      </tr>
      <tr>
        <td>实时预览装饰器</td>
        <td>编辑器核心工程组</td>
        <td>v2.14.0-rc2</td>
        <td>2026-12-08 11:15:00</td>
        <td>inlineDecorations / CodeMirror 6 / CalloutHeaderWidget</td>
        <td>修复提示框头部组件块级换行导致的空白幽灵行，并压缩紧随其后的空引用分隔行以贴合阅读态节奏。</td>
      </tr>
    </tbody>
  `;
  return table;
}

function buildTableFrame(
  table: HTMLTableElement,
  mode: 'read' | 'livePreview' = 'read'
): {
  frameEl: HTMLDivElement;
  scrollEl: HTMLDivElement;
  xbarEl: HTMLDivElement;
  trackEl: HTMLDivElement;
  thumbEl: HTMLDivElement;
} {
  const frameEl = document.createElement('div');
  frameEl.className =
    mode === 'read' ? 'beread-table-frame' : 'beread-lp-table-frame';
  frameEl.dataset.overflow = 'false';
  frameEl.dataset.canScrollLeft = 'false';
  frameEl.dataset.canScrollRight = 'false';

  const scrollEl = document.createElement('div');
  scrollEl.className =
    mode === 'read' ? 'beread-table-wrap' : 'beread-lp-table-scroll';
  scrollEl.appendChild(table);

  const xbarEl = document.createElement('div');
  xbarEl.className = 'beread-table-xbar';
  xbarEl.setAttribute('aria-hidden', 'true');

  const trackEl = document.createElement('div');
  trackEl.className = 'beread-table-xbar-track';

  const thumbEl = document.createElement('div');
  thumbEl.className = 'beread-table-xbar-thumb';

  trackEl.appendChild(thumbEl);
  xbarEl.appendChild(trackEl);
  frameEl.append(scrollEl, xbarEl);
  document.body.appendChild(frameEl);

  return { frameEl, scrollEl, xbarEl, trackEl, thumbEl };
}

function defineScrollGeometry(
  el: HTMLElement,
  props: { clientWidth: number; scrollWidth: number; scrollLeft?: number }
): void {
  let currentScrollLeft = props.scrollLeft ?? 0;
  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    get: () => props.clientWidth,
  });
  Object.defineProperty(el, 'scrollWidth', {
    configurable: true,
    get: () => props.scrollWidth,
  });
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    get: () => currentScrollLeft,
    set: (value: number) => {
      currentScrollLeft = value;
    },
  });
}

describe('smartTableLayout', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    }
  });

  it('sizes the 8-column compliance table at 692px with compact short columns <= 112px, long prose >= 240px, and overflows === true', () => {
    const table = buildComplianceTable();
    const layout = computeSmartTableColumnWidths(table, 692);

    expect(layout.availableWidth).toBe(692);
    expect(layout.overflows).toBe(true);
    expect(layout.columns).toHaveLength(8);
    expect(layout.totalWidth).toBeGreaterThan(692);

    // Compact short columns: 国家(0), 认证模块(1), 配件(2), 有效期(5), 报告链接(6)
    for (const idx of [0, 1, 2, 5, 6]) {
      const col = layout.columns[idx];
      expect(col.tier).toBe('compact');
      expect(col.width).toBeGreaterThanOrEqual(52);
      expect(col.width).toBeLessThanOrEqual(112);
      expect(col.nowrap).toBe(true);
    }

    // Timestamp column: 报告日期(4) stays medium (112..196px)
    expect(layout.columns[4].tier).toBe('medium');
    expect(layout.columns[4].width).toBeGreaterThanOrEqual(112);
    expect(layout.columns[4].width).toBeLessThanOrEqual(196);

    // Final prose column: 意义解读(7) gets comfortable >= 240px reading width (target 280..330px)
    const proseCol = layout.columns[7];
    expect(proseCol.tier).toBe('prose');
    expect(proseCol.width).toBeGreaterThanOrEqual(240);
    expect(proseCol.width).toBeGreaterThanOrEqual(280);
    expect(proseCol.width).toBeLessThanOrEqual(330);
    expect(proseCol.nowrap).toBe(false);

    // Applying smart column widths injects a reusable <colgroup data-smart-colgroup="true">
    const applied = applySmartTableColumnWidths(table, 692);
    expect(applied.totalWidth).toBe(layout.totalWidth);
    expect(table.dataset.smartCols).toBe('true');

    const colgroups = table.querySelectorAll('colgroup[data-smart-colgroup="true"]');
    expect(colgroups).toHaveLength(1);
    const cols = Array.from(colgroups[0].querySelectorAll('col'));
    expect(cols).toHaveLength(8);
    expect(cols[7].style.width).toBe(`${proseCol.width}px`);

    // Compact cells are marked safely without mutating prose cells to nowrap
    const firstHeader = table.querySelector('thead th:nth-child(1)') as HTMLElement;
    const lastHeader = table.querySelector('thead th:nth-child(8)') as HTMLElement;
    expect(firstHeader.classList.contains('is-smart-nowrap')).toBe(true);
    expect(lastHeader.classList.contains('is-smart-nowrap')).toBe(false);

    // Re-applying updates in place without duplicating <colgroup>
    applySmartTableColumnWidths(table, 692);
    expect(
      table.querySelectorAll('colgroup[data-smart-colgroup="true"]')
    ).toHaveLength(1);
  });

  it('distributes slack cleanly on a 3-column narrow table at 692px with overflows === false', () => {
    const table = buildNarrowTable();
    const layout = computeSmartTableColumnWidths(table, 692);

    expect(layout.overflows).toBe(false);
    expect(layout.availableWidth).toBe(692);
    expect(layout.columns).toHaveLength(3);

    const summed = layout.columns.reduce((sum, col) => sum + col.width, 0);
    expect(summed).toBe(692);
    expect(layout.totalWidth).toBe(692);

    applySmartTableColumnWidths(table, 692);
    expect(table.dataset.smartCols).toBe('true');
    expect(table.style.width).toBe('100%');
  });

  it('elastically shrinks a 4-column CJK+ASCII table to fit 692px cleanly without horizontal overflow', () => {
    const table = buildFourColumnCjkAsciiTable();
    const layout = computeSmartTableColumnWidths(table, 692);

    expect(layout.availableWidth).toBe(692);
    expect(layout.overflows).toBe(false);
    expect(layout.columns).toHaveLength(4);
    expect(layout.totalWidth).toBe(692);

    const summed = layout.columns.reduce((sum, col) => sum + col.width, 0);
    expect(summed).toBe(692);

    // Compact code column stays crisp and single-line, medium columns stay >= 96px, prose stays >= 200px
    expect(layout.columns[0].tier).toBe('compact');
    expect(layout.columns[0].nowrap).toBe(true);
    expect(layout.columns[1].width).toBeGreaterThanOrEqual(96);
    expect(layout.columns[2].width).toBeGreaterThanOrEqual(96);
    expect(layout.columns[3].tier).toBe('prose');
    expect(layout.columns[3].width).toBeGreaterThanOrEqual(200);

    const applied = applySmartTableColumnWidths(table, 692);
    expect(applied.overflows).toBe(false);
    expect(table.style.width).toBe('100%');
  });

  it('still overflows cleanly on a genuinely wide 6-column table when minViable sum exceeds 692px', () => {
    const table = buildSixColumnWideTable();
    const layout = computeSmartTableColumnWidths(table, 692);

    expect(layout.availableWidth).toBe(692);
    expect(layout.columns).toHaveLength(6);
    expect(layout.overflows).toBe(true);
    expect(layout.totalWidth).toBeGreaterThan(692);

    const applied = applySmartTableColumnWidths(table, 692);
    expect(applied.overflows).toBe(true);
    expect(table.style.width).toBe(`${layout.totalWidth}px`);
  });

  it('syncs dataset attributes, thumb geometry, scroll hold timer, track click, thumb drag, and dispose() cleanup', () => {
    vi.useFakeTimers();

    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    let resizeCallback: ResizeObserverCallback | null = null;

    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    } as unknown as typeof ResizeObserver;

    const table = buildComplianceTable();
    const { frameEl, scrollEl, xbarEl, trackEl, thumbEl } = buildTableFrame(
      table,
      'read'
    );

    defineScrollGeometry(scrollEl, {
      clientWidth: 692,
      scrollWidth: 1120,
      scrollLeft: 0,
    });
    Object.defineProperty(trackEl, 'clientWidth', {
      configurable: true,
      get: () => 672,
    });
    vi.spyOn(trackEl, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      right: 682,
      top: 0,
      bottom: 8,
      width: 672,
      height: 8,
      x: 10,
      y: 0,
      toJSON: () => ({}),
    });

    const dispose = attachSmartTableFrame(frameEl, {
      getAvailableWidth: () => 692,
    });

    // Initial state at scrollLeft = 0
    expect(frameEl.dataset.overflow).toBe('true');
    expect(frameEl.dataset.canScrollLeft).toBe('false');
    expect(frameEl.dataset.canScrollRight).toBe('true');
    expect(observeSpy).toHaveBeenCalled();

    const initialThumbW = parseFloat(thumbEl.style.width);
    expect(initialThumbW).toBeGreaterThanOrEqual(36);
    expect(thumbEl.style.transform).toBe('translate3d(0px, 0, 0)');
    expect(xbarEl.getAttribute('aria-valuenow')).toBe('0');

    // Scroll to midpoint -> updates canScrollLeft/Right, thumb translate3d, and 900ms .is-scrolling-x hold
    scrollEl.scrollLeft = 214;
    scrollEl.dispatchEvent(new Event('scroll'));

    expect(frameEl.classList.contains('is-scrolling-x')).toBe(true);
    expect(frameEl.dataset.canScrollLeft).toBe('true');
    expect(frameEl.dataset.canScrollRight).toBe('true');
    expect(thumbEl.style.transform).not.toBe('translate3d(0px, 0, 0)');
    expect(Number(xbarEl.getAttribute('aria-valuenow'))).toBe(50);

    vi.advanceTimersByTime(850);
    expect(frameEl.classList.contains('is-scrolling-x')).toBe(true);
    vi.advanceTimersByTime(60);
    expect(frameEl.classList.contains('is-scrolling-x')).toBe(false);

    // Track click-to-jump near right edge moves scrollLeft and updates dataset
    Object.defineProperty(thumbEl, 'offsetWidth', {
      configurable: true,
      get: () => initialThumbW,
    });
    const trackClickEvent = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 670,
    });
    trackEl.dispatchEvent(trackClickEvent);
    expect(scrollEl.scrollLeft).toBeGreaterThan(350);
    expect(frameEl.dataset.canScrollLeft).toBe('true');

    // Thumb pointer drag updates scrollLeft and toggles .is-dragging-xbar without stealing selection
    const dragStartScroll = scrollEl.scrollLeft;
    const downEvent = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 400,
    });
    thumbEl.dispatchEvent(downEvent);
    expect(downEvent.defaultPrevented).toBe(true);
    expect(frameEl.classList.contains('is-dragging-xbar')).toBe(true);

    const moveEvent = new MouseEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 280,
    });
    thumbEl.dispatchEvent(moveEvent);
    expect(scrollEl.scrollLeft).toBeLessThan(dragStartScroll);

    thumbEl.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    expect(frameEl.classList.contains('is-dragging-xbar')).toBe(false);

    // ResizeObserver callback safely re-syncs without error
    expect(resizeCallback).not.toBeNull();
    (resizeCallback as ResizeObserverCallback | null)?.([], {} as ResizeObserver);
    expect(frameEl.dataset.overflow).toBe('true');

    // dispose() cleans up ResizeObserver, timers, and listeners
    scrollEl.dispatchEvent(new Event('scroll'));
    expect(frameEl.classList.contains('is-scrolling-x')).toBe(true);

    dispose();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(frameEl.classList.contains('is-scrolling-x')).toBe(false);
    expect(frameEl.classList.contains('is-dragging-xbar')).toBe(false);

    // Events after dispose() are ignored
    scrollEl.scrollLeft = 0;
    scrollEl.dispatchEvent(new Event('scroll'));
    expect(frameEl.classList.contains('is-scrolling-x')).toBe(false);
  });

  it('supports Live Preview .beread-lp-table-frame and .beread-lp-table-scroll containers', () => {
    const table = buildNarrowTable();
    const { frameEl, scrollEl, thumbEl } = buildTableFrame(table, 'livePreview');

    defineScrollGeometry(scrollEl, {
      clientWidth: 692,
      scrollWidth: 692,
      scrollLeft: 0,
    });

    const dispose = attachSmartTableFrame(frameEl, {
      getAvailableWidth: () => 692,
    });

    expect(frameEl.dataset.overflow).toBe('false');
    expect(frameEl.dataset.canScrollLeft).toBe('false');
    expect(frameEl.dataset.canScrollRight).toBe('false');
    expect(thumbEl.style.width).toBe('100%');
    expect(thumbEl.style.transform).toBe('translate3d(0, 0, 0)');
    expect(table.dataset.smartCols).toBe('true');

    dispose();
  });
});
