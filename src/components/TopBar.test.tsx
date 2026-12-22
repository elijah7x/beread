import type { CSSProperties } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useVaultStore } from '../stores/vaultStore';
import { TopBar } from './TopBar';

describe('TopBar TB3 equal-width tabs, overflow popover, and IC1 menus', () => {
  afterEach(() => {
    cleanup();
    useVaultStore.setState({ shortcutOverrides: {} });
  });

  const baseProps = {
    vaultPath: '/vault',
    vaultName: 'Test Vault',
    activeFilePath: '/vault/notes/hello.md',
    openTabs: ['/vault/notes/hello.md', '/vault/readme.md'],
    pinnedTabs: [] as string[],
    leftSidebarOpen: true,
    viewMode: 'read' as const,
    hidden: false,
    scrolled: false,
    isVaultSwitcherOpen: false,
    onSelectTab: vi.fn(),
    onCloseTab: vi.fn(),
    onToggleFocusMode: vi.fn(),
    onToggleLeftSidebar: vi.fn(),
    onSelectViewMode: vi.fn(),
    onOpenQuickSwitcher: vi.fn(),
    onOpenSettings: vi.fn(),
  };

  it('renders single-tab inline strip with zero breadcrumbs and supports tab context menu', () => {
    const onCopyPath = vi.fn();
    const onTogglePinTab = vi.fn();
    const onCloseTab = vi.fn();
    const onContextMenuOpenChange = vi.fn();

    const { container } = render(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md']}
        onCopyPath={onCopyPath}
        onTogglePinTab={onTogglePinTab}
        onCloseTab={onCloseTab}
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );

    expect(container.querySelector('.beread-topbar-breadcrumb')).toBeNull();
    expect(screen.queryByRole('navigation', { name: '文档路径' })).toBeNull();

    const header = container.querySelector('.beread-topbar');
    const wrap = container.querySelector('.beread-inline-tabs-wrap');
    expect(header?.getAttribute('data-single-tab')).toBe('true');
    expect(wrap?.getAttribute('data-single-tab')).toBe('true');

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(1);
    expect(tabs[0].classList.contains('is-active')).toBe(true);
    expect(tabs[0].querySelector('.beread-inline-tab-title')?.textContent).toBe('hello');
    expect(container.querySelector('.beread-topbar-drag-spacer[data-tauri-drag-region]')).toBeTruthy();

    // Dedicated Tab Manager button sits at leading start of .beread-topbar-right without count badge in single-tab mode
    const topbarRight = container.querySelector('.beread-topbar-right') as HTMLElement;
    const listBtn = within(topbarRight).getByRole('button', { name: '所有已打开页签' });
    expect(topbarRight.firstElementChild).toBe(listBtn);
    expect(listBtn.nextElementSibling?.classList.contains('beread-topbar-tabs-divider')).toBe(true);
    expect(listBtn.querySelector('.beread-inline-tabs-count')).toBeNull();
    const listBtnSvg = listBtn.querySelector('svg');
    expect(listBtnSvg).toBeTruthy();
    expect(listBtnSvg?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(listBtnSvg?.getAttribute('width')).toBe('15');
    expect(container.querySelector('.beread-inline-tabs-actions .beread-inline-tabs-list-btn')).toBeNull();

    fireEvent.contextMenu(tabs[0], { clientX: 200, clientY: 18 });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(onContextMenuOpenChange).toHaveBeenCalledWith(true);
    expect(
      (screen.getByRole('menuitem', { name: '关闭其他页签' }) as HTMLButtonElement).disabled
    ).toBe(true);

    fireEvent.click(screen.getByRole('menuitem', { name: '复制相对路径' }));
    expect(onCopyPath).toHaveBeenCalledWith('/vault/notes/hello.md', 'relative');

    fireEvent.contextMenu(tabs[0], { clientX: 200, clientY: 18 });
    fireEvent.click(screen.getByRole('menuitem', { name: '复制绝对路径' }));
    expect(onCopyPath).toHaveBeenCalledWith('/vault/notes/hello.md', 'absolute');

    fireEvent.contextMenu(tabs[0], { clientX: 200, clientY: 18 });
    fireEvent.click(screen.getByRole('menuitem', { name: '固定页签' }));
    expect(onTogglePinTab).toHaveBeenCalledWith('/vault/notes/hello.md');
  });

  it('omits compact vault trigger when left sidebar is collapsed while keeping expand button and Cmd+O popover mounted', () => {
    const onToggleLeftSidebar = vi.fn();
    const prevSwitcherOpen = useVaultStore.getState().isVaultSwitcherOpen;
    const prevRefresh = useVaultStore.getState().refreshVaultSummaries;

    const { container, rerender } = render(
      <TopBar
        {...baseProps}
        leftSidebarOpen={false}
        openTabs={['/vault/notes/hello.md']}
        onToggleLeftSidebar={onToggleLeftSidebar}
      />
    );

    expect(container.querySelector('.beread-topbar-breadcrumb')).toBeNull();
    expect(container.querySelector('.beread-topbar-vault-trigger')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Test Vault' })).toBeNull();
    expect(
      container.querySelector('.beread-topbar-left .beread-topbar-tabs-divider')
    ).toBeNull();

    const expandBtn = screen.getByRole('button', { name: '展开侧栏' });
    expect(expandBtn.tabIndex).toBe(0);
    fireEvent.click(expandBtn);
    expect(onToggleLeftSidebar).toHaveBeenCalledTimes(1);

    // Cmd+O still opens VaultSwitcherPopover when left sidebar is collapsed
    useVaultStore.setState({
      isVaultSwitcherOpen: true,
      refreshVaultSummaries: vi.fn().mockResolvedValue(undefined),
    });
    try {
      rerender(
        <TopBar
          {...baseProps}
          leftSidebarOpen={false}
          isVaultSwitcherOpen
          openTabs={['/vault/notes/hello.md']}
          onToggleLeftSidebar={onToggleLeftSidebar}
        />
      );
      expect(screen.getByRole('dialog', { name: '切换仓库' })).toBeTruthy();
    } finally {
      useVaultStore.setState({
        isVaultSwitcherOpen: prevSwitcherOpen,
        refreshVaultSummaries: prevRefresh,
      });
    }
  });

  it('opens context menu on multi-tab right-click and triggers onCopyPath relative/absolute', () => {
    const onCopyPath = vi.fn();
    const onRevealInFinder = vi.fn();
    const onTogglePinTab = vi.fn();
    const onCloseOtherTabs = vi.fn();
    const onContextMenuOpenChange = vi.fn();

    const { container } = render(
      <TopBar
        {...baseProps}
        onCopyPath={onCopyPath}
        onRevealInFinder={onRevealInFinder}
        onTogglePinTab={onTogglePinTab}
        onCloseOtherTabs={onCloseOtherTabs}
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );

    expect(container.querySelector('.beread-topbar')?.getAttribute('data-single-tab')).toBe('false');
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);

    fireEvent.contextMenu(tabs[1], { clientX: 120, clientY: 24 });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(onContextMenuOpenChange).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('menuitem', { name: '复制相对路径' }));
    expect(onCopyPath).toHaveBeenCalledWith('/vault/readme.md', 'relative');

    fireEvent.contextMenu(tabs[1], { clientX: 120, clientY: 24 });
    fireEvent.click(screen.getByRole('menuitem', { name: '复制绝对路径' }));
    expect(onCopyPath).toHaveBeenCalledWith('/vault/readme.md', 'absolute');
  });

  it('renders equal-width TB3 tabs in openTabs order with Scheme A pin micro-dot, zero-jitter close overlay, and + fallback', () => {
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onTogglePinTab = vi.fn();
    const onOpenNewTab = vi.fn();
    const onOpenQuickSwitcher = vi.fn();

    const { container, rerender } = render(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md', '/vault/readme.md']}
        pinnedTabs={['/vault/readme.md']}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onTogglePinTab={onTogglePinTab}
        onOpenNewTab={onOpenNewTab}
        onOpenQuickSwitcher={onOpenQuickSwitcher}
      />
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs[0].dataset.tabPath).toBe('/vault/notes/hello.md');
    expect(tabs[0].classList.contains('is-pinned')).toBe(false);
    expect(tabs[1].dataset.tabPath).toBe('/vault/readme.md');
    expect(tabs[1].classList.contains('is-pinned')).toBe(true);
    expect(container.querySelector('.beread-inline-tabs-group-sep')).toBeNull();

    // Pinned tab renders title first, followed by right-side micro-dot unpin button (no SVG pushpin or close button)
    const pinnedTitle = tabs[1].querySelector('.beread-inline-tab-title');
    expect(pinnedTitle?.textContent).toBe('readme');
    const unpinBtn = within(tabs[1]).getByRole('button', { name: '取消固定 readme' });
    expect(tabs[1].firstElementChild).toBe(pinnedTitle);
    expect(tabs[1].lastElementChild).toBe(unpinBtn);
    expect(unpinBtn.getAttribute('title')).toBe('已固定 · 点击取消固定');
    expect(unpinBtn.querySelector('.beread-inline-tab-pin-dot')).toBeTruthy();
    expect(unpinBtn.querySelector('svg')).toBeNull();
    expect(within(tabs[1]).queryByRole('button', { name: '关闭 readme' })).toBeNull();
    fireEvent.click(unpinBtn);
    expect(onTogglePinTab).toHaveBeenCalledWith('/vault/readme.md');
    expect(onSelectTab).not.toHaveBeenCalled();

    // Unpinned tab uses .beread-inline-tab-title and direct .beread-inline-tab-close overlay
    expect(tabs[0].querySelector('.beread-inline-tab-title')?.textContent).toBe('hello');
    expect(tabs[0].querySelector('.beread-inline-tab-tail')).toBeNull();
    const closeBtn = within(tabs[0]).getByRole('button', { name: '关闭 hello' });
    fireEvent.click(closeBtn);
    expect(onCloseTab).toHaveBeenCalledWith('/vault/notes/hello.md');
    expect(onSelectTab).not.toHaveBeenCalled();

    // Double-clicking an unpinned tab toggles pin
    fireEvent.doubleClick(tabs[0]);
    expect(onTogglePinTab).toHaveBeenCalledWith('/vault/notes/hello.md');

    // New tab (+) button calls onOpenNewTab when provided
    fireEvent.click(screen.getByRole('button', { name: '在新标签页打开文档' }));
    expect(onOpenNewTab).toHaveBeenCalledTimes(1);
    expect(onOpenQuickSwitcher).not.toHaveBeenCalled();

    // Falls back to onOpenQuickSwitcher when onOpenNewTab is omitted
    rerender(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md', '/vault/readme.md']}
        pinnedTabs={['/vault/readme.md']}
        onOpenQuickSwitcher={onOpenQuickSwitcher}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '在新标签页打开文档' }));
    expect(onOpenQuickSwitcher).toHaveBeenCalledTimes(1);
  });

  it('allows free drag-reorder across pinned and unpinned tabs', () => {
    const onReorderTabs = vi.fn();

    const { container } = render(
      <TopBar
        {...baseProps}
        activeFilePath="/vault/notes/hello.md"
        openTabs={[
          '/vault/readme.md',
          '/vault/notes/hello.md',
          '/vault/specs/typography.md',
        ]}
        pinnedTabs={['/vault/readme.md']}
        onReorderTabs={onReorderTabs}
      />
    );

    const makeRect = (left: number, right: number): DOMRect =>
      ({
        left,
        right,
        top: 8,
        bottom: 38,
        width: right - left,
        height: 30,
        x: left,
        y: 8,
        toJSON: () => ({}),
      }) as DOMRect;

    const strip = container.querySelector('.beread-inline-tabs-strip') as HTMLDivElement;
    strip.getBoundingClientRect = () => makeRect(0, 660);

    const tabs = screen.getAllByRole('tab');
    tabs[0].getBoundingClientRect = () => makeRect(0, 220);
    tabs[1].getBoundingClientRect = () => makeRect(220, 440);
    tabs[2].getBoundingClientRect = () => makeRect(440, 660);

    const dispatchPointer = (
      target: Window | Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
      clientY = 20
    ) => {
      fireEvent(
        target,
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX,
          clientY,
        })
      );
    };

    // Drag pinned tab across unpinned tabs to after the last unpinned tab
    dispatchPointer(tabs[0], 'pointerdown', 60);
    dispatchPointer(window, 'pointermove', 600);
    dispatchPointer(window, 'pointerup', 600);
    expect(onReorderTabs).toHaveBeenNthCalledWith(
      1,
      '/vault/readme.md',
      '/vault/specs/typography.md',
      true
    );

    // Drag unpinned tab before the pinned tab
    dispatchPointer(tabs[1], 'pointerdown', 300);
    dispatchPointer(window, 'pointermove', 40);
    dispatchPointer(window, 'pointerup', 40);
    expect(onReorderTabs).toHaveBeenNthCalledWith(
      2,
      '/vault/notes/hello.md',
      '/vault/readme.md',
      false
    );
  });

  it('protects pinned tabs from middle-click close while closing unpinned tabs', () => {
    const onCloseTab = vi.fn();

    render(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md', '/vault/readme.md']}
        pinnedTabs={['/vault/readme.md']}
        onCloseTab={onCloseTab}
      />
    );

    const tabs = screen.getAllByRole('tab');
    const unpinnedTab = tabs[0];
    const pinnedTab = tabs[1];

    const pinnedAuxEvent = new MouseEvent('auxclick', {
      bubbles: true,
      cancelable: true,
      button: 1,
    });
    fireEvent(pinnedTab, pinnedAuxEvent);
    expect(pinnedAuxEvent.defaultPrevented).toBe(true);
    expect(onCloseTab).not.toHaveBeenCalled();

    const unpinnedAuxEvent = new MouseEvent('auxclick', {
      bubbles: true,
      cancelable: true,
      button: 1,
    });
    fireEvent(unpinnedTab, unpinnedAuxEvent);
    expect(unpinnedAuxEvent.defaultPrevented).toBe(true);
    expect(onCloseTab).toHaveBeenCalledTimes(1);
    expect(onCloseTab).toHaveBeenCalledWith('/vault/notes/hello.md');
  });

  it('tracks horizontal overflow fade flags, converts wheel deltaY, and shows tabular overflow badge', () => {
    const manyTabs = Array.from({ length: 12 }, (_, idx) => `/vault/docs/doc-${idx + 1}.md`);
    const scrollIntoViewMock = vi.fn();

    const { container, rerender } = render(
      <TopBar
        {...baseProps}
        activeFilePath={manyTabs[0]}
        openTabs={manyTabs}
      />
    );

    const wrap = container.querySelector('.beread-inline-tabs-wrap') as HTMLElement;
    const strip = container.querySelector('.beread-inline-tabs-strip') as HTMLDivElement;
    expect(wrap).toBeTruthy();
    expect(strip).toBeTruthy();

    let scrollLeftValue = 0;
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 1400 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 420 });
    Object.defineProperty(strip, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeftValue,
      set: (v: number) => {
        scrollLeftValue = v;
      },
    });

    fireEvent.scroll(strip);
    expect(wrap.getAttribute('data-can-scroll-left')).toBe('false');
    expect(wrap.getAttribute('data-can-scroll-right')).toBe('true');

    const listBtn = screen.getByRole('button', { name: '所有已打开页签' });
    expect(listBtn.querySelector('.beread-inline-tabs-count')?.textContent).toBe('12');

    // Vertical wheel over strip scrolls horizontally and updates left/right fade flags
    fireEvent.wheel(strip, { deltaY: 160, deltaX: 0 });
    expect(scrollLeftValue).toBe(160);
    expect(wrap.getAttribute('data-can-scroll-left')).toBe('true');
    expect(wrap.getAttribute('data-can-scroll-right')).toBe('true');

    // Auto-scroll active tab into view when activeFilePath changes
    const targetTab = container.querySelector(
      `.beread-inline-tab[data-tab-path="${manyTabs[5]}"]`
    ) as HTMLElement;
    targetTab.scrollIntoView = scrollIntoViewMock;

    rerender(
      <TopBar
        {...baseProps}
        activeFilePath={manyTabs[5]}
        openTabs={manyTabs}
      />
    );
    expect(scrollIntoViewMock).toHaveBeenCalled();
  });

  it('renders dedicated TabsOverviewIcon tab manager button in .beread-topbar-right with multi-tab count badge', () => {
    const { container, rerender } = render(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md', '/vault/readme.md']}
      />
    );

    const topbarRight = container.querySelector('.beread-topbar-right') as HTMLElement;
    const listBtn = within(topbarRight).getByRole('button', { name: '所有已打开页签' });
    expect(topbarRight.firstElementChild).toBe(listBtn);
    expect(listBtn.nextElementSibling?.classList.contains('beread-topbar-tabs-divider')).toBe(true);
    expect(container.querySelector('.beread-inline-tabs-actions .beread-inline-add-btn')).toBeTruthy();
    expect(container.querySelector('.beread-inline-tabs-actions .beread-inline-tabs-list-btn')).toBeNull();

    // Renders bespoke 24x24 TabsOverviewIcon (back card path + duotone front card rect + accent header line)
    const svg = listBtn.querySelector('svg');
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg?.getAttribute('width')).toBe('15');
    expect(svg?.querySelectorAll('rect')).toHaveLength(2);
    expect(svg?.querySelector('.beread-ic-tone-subtle')).toBeTruthy();
    expect(svg?.querySelector('.beread-ic-hier')).toBeTruthy();

    // Shows count pill whenever openTabs.length > 1 (even without horizontal overflow)
    expect(listBtn.querySelector('.beread-inline-tabs-count')?.textContent).toBe('2');

    // Omits count pill in single-tab mode
    rerender(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md']}
      />
    );
    expect(listBtn.querySelector('.beread-inline-tabs-count')).toBeNull();
  });

  it('opens searchable all-tabs popover via tab manager button, filters by title/folder, activates, and closes tabs', () => {
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onContextMenuOpenChange = vi.fn();

    render(
      <TopBar
        {...baseProps}
        activeFilePath="/vault/notes/hello.md"
        openTabs={[
          '/vault/notes/hello.md',
          '/vault/specs/typography.md',
          '/vault/readme.md',
        ]}
        pinnedTabs={['/vault/readme.md']}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );

    const listBtn = screen.getByRole('button', { name: '所有已打开页签' });
    expect(listBtn.getAttribute('aria-expanded')).toBe('false');
    expect(listBtn.classList.contains('is-active')).toBe(false);
    expect(listBtn.querySelector('.beread-inline-tabs-count')?.textContent).toBe('3');

    fireEvent.click(listBtn);
    expect(listBtn.getAttribute('aria-expanded')).toBe('true');
    expect(listBtn.classList.contains('is-active')).toBe(true);
    expect(onContextMenuOpenChange).toHaveBeenCalledWith(true);

    const popover = screen.getByRole('dialog', { name: '所有已打开页签' });
    const listbox = within(popover).getByRole('listbox', { name: '已打开页签列表' });
    const initialOptions = within(listbox).getAllByRole('option');
    expect(initialOptions).toHaveLength(3);
    // Preserves openTabs in-place ordering; active tab has aria-selected="true" and active class
    expect(initialOptions[0].dataset.tabPath).toBe('/vault/notes/hello.md');
    expect(initialOptions[0].getAttribute('aria-selected')).toBe('true');
    expect(initialOptions[0].classList.contains('is-active')).toBe(true);
    expect(initialOptions[0].querySelector('.beread-tabs-popover-folder')?.textContent).toBe('notes');

    expect(initialOptions[1].dataset.tabPath).toBe('/vault/specs/typography.md');

    // Pinned tab keeps its in-place slot and renders micro-dot pin badge without SVG pushpin
    expect(initialOptions[2].dataset.tabPath).toBe('/vault/readme.md');
    const popoverPin = initialOptions[2].querySelector('.beread-tabs-popover-pin');
    expect(popoverPin).toBeTruthy();
    expect(popoverPin?.querySelector('.beread-tabs-popover-pin-dot')).toBeTruthy();
    expect(popoverPin?.querySelector('svg')).toBeNull();
    expect(initialOptions[2].querySelector('.beread-tabs-popover-folder')?.textContent).toBe('Test Vault');

    // Filter by parent folder name
    const searchInput = within(popover).getByRole('textbox', { name: '搜索已打开页签' });
    fireEvent.change(searchInput, { target: { value: 'specs' } });

    const filteredOptions = within(popover).getAllByRole('option');
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0].dataset.tabPath).toBe('/vault/specs/typography.md');
    expect(popover.querySelector('.beread-tabs-popover-meta')?.textContent).toBe('1/3');

    // Hover close button closes tab without activating
    fireEvent.click(within(filteredOptions[0]).getByRole('button', { name: '关闭 typography' }));
    expect(onCloseTab).toHaveBeenCalledWith('/vault/specs/typography.md');
    expect(onSelectTab).not.toHaveBeenCalled();

    // Unmatched search shows empty message
    fireEvent.change(searchInput, { target: { value: 'nonexistent-query' } });
    expect(within(popover).getByText('未找到匹配的已打开页签')).toBeTruthy();

    // Clear search and click an option to activate and close popover
    fireEvent.change(searchInput, { target: { value: 'readme' } });
    const readmeOption = within(popover).getByRole('option');
    fireEvent.click(readmeOption);
    expect(onSelectTab).toHaveBeenCalledWith('/vault/readme.md');
    expect(screen.queryByRole('dialog', { name: '所有已打开页签' })).toBeNull();
    expect(onContextMenuOpenChange).toHaveBeenLastCalledWith(false);

    // Reopen and verify Escape closes popover
    fireEvent.click(listBtn);
    expect(screen.getByRole('dialog', { name: '所有已打开页签' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '所有已打开页签' })).toBeNull();
  });

  it('omits back/forward navigation buttons and dirty blue dots', () => {
    const { container } = render(
      <TopBar
        {...baseProps}
        openTabs={['/vault/notes/hello.md', '/vault/readme.md']}
        pinnedTabs={['/vault/readme.md']}
      />
    );

    expect(container.querySelector('.beread-topbar-nav-group')).toBeNull();
    expect(screen.queryByRole('button', { name: '后退' })).toBeNull();
    expect(screen.queryByRole('button', { name: '前进' })).toBeNull();
    expect(container.querySelector('.beread-inline-tab-dirty')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '所有已打开页签' }));
    const popover = screen.getByRole('dialog', { name: '所有已打开页签' });
    expect(popover.querySelector('.beread-tabs-popover-dirty')).toBeNull();
  });

  it('displays condensed scratch workspace subtitle in tabs popover and dismisses via capture-phase pointerdown or window blur', () => {
    render(
      <TopBar
        {...baseProps}
        activeFilePath="/Users/alice/Desktop/scratch-note.md"
        openTabs={['/vault/notes/hello.md', '/Users/alice/Desktop/scratch-note.md']}
      />
    );

    const listBtn = screen.getByRole('button', { name: '所有已打开页签' });
    fireEvent.click(listBtn);

    const popover = screen.getByRole('dialog', { name: '所有已打开页签' });
    const scratchOption = popover.querySelector(
      '[data-tab-path="/Users/alice/Desktop/scratch-note.md"]'
    ) as HTMLElement;
    expect(scratchOption).toBeTruthy();
    expect(scratchOption.querySelector('.beread-tabs-popover-folder')?.textContent).toBe(
      '临时工作区 · ~/Desktop'
    );

    // Capture-phase pointerdown outside popover dismisses it even when a child stops bubble propagation
    const outsideTarget = document.createElement('div');
    outsideTarget.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    document.body.appendChild(outsideTarget);
    try {
      fireEvent.pointerDown(outsideTarget);
      expect(screen.queryByRole('dialog', { name: '所有已打开页签' })).toBeNull();
    } finally {
      outsideTarget.remove();
    }

    // Reopen and verify window blur dismisses popover
    fireEvent.click(listBtn);
    expect(screen.getByRole('dialog', { name: '所有已打开页签' })).toBeTruthy();
    fireEvent(window, new Event('blur'));
    expect(screen.queryByRole('dialog', { name: '所有已打开页签' })).toBeNull();
  });

  it('opens unified more menu with IC1 icons on every item and triggers all actions', () => {
    const onOpenQuickSwitcher = vi.fn();
    const onToggleFocusMode = vi.fn();
    const onCopyRichText = vi.fn();
    const onExportHtml = vi.fn();
    const onExportPdf = vi.fn();
    const onOpenSettings = vi.fn();

    render(
      <TopBar
        {...baseProps}
        onOpenQuickSwitcher={onOpenQuickSwitcher}
        onToggleFocusMode={onToggleFocusMode}
        onCopyRichText={onCopyRichText}
        onExportHtml={onExportHtml}
        onExportPdf={onExportPdf}
        onOpenSettings={onOpenSettings}
      />
    );

    const moreBtn = screen.getByRole('button', { name: '更多操作' });
    fireEvent.click(moreBtn);

    const menu = screen.getByRole('menu', { name: '更多操作菜单' });
    const expectedLabels = [
      '快速打开文档…',
      '专注模式',
      '复制为富文本',
      '导出 HTML…',
      '导出 PDF…',
      '设置…',
    ];

    for (const label of expectedLabels) {
      const item = within(menu).getByRole('menuitem', { name: label });
      const svg = item.querySelector('.beread-popover-icon svg');
      expect(svg).toBeTruthy();
      expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
    }

    fireEvent.click(within(menu).getByRole('menuitem', { name: '快速打开文档…' }));
    expect(onOpenQuickSwitcher).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '专注模式' }));
    expect(onToggleFocusMode).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '复制为富文本' }));
    expect(onCopyRichText).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 HTML…' }));
    expect(onExportHtml).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 PDF…' }));
    expect(onExportPdf).toHaveBeenCalledTimes(1);

    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '设置…' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('reflects focusMode, update availability, and disabled export items in the more menu', () => {
    render(
      <TopBar
        {...baseProps}
        activeFilePath={null}
        focusMode
        hasUpdateAvailable
      />
    );

    const moreBtn = screen.getByRole('button', { name: '更多操作（发现新版本）' });
    fireEvent.click(moreBtn);

    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '退出专注模式' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: '设置（发现新版本）…' })).toBeTruthy();
    expect(
      (within(menu).getByRole('menuitem', { name: '复制为富文本' }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (within(menu).getByRole('menuitem', { name: '导出 HTML…' }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (within(menu).getByRole('menuitem', { name: '导出 PDF…' }) as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('renders hover-expandable mode radio buttons with data-active-mode and invokes onSelectViewMode', () => {
    const onSelectViewMode = vi.fn();

    const { rerender } = render(
      <TopBar {...baseProps} viewMode="read" onSelectViewMode={onSelectViewMode} />
    );

    const group = screen.getByRole('radiogroup', { name: '视图模式' });
    expect(group.getAttribute('data-active-mode')).toBe('read');
    const readRadio = within(group).getByRole('radio', { name: '阅读模式' });
    const editRadio = within(group).getByRole('radio', { name: '可视化编辑' });
    const sourceRadio = within(group).getByRole('radio', { name: '源码模式' });

    expect(readRadio.getAttribute('aria-checked')).toBe('true');
    expect(editRadio.getAttribute('aria-checked')).toBe('false');
    expect(sourceRadio.getAttribute('aria-checked')).toBe('false');
    expect(readRadio.getAttribute('title')).toContain('⌘1');
    expect(editRadio.getAttribute('title')).toContain('⌘2');
    expect(sourceRadio.getAttribute('title')).toContain('⌘3');

    fireEvent.click(editRadio);
    fireEvent.click(sourceRadio);
    expect(onSelectViewMode).toHaveBeenNthCalledWith(1, 'edit');
    expect(onSelectViewMode).toHaveBeenNthCalledWith(2, 'source');

    rerender(
      <TopBar {...baseProps} viewMode="edit" onSelectViewMode={onSelectViewMode} />
    );
    expect(group.getAttribute('data-active-mode')).toBe('edit');
  });

  it('triggers hover callbacks and simple tab pointerdowns without layout reads', () => {
    const onHoverChange = vi.fn();
    const { container } = render(
      <TopBar {...baseProps} onHoverChange={onHoverChange} />
    );

    const header = container.querySelector('.beread-topbar') as HTMLElement;
    const tabs = screen.getAllByRole('tab');
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    try {
      fireEvent.mouseEnter(header);
      fireEvent.mouseLeave(header);
      expect(onHoverChange).toHaveBeenNthCalledWith(1, true);
      expect(onHoverChange).toHaveBeenNthCalledWith(2, false);
      expect(rectSpy).not.toHaveBeenCalled();

      fireEvent.pointerDown(tabs[1], { button: 0, clientX: 100 });
      fireEvent.pointerUp(window);
      expect(rectSpy).not.toHaveBeenCalled();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('updates button tooltips and more-menu shortcut badges dynamically from shortcutOverrides and omits them when unbound', () => {
    useVaultStore.setState({
      shortcutOverrides: {
        toggleLeftSidebar: 'Mod+Alt+KeyB',
        newTab: 'Mod+Shift+KeyT',
        viewModeRead: 'Mod+Shift+Digit1',
        viewModeEdit: null,
        quickSwitcher: 'Mod+KeyK',
        toggleFocusMode: null,
        copyRichText: 'Mod+Alt+KeyC',
        exportPdf: null,
        toggleSettings: 'Mod+Semicolon',
      },
    });

    render(
      <TopBar
        {...baseProps}
        leftSidebarOpen={false}
        viewMode="read"
      />
    );

    const expandBtn = screen.getByRole('button', { name: '展开侧栏' });
    expect(expandBtn.getAttribute('title')).toBe('展开侧栏 (⌘⌥B)');

    const newTabBtn = screen.getByRole('button', { name: '在新标签页打开文档' });
    expect(newTabBtn.getAttribute('title')).toBe('在新标签页打开文档 (⌘⇧T)');

    const group = screen.getByRole('radiogroup', { name: '视图模式' });
    const readRadio = within(group).getByRole('radio', { name: '阅读模式' });
    const editRadio = within(group).getByRole('radio', { name: '可视化编辑' });
    const sourceRadio = within(group).getByRole('radio', { name: '源码模式' });
    expect(readRadio.getAttribute('title')).toBe('阅读模式 · ⌘⇧1');
    expect(editRadio.getAttribute('title')).toBe('可视化编辑');
    expect(sourceRadio.getAttribute('title')).toBe('源码模式 · ⌘3');

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    const menu = screen.getByRole('menu', { name: '更多操作菜单' });

    const quickItem = within(menu).getByRole('menuitem', { name: '快速打开文档…' });
    expect(quickItem.querySelector('.beread-popover-shortcut')?.textContent).toBe('⌘K');

    const focusItem = within(menu).getByRole('menuitem', { name: '专注模式' });
    expect(focusItem.querySelector('.beread-popover-shortcut')).toBeNull();

    const copyItem = within(menu).getByRole('menuitem', { name: '复制为富文本' });
    expect(copyItem.querySelector('.beread-popover-shortcut')?.textContent).toBe('⌘⌥C');

    const pdfItem = within(menu).getByRole('menuitem', { name: '导出 PDF…' });
    expect(pdfItem.querySelector('.beread-popover-shortcut')).toBeNull();

    const settingsItem = within(menu).getByRole('menuitem', { name: '设置…' });
    expect(settingsItem.querySelector('.beread-popover-shortcut')?.textContent).toBe('⌘;');
  });

  it('applies .is-hidden to the topbar when hidden is true', () => {
    const { container, rerender } = render(<TopBar {...baseProps} hidden={false} />);
    const header = container.querySelector('.beread-topbar');
    expect(header?.classList.contains('is-hidden')).toBe(false);

    rerender(<TopBar {...baseProps} hidden />);
    expect(container.querySelector('.beread-topbar')?.classList.contains('is-hidden')).toBe(true);
  });

  it('automatically closes open tabs popover and context menu when settingsOpen becomes true', () => {
    const onContextMenuOpenChange = vi.fn();
    const { rerender } = render(
      <TopBar
        {...baseProps}
        settingsOpen={false}
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );

    const listBtn = screen.getByRole('button', { name: '所有已打开页签' });
    fireEvent.click(listBtn);
    expect(screen.getByRole('dialog', { name: '所有已打开页签' })).toBeTruthy();
    expect(onContextMenuOpenChange).toHaveBeenLastCalledWith(true);

    rerender(
      <TopBar
        {...baseProps}
        settingsOpen
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );
    expect(screen.queryByRole('dialog', { name: '所有已打开页签' })).toBeNull();
    expect(onContextMenuOpenChange).toHaveBeenLastCalledWith(false);

    rerender(
      <TopBar
        {...baseProps}
        settingsOpen={false}
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );
    const tabs = screen.getAllByRole('tab');
    fireEvent.contextMenu(tabs[0], { clientX: 200, clientY: 18 });
    expect(screen.getByRole('menu', { name: '文档操作菜单' })).toBeTruthy();
    expect(onContextMenuOpenChange).toHaveBeenLastCalledWith(true);

    rerender(
      <TopBar
        {...baseProps}
        settingsOpen
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onContextMenuOpenChange).toHaveBeenLastCalledWith(false);

    rerender(
      <TopBar
        {...baseProps}
        settingsOpen={false}
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    expect(screen.getByRole('menu', { name: '更多操作菜单' })).toBeTruthy();

    rerender(
      <TopBar
        {...baseProps}
        settingsOpen
        onContextMenuOpenChange={onContextMenuOpenChange}
      />
    );
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onContextMenuOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('keeps top-right view mode switcher and more actions button rendered and interactive when assistant sidebar is open in docked or floating mode', () => {
    const onSelectViewMode = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenQuickSwitcher = vi.fn();
    const manyTabs = Array.from({ length: 8 }, (_, idx) => `/vault/docs/note-${idx + 1}.md`);

    const renderInShell = (shellClassName: string, viewMode: 'read' | 'edit' | 'source' = 'read') => (
      <div
        className={shellClassName}
        style={{ '--ai-dock-w': '388px' } as CSSProperties}
      >
        <div className="beread-workspace">
          <main className="beread-main-plane">
            <TopBar
              {...baseProps}
              activeFilePath={manyTabs[0]}
              openTabs={manyTabs}
              viewMode={viewMode}
              onSelectViewMode={onSelectViewMode}
              onOpenSettings={onOpenSettings}
              onOpenQuickSwitcher={onOpenQuickSwitcher}
            />
          </main>
        </div>
      </div>
    );

    // Docked assistant sidebar state (.is-assistant-open.is-assistant-sidebar)
    const { container, rerender } = render(
      renderInShell('beread-shell is-assistant-open is-assistant-sidebar', 'read')
    );

    const dockedTopbarRight = container.querySelector('.beread-topbar-right') as HTMLElement;
    expect(dockedTopbarRight).toBeTruthy();
    expect(container.querySelector('.beread-topbar-left')).toBeTruthy();
    expect(container.querySelector('.beread-topbar-drag-spacer')).toBeTruthy();

    const dockedModeGroup = within(dockedTopbarRight).getByRole('radiogroup', { name: '视图模式' });
    fireEvent.click(within(dockedModeGroup).getByRole('radio', { name: '可视化编辑' }));
    expect(onSelectViewMode).toHaveBeenNthCalledWith(1, 'edit');

    const dockedMoreBtn = within(dockedTopbarRight).getByRole('button', { name: '更多操作' });
    fireEvent.click(dockedMoreBtn);
    const dockedMoreMenu = screen.getByRole('menu', { name: '更多操作菜单' });
    fireEvent.click(within(dockedMoreMenu).getByRole('menuitem', { name: '设置…' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // Floating assistant panel state (.is-assistant-open without .is-assistant-sidebar)
    rerender(renderInShell('beread-shell is-assistant-open', 'edit'));

    const floatingShell = container.querySelector('.beread-shell') as HTMLElement;
    expect(floatingShell.classList.contains('is-assistant-open')).toBe(true);
    expect(floatingShell.classList.contains('is-assistant-sidebar')).toBe(false);

    const floatingTopbarRight = container.querySelector('.beread-topbar-right') as HTMLElement;
    expect(floatingTopbarRight).toBeTruthy();

    const floatingModeGroup = within(floatingTopbarRight).getByRole('radiogroup', { name: '视图模式' });
    expect(floatingModeGroup.getAttribute('data-active-mode')).toBe('edit');
    fireEvent.click(within(floatingModeGroup).getByRole('radio', { name: '源码模式' }));
    expect(onSelectViewMode).toHaveBeenNthCalledWith(2, 'source');

    const floatingMoreBtn = within(floatingTopbarRight).getByRole('button', { name: '更多操作' });
    fireEvent.click(floatingMoreBtn);
    const floatingMoreMenu = screen.getByRole('menu', { name: '更多操作菜单' });
    fireEvent.click(within(floatingMoreMenu).getByRole('menuitem', { name: '快速打开文档…' }));
    expect(onOpenQuickSwitcher).toHaveBeenCalledTimes(1);
  });

  it('exposes data-tauri-drag-region across topbar chrome containers in multi-tab mode while excluding interactive tab items', () => {
    const { container } = render(
      <TopBar
        {...baseProps}
        openTabs={[
          '/vault/notes/hello.md',
          '/vault/readme.md',
          '/vault/specs/typography.md',
        ]}
      />
    );

    for (const selector of [
      '.beread-topbar-left',
      '.beread-inline-tabs-wrap',
      '.beread-inline-tabs-strip',
      '.beread-inline-tabs-actions',
      '.beread-topbar-drag-spacer',
      '.beread-topbar-right',
    ]) {
      const el = container.querySelector(selector);
      expect(el).toBeTruthy();
      expect(el?.hasAttribute('data-tauri-drag-region')).toBe(true);
    }

    const tabItems = container.querySelectorAll('.beread-inline-tab');
    expect(tabItems).toHaveLength(3);
    for (const tab of tabItems) {
      expect(tab.hasAttribute('data-tauri-drag-region')).toBe(false);
    }
  });
});
