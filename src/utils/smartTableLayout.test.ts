import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySmartTableColumnWidths,
  attachSmartTableFrame,
  clearSmartTableLayoutCache,
  computeSmartTableColumnWidths,
  getSmartTableLayoutCacheStats,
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
  const originalIntersectionObserver = globalThis.IntersectionObserver;

  afterEach(() => {
    document.body.innerHTML = '';
    clearSmartTableLayoutCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    }
    if (originalIntersectionObserver) {
      globalThis.IntersectionObserver = originalIntersectionObserver;
    } else {
      delete (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
        .IntersectionObserver;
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

  it('wraps slash-separated code path columns at / segments so narrow containers fit without horizontal overflow and narrower containers overflow less', () => {
    const buildPathTable = (sep: '/' | '_'): HTMLTableElement => {
      const table = document.createElement('table');
      const p1 = `${sep}Users${sep}demo${sep}vault${sep}src${sep}styles${sep}themes.css`;
      const p2 = `${sep}Users${sep}demo${sep}vault${sep}src${sep}styles${sep}livePreview.css`;
      const p3 = `${sep}Users${sep}demo${sep}vault${sep}src${sep}styles${sep}shadowBridge.css`;
      table.innerHTML = `
        <thead>
          <tr>
            <th>模块</th>
            <th>路径</th>
            <th>职责说明</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>样式</td>
            <td><code>${p1}</code></td>
            <td>阅读态无外框轻量表格与表头弱化排版样式规则</td>
          </tr>
          <tr>
            <td>预览</td>
            <td><code>${p2}</code></td>
            <td>实时预览表格组件底色行分隔线与聚焦态圆角贴合</td>
          </tr>
          <tr>
            <td>隔离</td>
            <td><code>${p3}</code></td>
            <td>嵌入式块级隔离根节点零特异性轻量表格基线样式</td>
          </tr>
        </tbody>
      `;
      return table;
    };

    const slashTable = buildPathTable('/');
    const unsegmentedTable = buildPathTable('_');

    // At 440px narrow container: slash-segmented code paths shrink below prose floor and fit without overflow.
    const narrowSlash = applySmartTableColumnWidths(slashTable, 440);
    const narrowUnsegmented = computeSmartTableColumnWidths(unsegmentedTable, 440);

    expect(narrowSlash.overflows).toBe(false);
    expect(narrowSlash.totalWidth).toBe(440);
    expect(narrowSlash.columns[1].tier).toBe('medium');
    expect(narrowSlash.columns[1].nowrap).toBe(false);
    expect(narrowSlash.columns[1].width).toBeLessThan(200);
    expect(slashTable.style.width).toBe('100%');
    expect(slashTable.querySelector('tbody td:nth-child(2) code')?.textContent).toBe(
      '/Users/demo/vault/src/styles/themes.css'
    );

    expect(narrowUnsegmented.overflows).toBe(true);
    expect(narrowUnsegmented.totalWidth).toBeGreaterThan(440);

    // At ultra-narrow 340px where overflow is unavoidable, slash-path total overflow width is also smaller.
    const ultraNarrowSlash = computeSmartTableColumnWidths(buildPathTable('/'), 340);
    const ultraNarrowUnsegmented = computeSmartTableColumnWidths(buildPathTable('_'), 340);
    expect(ultraNarrowSlash.overflows).toBe(true);
    expect(ultraNarrowSlash.totalWidth).toBeLessThan(ultraNarrowUnsegmented.totalWidth);
  });

  it('syncs dataset attributes, thumb geometry, scroll hold timer, track click, thumb drag, and dispose() cleanup', () => {
    vi.useFakeTimers();

    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    let resizeCallback = null as ResizeObserverCallback | null;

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

  describe('hidden, offscreen, and not-yet-attached tables', () => {
    it('never computes or commits a fallback layout when availableWidth is 0, negative, or NaN', () => {
      const table = buildNarrowTable();

      for (const badWidth of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
        const computed = computeSmartTableColumnWidths(table, badWidth);
        expect(computed.columns).toHaveLength(0);
        expect(computed.totalWidth).toBe(0);
        expect(computed.availableWidth).toBe(0);
        expect(computed.overflows).toBe(false);

        const applied = applySmartTableColumnWidths(table, badWidth);
        expect(applied.columns).toHaveLength(0);
        expect(table.dataset.smartCols).toBeUndefined();
        expect(
          table.querySelector('colgroup[data-smart-colgroup="true"]')
        ).toBeNull();
        expect(table.style.width).toBe('');
      }
    });

    it('defers layout when container width is 0 until ResizeObserver reports a real width, then lays out once', () => {
      let resizeCallback = null as ResizeObserverCallback | null;
      const observeSpy = vi.fn();
      const disconnectSpy = vi.fn();

      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe = observeSpy;
        unobserve = vi.fn();
        disconnect = disconnectSpy;
      } as unknown as typeof ResizeObserver;

      const ioDisconnectSpy = vi.fn();
      globalThis.IntersectionObserver = class MockIntersectionObserver {
        constructor() {}
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = ioDisconnectSpy;
        takeRecords = () => [];
        root = null;
        rootMargin = '';
        thresholds = [];
      } as unknown as typeof IntersectionObserver;

      const table = buildNarrowTable();
      const { frameEl, scrollEl } = buildTableFrame(table, 'read');

      defineScrollGeometry(scrollEl, {
        clientWidth: 0,
        scrollWidth: 0,
        scrollLeft: 0,
      });

      const dispose = attachSmartTableFrame(frameEl);

      // Must NOT commit a 692px fallback layout while hidden.
      expect(table.dataset.smartCols).toBeUndefined();
      expect(table.querySelector('colgroup[data-smart-colgroup="true"]')).toBeNull();
      expect(table.style.width).toBe('');
      expect(observeSpy).toHaveBeenCalled();

      // ResizeObserver firing with width === 0 keeps layout deferred.
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 0 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );
      expect(table.dataset.smartCols).toBeUndefined();
      expect(table.querySelector('colgroup[data-smart-colgroup="true"]')).toBeNull();

      // ResizeObserver reporting a real width (820px) commits layout once at 820px.
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 820 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );

      expect(table.dataset.smartCols).toBe('true');
      const cols = Array.from(
        table.querySelectorAll<HTMLElement>(
          'colgroup[data-smart-colgroup="true"] > col'
        )
      );
      expect(cols).toHaveLength(3);
      const summed = cols.reduce((sum, col) => sum + parseFloat(col.style.width), 0);
      expect(summed).toBe(820);
      expect(ioDisconnectSpy).toHaveBeenCalledTimes(1);

      const firstColRef = cols[0];
      const statsAfterFirst = getSmartTableLayoutCacheStats();
      expect(statsAfterFirst.misses).toBe(1);

      // Duplicate ResizeObserver report with the same width does not re-layout or replace <col>.
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 820 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );
      expect(
        table.querySelector('colgroup[data-smart-colgroup="true"] > col')
      ).toBe(firstColRef);
      expect(getSmartTableLayoutCacheStats().misses).toBe(1);

      // Becoming hidden again (width 0) preserves existing layout without crashing.
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 0 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );
      expect(table.dataset.smartCols).toBe('true');

      dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });

    it('defers layout for not-yet-attached frames until connected and measured', () => {
      let resizeCallback = null as ResizeObserverCallback | null;
      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;

      const table = buildNarrowTable();
      const frameEl = document.createElement('div');
      frameEl.className = 'beread-table-frame';
      const scrollEl = document.createElement('div');
      scrollEl.className = 'beread-table-wrap';
      scrollEl.appendChild(table);
      frameEl.appendChild(scrollEl);
      // Intentionally NOT appended to document.body yet.
      expect(frameEl.isConnected).toBe(false);

      const dispose = attachSmartTableFrame(frameEl);
      expect(table.dataset.smartCols).toBeUndefined();
      expect(table.querySelector('colgroup[data-smart-colgroup="true"]')).toBeNull();

      document.body.appendChild(frameEl);
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 740 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );

      expect(table.dataset.smartCols).toBe('true');
      const cols = Array.from(
        table.querySelectorAll<HTMLElement>(
          'colgroup[data-smart-colgroup="true"] > col'
        )
      );
      expect(cols.reduce((sum, col) => sum + parseFloat(col.style.width), 0)).toBe(740);
      dispose();
    });

    it('lays out once and disconnects IntersectionObserver when an offscreen table becomes visible', () => {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;

      let ioCallback = null as IntersectionObserverCallback | null;
      const ioObserveSpy = vi.fn();
      const ioDisconnectSpy = vi.fn();

      globalThis.IntersectionObserver = class MockIntersectionObserver {
        constructor(cb: IntersectionObserverCallback) {
          ioCallback = cb;
        }
        observe = ioObserveSpy;
        unobserve = vi.fn();
        disconnect = ioDisconnectSpy;
        takeRecords = () => [];
        root = null;
        rootMargin = '';
        thresholds = [];
      } as unknown as typeof IntersectionObserver;

      const table = buildNarrowTable();
      const { frameEl } = buildTableFrame(table, 'read');

      const dispose = attachSmartTableFrame(frameEl);
      expect(ioObserveSpy).toHaveBeenCalledWith(frameEl);
      expect(table.dataset.smartCols).toBeUndefined();

      ioCallback?.(
        [
          {
            target: frameEl,
            isIntersecting: true,
            boundingClientRect: { width: 760 } as DOMRectReadOnly,
          } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );

      expect(table.dataset.smartCols).toBe('true');
      const cols = Array.from(
        table.querySelectorAll<HTMLElement>(
          'colgroup[data-smart-colgroup="true"] > col'
        )
      );
      expect(cols.reduce((sum, col) => sum + parseFloat(col.style.width), 0)).toBe(760);
      expect(ioDisconnectSpy).toHaveBeenCalledTimes(1);

      dispose();
    });
  });

  describe('colspan and rowspan column grids', () => {
    it('expands multi-row headers with rowspan and colspan into the full column grid', () => {
      const table = document.createElement('table');
      table.innerHTML = `
        <thead>
          <tr>
            <th rowspan="2">ID</th>
            <th colspan="2">Latency</th>
            <th rowspan="2">Notes</th>
          </tr>
          <tr>
            <th>P50</th>
            <th>P99</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>A1</td>
            <td>12ms</td>
            <td>45ms</td>
            <td>Detailed end-to-end rendering latency budget breakdown across cold and warm starts.</td>
          </tr>
          <tr>
            <td>A2</td>
            <td>15ms</td>
            <td>60ms</td>
            <td>Includes initial layout commit, syntax highlighting, and rich media hydration.</td>
          </tr>
        </tbody>
      `;

      const result = applySmartTableColumnWidths(table, 692);
      expect(result.columns).toHaveLength(4);
      expect(result.columns[0].tier).toBe('compact');
      expect(result.columns[1].tier).toBe('compact');
      expect(result.columns[2].tier).toBe('compact');
      expect(result.columns[3].tier).toBe('prose');

      const cols = table.querySelectorAll('colgroup[data-smart-colgroup="true"] > col');
      expect(cols).toHaveLength(4);

      const headerRows = table.querySelectorAll('thead tr');
      const spannedHeader = headerRows[0].children[1] as HTMLElement;
      const notesHeader = headerRows[0].children[2] as HTMLElement;
      const p50Header = headerRows[1].children[0] as HTMLElement;
      const p99Header = headerRows[1].children[1] as HTMLElement;

      // Spanning header never gets nowrap; sub-headers map to cols 1 and 2; Notes maps to col 3.
      expect(spannedHeader.classList.contains('is-smart-nowrap')).toBe(false);
      expect(notesHeader.classList.contains('is-smart-nowrap')).toBe(false);
      expect(p50Header.classList.contains('is-smart-nowrap')).toBe(true);
      expect(p99Header.classList.contains('is-smart-nowrap')).toBe(true);
    });

    it('tracks body rowspan occupancy so shifted cells align to their true columns', () => {
      const table = document.createElement('table');
      table.innerHTML = `
        <thead>
          <tr>
            <th>Group</th>
            <th>Metric</th>
            <th>Explanation</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td rowspan="3">Core</td>
            <td>CPU</td>
            <td>Measures sustained main-thread work during heavy markdown parsing and paint cycles.</td>
          </tr>
          <tr>
            <td>MEM</td>
            <td>Measures retained heap allocations across repeated document switches and tab caching.</td>
          </tr>
          <tr>
            <td>FPS</td>
            <td>Measures frame pacing consistency while scrolling wide tables with fixed columns.</td>
          </tr>
        </tbody>
      `;

      const result = applySmartTableColumnWidths(table, 692);
      expect(result.columns).toHaveLength(3);
      expect(result.columns[0].tier).toBe('compact');
      expect(result.columns[1].tier).toBe('compact');
      expect(result.columns[2].tier).toBe('prose');

      // Row 1 and Row 2 only have 2 <td> elements (cols 1 and 2 because col 0 is occupied by rowspan).
      const bodyRows = table.querySelectorAll('tbody tr');
      const row1Metric = bodyRows[1].children[0] as HTMLElement;
      const row1Explanation = bodyRows[1].children[1] as HTMLElement;
      const row2Explanation = bodyRows[2].children[1] as HTMLElement;

      expect(row1Metric.classList.contains('is-smart-nowrap')).toBe(true);
      expect(row1Explanation.classList.contains('is-smart-nowrap')).toBe(false);
      expect(row2Explanation.classList.contains('is-smart-nowrap')).toBe(false);
    });

    it('prevents full-width colspan banners from distorting single-column widths or tiers', () => {
      const baseTable = buildFourColumnCjkAsciiTable();
      const baseLayout = computeSmartTableColumnWidths(baseTable, 692);

      const spannedTable = buildFourColumnCjkAsciiTable();
      const bannerTr = document.createElement('tr');
      const bannerTd = document.createElement('td');
      bannerTd.colSpan = 4;
      bannerTd.textContent =
        '这是一个横跨全部四列的长文本分组横幅说明，包含大量连续中文与英文架构描述 Architecture & Performance Notes，绝不应该把第一列编号撑成正文列。';
      bannerTr.appendChild(bannerTd);
      spannedTable.tBodies[0].appendChild(bannerTr);

      const spannedLayout = applySmartTableColumnWidths(spannedTable, 692);
      expect(spannedLayout.columns).toHaveLength(4);
      expect(spannedLayout.columns[0].tier).toBe('compact');
      expect(spannedLayout.columns[0].width).toBe(baseLayout.columns[0].width);
      expect(spannedLayout.columns[3].tier).toBe('prose');
      expect(spannedLayout.overflows).toBe(baseLayout.overflows);

      // Spanning banner cell must never be forced to nowrap.
      expect(bannerTd.classList.contains('is-smart-nowrap')).toBe(false);
    });

    it('distributes spanning header width proportionally without exceeding compact tier ceilings', () => {
      const table = document.createElement('table');
      table.innerHTML = `
        <thead>
          <tr>
            <th colspan="2">Performance Metrics</th>
            <th>Details</th>
          </tr>
          <tr>
            <th>A</th>
            <th>B</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>1</td>
            <td>2</td>
            <td>Long prose explanation describing how proportional spanning header distribution keeps compact columns balanced.</td>
          </tr>
        </tbody>
      `;

      const result = computeSmartTableColumnWidths(table, 520);
      expect(result.columns).toHaveLength(3);
      expect(result.columns[0].tier).toBe('compact');
      expect(result.columns[1].tier).toBe('compact');
      expect(result.columns[0].width).toBeLessThanOrEqual(112);
      expect(result.columns[1].width).toBeLessThanOrEqual(112);
      // Combined width of the two compact columns expands to accommodate the spanning header.
      expect(result.columns[0].width + result.columns[1].width).toBeGreaterThanOrEqual(140);
    });

    it('handles tables where columns only appear inside colspan cells', () => {
      const table = document.createElement('table');
      table.innerHTML = `
        <thead>
          <tr>
            <th colspan="2">Combined Header</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td colspan="2">Shared value across two columns</td>
          </tr>
        </tbody>
      `;

      const result = computeSmartTableColumnWidths(table, 400);
      expect(result.columns).toHaveLength(2);
      expect(result.totalWidth).toBe(400);
      expect(result.overflows).toBe(false);
      expect(result.columns[0].width).toBeGreaterThan(0);
      expect(result.columns[1].width).toBeGreaterThan(0);
    });
  });

  describe('caching and batched read-before-write layout', () => {
    it('caches measurements by content signature across re-attaches, identical clones, and resizes, and invalidates on edits', () => {
      clearSmartTableLayoutCache();

      const table = buildComplianceTable();
      const { frameEl, scrollEl } = buildTableFrame(table, 'read');
      defineScrollGeometry(scrollEl, {
        clientWidth: 692,
        scrollWidth: 1120,
        scrollLeft: 0,
      });

      const dispose1 = attachSmartTableFrame(frameEl, {
        getAvailableWidth: () => 692,
      });
      const statsAfterAttach1 = getSmartTableLayoutCacheStats();
      expect(statsAfterAttach1.misses).toBe(1);
      expect(statsAfterAttach1.hits).toBe(0);

      const firstCols = Array.from(
        table.querySelectorAll('colgroup[data-smart-colgroup="true"] > col')
      );
      dispose1();

      // Re-attaching the unchanged table hits cache and reuses existing <col> nodes without DOM churn.
      const dispose2 = attachSmartTableFrame(frameEl, {
        getAvailableWidth: () => 692,
      });
      const statsAfterReattach = getSmartTableLayoutCacheStats();
      expect(statsAfterReattach.misses).toBe(1);
      expect(statsAfterReattach.hits).toBe(1);
      const secondCols = Array.from(
        table.querySelectorAll('colgroup[data-smart-colgroup="true"] > col')
      );
      expect(secondCols[0]).toBe(firstCols[0]);
      dispose2();

      // A separate DOM table with identical content reuses the cached measured model.
      const clonedTable = buildComplianceTable();
      const cloneResult = computeSmartTableColumnWidths(clonedTable, 692);
      expect(cloneResult.columns).toHaveLength(8);
      const statsAfterClone = getSmartTableLayoutCacheStats();
      expect(statsAfterClone.misses).toBe(1);
      expect(statsAfterClone.hits).toBe(2);

      // Resizing the same table to a new width reuses the measured model without re-measuring cells.
      applySmartTableColumnWidths(table, 960);
      const statsAfterResize = getSmartTableLayoutCacheStats();
      expect(statsAfterResize.misses).toBe(1);
      expect(statsAfterResize.hits).toBe(3);

      // Mutating cell text invalidates the content signature and triggers re-measurement.
      const firstCell = table.querySelector('tbody td') as HTMLTableCellElement;
      firstCell.textContent =
        '这是一个被修改后的超长正文段落，用于验证内容签名变更后能够立即失效缓存并重新计算列宽和层级。';
      const updated = applySmartTableColumnWidths(table, 692);
      const statsAfterEdit = getSmartTableLayoutCacheStats();
      expect(statsAfterEdit.misses).toBe(2);
      expect(updated.columns[0].tier).not.toBe('compact');
    });

    it('batches all DOM geometry reads before any DOM writes during attach and scroll', () => {
      const table = buildComplianceTable();
      const { frameEl, scrollEl, xbarEl, trackEl } = buildTableFrame(table, 'read');

      const ops: Array<'read' | 'write'> = [];
      let currentScrollLeft = 0;

      Object.defineProperty(scrollEl, 'clientWidth', {
        configurable: true,
        get: () => {
          ops.push('read');
          return 692;
        },
      });
      Object.defineProperty(scrollEl, 'scrollWidth', {
        configurable: true,
        get: () => {
          ops.push('read');
          return 1120;
        },
      });
      Object.defineProperty(scrollEl, 'scrollLeft', {
        configurable: true,
        get: () => {
          ops.push('read');
          return currentScrollLeft;
        },
        set: (value: number) => {
          ops.push('write');
          currentScrollLeft = value;
        },
      });
      Object.defineProperty(trackEl, 'clientWidth', {
        configurable: true,
        get: () => {
          ops.push('read');
          return 672;
        },
      });

      const origTableInsertBefore = table.insertBefore.bind(table);
      vi.spyOn(table, 'insertBefore').mockImplementation(
        <T extends Node>(node: T, child: Node | null): T => {
          ops.push('write');
          return origTableInsertBefore(node, child);
        }
      );

      const origXbarSetAttr = xbarEl.setAttribute.bind(xbarEl);
      vi.spyOn(xbarEl, 'setAttribute').mockImplementation((name, value) => {
        ops.push('write');
        origXbarSetAttr(name, value);
      });

      const origClassAdd = frameEl.classList.add.bind(frameEl.classList);
      vi.spyOn(frameEl.classList, 'add').mockImplementation((...tokens) => {
        ops.push('write');
        origClassAdd(...tokens);
      });

      const origClassToggle = frameEl.classList.toggle.bind(frameEl.classList);
      vi.spyOn(frameEl.classList, 'toggle').mockImplementation((token, force) => {
        ops.push('write');
        return origClassToggle(token, force);
      });

      const assertNoReadAfterWrite = (log: Array<'read' | 'write'>) => {
        const firstWrite = log.indexOf('write');
        if (firstWrite !== -1) {
          expect(log.slice(firstWrite)).not.toContain('read');
        }
      };

      const dispose = attachSmartTableFrame(frameEl);
      expect(ops).toContain('read');
      expect(ops).toContain('write');
      assertNoReadAfterWrite(ops);

      // Scroll event also performs all reads before any writes.
      ops.length = 0;
      currentScrollLeft = 200;
      scrollEl.dispatchEvent(new Event('scroll'));
      expect(ops).toContain('read');
      expect(ops).toContain('write');
      assertNoReadAfterWrite(ops);

      dispose();
    });
  });

  describe('initialWidth zero-read attach', () => {
    it('lays out columns the same as a measured attach of the same width and skips IntersectionObserver', () => {
      globalThis.ResizeObserver = class MockResizeObserver {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;

      const ioObserveSpy = vi.fn();
      globalThis.IntersectionObserver = class MockIntersectionObserver {
        constructor() {}
        observe = ioObserveSpy;
        unobserve = vi.fn();
        disconnect = vi.fn();
        takeRecords = () => [];
        root = null;
        rootMargin = '';
        thresholds = [];
      } as unknown as typeof IntersectionObserver;

      const measuredTable = buildComplianceTable();
      const measuredFrame = buildTableFrame(measuredTable, 'read');
      defineScrollGeometry(measuredFrame.scrollEl, {
        clientWidth: 692,
        scrollWidth: 1120,
        scrollLeft: 0,
      });
      const disposeMeasured = attachSmartTableFrame(measuredFrame.frameEl);

      const initialTable = buildComplianceTable();
      const initialFrame = buildTableFrame(initialTable, 'read');
      const disposeInitial = attachSmartTableFrame(initialFrame.frameEl, {
        initialWidth: 692,
      });

      const readColWidths = (table: HTMLTableElement) =>
        Array.from(
          table.querySelectorAll<HTMLElement>(
            'colgroup[data-smart-colgroup="true"] > col'
          )
        ).map((col) => col.style.width);
      const readNowrapFlags = (table: HTMLTableElement) =>
        Array.from(table.querySelectorAll<HTMLElement>('th, td')).map((cell) =>
          cell.classList.contains('is-smart-nowrap')
        );

      expect(initialTable.dataset.smartCols).toBe('true');
      expect(initialTable.style.width).toBe(measuredTable.style.width);
      expect(readColWidths(initialTable)).toEqual(readColWidths(measuredTable));
      expect(readNowrapFlags(initialTable)).toEqual(readNowrapFlags(measuredTable));

      expect(initialFrame.frameEl.dataset.overflow).toBe('true');
      expect(initialFrame.frameEl.dataset.canScrollLeft).toBe('false');
      expect(initialFrame.frameEl.dataset.canScrollRight).toBe('true');
      expect(initialFrame.xbarEl.getAttribute('aria-valuenow')).toBe('0');
      expect(initialFrame.thumbEl.style.transform).toBe('translate3d(0px, 0, 0)');
      expect(parseFloat(initialFrame.thumbEl.style.width)).toBeGreaterThanOrEqual(36);
      expect(ioObserveSpy).not.toHaveBeenCalled();

      // Also verify a non-overflowing table produces identical columns and overflow state.
      const narrowMeasured = buildNarrowTable();
      const narrowMeasuredFrame = buildTableFrame(narrowMeasured, 'read');
      defineScrollGeometry(narrowMeasuredFrame.scrollEl, {
        clientWidth: 692,
        scrollWidth: 692,
        scrollLeft: 0,
      });
      const disposeNarrowMeasured = attachSmartTableFrame(narrowMeasuredFrame.frameEl);

      const narrowInitial = buildNarrowTable();
      const narrowInitialFrame = buildTableFrame(narrowInitial, 'read');
      const disposeNarrowInitial = attachSmartTableFrame(narrowInitialFrame.frameEl, {
        initialWidth: 692,
      });

      expect(narrowInitial.style.width).toBe(narrowMeasured.style.width);
      expect(readColWidths(narrowInitial)).toEqual(readColWidths(narrowMeasured));
      expect(narrowInitialFrame.frameEl.dataset.overflow).toBe('false');
      expect(narrowInitialFrame.thumbEl.style.width).toBe('100%');
      expect(narrowInitialFrame.thumbEl.style.transform).toBe('translate3d(0, 0, 0)');
      expect(ioObserveSpy).not.toHaveBeenCalled();

      disposeMeasured();
      disposeInitial();
      disposeNarrowMeasured();
      disposeNarrowInitial();
    });

    it('reads no geometry getters or getComputedStyle during attach with initialWidth', () => {
      globalThis.ResizeObserver = class MockResizeObserver {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;

      const table = buildComplianceTable();
      const { frameEl, scrollEl, xbarEl, trackEl, thumbEl } = buildTableFrame(
        table,
        'read'
      );

      const geometryReads: string[] = [];
      const instrumentElement = (name: string, el: HTMLElement) => {
        for (const prop of [
          'clientWidth',
          'scrollWidth',
          'scrollLeft',
          'offsetWidth',
        ] as const) {
          Object.defineProperty(el, prop, {
            configurable: true,
            get: () => {
              geometryReads.push(`${name}.${prop}`);
              return prop === 'scrollLeft' ? 0 : 692;
            },
          });
        }
        vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
          geometryReads.push(`${name}.getBoundingClientRect`);
          return {
            left: 0,
            right: 692,
            top: 0,
            bottom: 100,
            width: 692,
            height: 100,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        });
      };

      instrumentElement('frameEl', frameEl);
      instrumentElement('scrollEl', scrollEl);
      instrumentElement('table', table);
      instrumentElement('xbarEl', xbarEl);
      instrumentElement('trackEl', trackEl);
      instrumentElement('thumbEl', thumbEl);

      const origGetComputedStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, 'getComputedStyle').mockImplementation((elt, pseudoElt) => {
        geometryReads.push('window.getComputedStyle');
        return origGetComputedStyle(elt, pseudoElt);
      });

      const dispose = attachSmartTableFrame(frameEl, { initialWidth: 692 });

      expect(geometryReads).toEqual([]);
      expect(table.dataset.smartCols).toBe('true');
      expect(
        table.querySelectorAll('colgroup[data-smart-colgroup="true"] > col')
      ).toHaveLength(8);
      expect(frameEl.dataset.overflow).toBe('true');

      dispose();
    });

    it('re-lays out on a ResizeObserver callback with a different width and skips layout on the same width', () => {
      let resizeCallback = null as ResizeObserverCallback | null;
      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;

      const table = buildNarrowTable();
      const { frameEl, scrollEl, trackEl } = buildTableFrame(table, 'read');

      const dispose = attachSmartTableFrame(frameEl, { initialWidth: 692 });

      const getCols = () =>
        Array.from(
          table.querySelectorAll<HTMLElement>(
            'colgroup[data-smart-colgroup="true"] > col'
          )
        );
      const sumWidths = () =>
        getCols().reduce((sum, col) => sum + parseFloat(col.style.width), 0);

      expect(sumWidths()).toBe(692);
      expect(frameEl.dataset.overflow).toBe('false');
      expect(getSmartTableLayoutCacheStats()).toMatchObject({ misses: 1, hits: 0 });
      const firstColRef = getCols()[0];

      // Same width reported by ResizeObserver: does not re-layout, but syncs scrollbar from real metrics.
      defineScrollGeometry(scrollEl, {
        clientWidth: 692,
        scrollWidth: 1000,
        scrollLeft: 0,
      });
      Object.defineProperty(trackEl, 'clientWidth', {
        configurable: true,
        get: () => 672,
      });
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 692 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );

      expect(sumWidths()).toBe(692);
      expect(getCols()[0]).toBe(firstColRef);
      expect(getSmartTableLayoutCacheStats()).toMatchObject({ misses: 1, hits: 0 });
      expect(frameEl.dataset.overflow).toBe('true');
      expect(frameEl.dataset.canScrollRight).toBe('true');

      // Different width (>= 1px) reported by ResizeObserver: re-lays out at the real width.
      defineScrollGeometry(scrollEl, {
        clientWidth: 840,
        scrollWidth: 840,
        scrollLeft: 0,
      });
      resizeCallback?.(
        [
          {
            target: scrollEl,
            contentRect: { width: 840 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver
      );

      expect(sumWidths()).toBe(840);
      expect(getSmartTableLayoutCacheStats()).toMatchObject({ misses: 1, hits: 1 });
      expect(frameEl.dataset.overflow).toBe('false');

      dispose();
    });

    it('keeps getAvailableWidth working on later callbacks when both initialWidth and getAvailableWidth are provided', () => {
      let resizeCallback = null as ResizeObserverCallback | null;
      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;

      const getAvailableWidth = vi.fn(() => 820);
      const table = buildNarrowTable();
      const { frameEl, scrollEl } = buildTableFrame(table, 'livePreview');

      const dispose = attachSmartTableFrame(frameEl, {
        initialWidth: 692,
        getAvailableWidth,
      });

      const sumWidths = () =>
        Array.from(
          table.querySelectorAll<HTMLElement>(
            'colgroup[data-smart-colgroup="true"] > col'
          )
        ).reduce((sum, col) => sum + parseFloat(col.style.width), 0);

      expect(sumWidths()).toBe(692);
      expect(getAvailableWidth).not.toHaveBeenCalled();

      defineScrollGeometry(scrollEl, {
        clientWidth: 820,
        scrollWidth: 820,
        scrollLeft: 0,
      });
      resizeCallback?.([], {} as ResizeObserver);

      expect(getAvailableWidth).toHaveBeenCalledTimes(1);
      expect(sumWidths()).toBe(820);

      dispose();
    });

    it('falls back to normal attach behaviour for invalid initialWidth or missing ResizeObserver', () => {
      globalThis.ResizeObserver = class MockResizeObserver {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;

      const ioObserveSpy = vi.fn();
      globalThis.IntersectionObserver = class MockIntersectionObserver {
        constructor() {}
        observe = ioObserveSpy;
        unobserve = vi.fn();
        disconnect = vi.fn();
        takeRecords = () => [];
        root = null;
        rootMargin = '';
        thresholds = [];
      } as unknown as typeof IntersectionObserver;

      for (const badWidth of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, 0.4]) {
        // With a real measured width, behaves like no option (measures scrollEl.clientWidth).
        const measuredTable = buildNarrowTable();
        const measured = buildTableFrame(measuredTable, 'read');
        defineScrollGeometry(measured.scrollEl, {
          clientWidth: 740,
          scrollWidth: 740,
          scrollLeft: 0,
        });
        const disposeMeasured = attachSmartTableFrame(measured.frameEl, {
          initialWidth: badWidth,
        });
        const cols = Array.from(
          measuredTable.querySelectorAll<HTMLElement>(
            'colgroup[data-smart-colgroup="true"] > col'
          )
        );
        expect(cols.reduce((sum, col) => sum + parseFloat(col.style.width), 0)).toBe(740);
        disposeMeasured();

        // When hidden (width 0), defers layout and sets up IntersectionObserver like no option.
        ioObserveSpy.mockClear();
        const hiddenTable = buildNarrowTable();
        const hidden = buildTableFrame(hiddenTable, 'read');
        defineScrollGeometry(hidden.scrollEl, {
          clientWidth: 0,
          scrollWidth: 0,
          scrollLeft: 0,
        });
        const disposeHidden = attachSmartTableFrame(hidden.frameEl, {
          initialWidth: badWidth,
        });
        expect(hiddenTable.dataset.smartCols).toBeUndefined();
        expect(ioObserveSpy).toHaveBeenCalledWith(hidden.frameEl);
        disposeHidden();
      }

      // Without ResizeObserver, even a valid initialWidth falls back to the normal path.
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
      ioObserveSpy.mockClear();
      const noRoTable = buildNarrowTable();
      const noRo = buildTableFrame(noRoTable, 'read');
      defineScrollGeometry(noRo.scrollEl, {
        clientWidth: 0,
        scrollWidth: 0,
        scrollLeft: 0,
      });
      const disposeNoRo = attachSmartTableFrame(noRo.frameEl, { initialWidth: 692 });
      expect(noRoTable.dataset.smartCols).toBeUndefined();
      expect(ioObserveSpy).toHaveBeenCalledWith(noRo.frameEl);
      disposeNoRo();
    });
  });

  describe('compact mode for narrow AI chat panels', () => {
    it('tunes width buckets to compact chat bounds (44..96 compact, 96..168 medium, 172..256 prose) while leaving standard mode untouched', () => {
      const compactTable = buildComplianceTable();
      const standardTable = buildComplianceTable();

      const compactLayout = computeSmartTableColumnWidths(compactTable, 360, {
        compact: true,
      });
      const standardLayout = computeSmartTableColumnWidths(standardTable, 360);

      expect(compactLayout.availableWidth).toBe(360);
      expect(compactLayout.overflows).toBe(true);
      expect(compactLayout.columns).toHaveLength(8);
      expect(compactLayout.totalWidth).toBeLessThan(standardLayout.totalWidth);

      for (const idx of [0, 1, 2, 5, 6]) {
        const col = compactLayout.columns[idx];
        expect(col.tier).toBe('compact');
        expect(col.width).toBeGreaterThanOrEqual(44);
        expect(col.width).toBeLessThanOrEqual(96);
        expect(col.nowrap).toBe(true);
        expect(col.width).toBeLessThan(standardLayout.columns[idx].width);
      }

      expect(compactLayout.columns[4].tier).toBe('medium');
      expect(compactLayout.columns[4].width).toBeGreaterThanOrEqual(96);
      expect(compactLayout.columns[4].width).toBeLessThanOrEqual(168);

      const proseCol = compactLayout.columns[7];
      expect(proseCol.tier).toBe('prose');
      expect(proseCol.width).toBeGreaterThanOrEqual(196);
      expect(proseCol.width).toBeLessThanOrEqual(256);
      expect(proseCol.nowrap).toBe(false);
      expect(proseCol.width).toBeLessThan(standardLayout.columns[7].width);
    });

    it('fits a 3-column CJK chat table inside a 356px panel without horizontal overflow or bamboo-pole squishing', () => {
      const chatTable = document.createElement('table');
      chatTable.innerHTML = `
        <thead>
          <tr>
            <th>状态</th>
            <th>模块名称</th>
            <th>改动摘要</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>完成</td>
            <td>悬浮面板折叠</td>
            <td>允许在流式回复与权限确认期间点击外部随时收起，并在悬浮球显示待确认角标。</td>
          </tr>
          <tr>
            <td>完成</td>
            <td>表格自适应</td>
            <td>针对窄宽度聊天面板收紧三档列宽，避免短列过宽与长文本挤压成单字竹竿。</td>
          </tr>
        </tbody>
      `;

      const { frameEl, scrollEl } = buildTableFrame(chatTable, 'read');
      defineScrollGeometry(scrollEl, {
        clientWidth: 356,
        scrollWidth: 356,
        scrollLeft: 0,
      });

      const dispose = attachSmartTableFrame(frameEl, {
        compact: true,
        getAvailableWidth: () => 356,
      });

      expect(chatTable.dataset.smartCols).toBe('true');
      expect(chatTable.style.width).toBe('100%');
      expect(frameEl.dataset.overflow).toBe('false');

      const cols = Array.from(
        chatTable.querySelectorAll<HTMLElement>(
          'colgroup[data-smart-colgroup="true"] > col'
        )
      );
      expect(cols).toHaveLength(3);
      const widths = cols.map((col) => parseFloat(col.style.width));
      expect(widths.reduce((sum, w) => sum + w, 0)).toBe(356);
      expect(widths[0]).toBeGreaterThanOrEqual(44);
      expect(widths[0]).toBeLessThanOrEqual(96);
      expect(widths[2]).toBeGreaterThanOrEqual(148);

      dispose();
    });

    it('isolates compact and standard cache entries in measuredModelCache and tableDomCache', () => {
      clearSmartTableLayoutCache();

      const tableA = buildComplianceTable();
      const tableB = buildComplianceTable();

      const stdLayout = computeSmartTableColumnWidths(tableA, 692);
      const cmpLayout = computeSmartTableColumnWidths(tableB, 692, {
        compact: true,
      });

      const stats = getSmartTableLayoutCacheStats();
      expect(stats.misses).toBe(2);
      expect(stats.size).toBe(2);
      expect(stdLayout.columns[7].width).toBeGreaterThanOrEqual(280);
      expect(cmpLayout.columns[7].width).toBeLessThanOrEqual(256);

      // Applying standard then compact on the exact same HTMLTableElement must re-commit <col> widths
      applySmartTableColumnWidths(tableA, 692);
      const stdCol7 = (
        tableA.querySelectorAll('colgroup[data-smart-colgroup="true"] > col')[7] as HTMLElement
      ).style.width;
      expect(parseFloat(stdCol7)).toBeGreaterThanOrEqual(280);

      applySmartTableColumnWidths(tableA, 692, { compact: true });
      const cmpCol7 = (
        tableA.querySelectorAll('colgroup[data-smart-colgroup="true"] > col')[7] as HTMLElement
      ).style.width;
      expect(parseFloat(cmpCol7)).toBeLessThanOrEqual(256);
    });
  });
});
