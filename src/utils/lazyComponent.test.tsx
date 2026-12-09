import React, { Component, forwardRef, useImperativeHandle } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lazyComponent } from './lazyComponent';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ErrorBoundaryState {
  error: Error | null;
}

class TestErrorBoundary extends Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return <div role="alert">{this.state.error.message}</div>;
    }
    return this.props.children;
  }
}

describe('lazyComponent', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders the loaded component in the first commit after preload()', async () => {
    const Inner: React.FC<{ label: string }> = ({ label }) => (
      <div data-testid="inner">{label}</div>
    );
    const load = vi.fn(async () => Inner);
    const LazyInner = lazyComponent(load);

    await LazyInner.preload();

    render(<LazyInner label="preloaded" fallback={<span>loading</span>} />);
    expect(screen.getByTestId('inner').textContent).toBe('preloaded');
    expect(screen.queryByText('loading')).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('renders fallback first and then the component when not preloaded, without remounting on prop updates', async () => {
    let mountCount = 0;
    const Inner: React.FC<{ label: string }> = ({ label }) => {
      React.useEffect(() => {
        mountCount += 1;
      }, []);
      return <div data-testid="inner">{label}</div>;
    };
    const deferred = createDeferred<React.ComponentType<{ label: string }>>();
    const load = vi.fn(() => deferred.promise);
    const LazyInner = lazyComponent(load);

    const { rerender } = render(
      <LazyInner label="initial" fallback={<span>loading…</span>} />
    );
    expect(screen.getByText('loading…')).toBeTruthy();
    expect(screen.queryByTestId('inner')).toBeNull();

    await act(async () => {
      deferred.resolve(Inner);
      await LazyInner.preload();
      await Promise.resolve();
    });

    expect(screen.getByTestId('inner').textContent).toBe('initial');
    expect(screen.queryByText('loading…')).toBeNull();
    expect(mountCount).toBe(1);

    rerender(<LazyInner label="updated" fallback={<span>loading…</span>} />);
    expect(screen.getByTestId('inner').textContent).toBe('updated');
    expect(mountCount).toBe(1);
  });

  it('runs load() once across several concurrent instances and subsequent mounts', async () => {
    const Inner: React.FC<{ label: string }> = ({ label }) => <span>{label}</span>;
    const deferred = createDeferred<React.ComponentType<{ label: string }>>();
    const load = vi.fn(() => deferred.promise);
    const LazyInner = lazyComponent(load);

    const { container } = render(
      <>
        <LazyInner label="first" />
        <LazyInner label="second" />
      </>
    );
    expect(container.textContent).toBe('');
    expect(load).toHaveBeenCalledTimes(1);

    const sharedPreload = LazyInner.preload();
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve(Inner);
      await sharedPreload;
      await Promise.resolve();
    });

    expect(screen.getByText('first')).toBeTruthy();
    expect(screen.getByText('second')).toBeTruthy();

    render(<LazyInner label="third" />);
    expect(screen.getByText('third')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('rethrows a failed load to the nearest error boundary and lets a later preload() retry', async () => {
    const Inner: React.FC<{ label: string }> = ({ label }) => (
      <div data-testid="recovered">{label}</div>
    );
    const load = vi
      .fn<() => Promise<React.ComponentType<{ label: string }>>>()
      .mockRejectedValueOnce(new Error('chunk load failed'))
      .mockResolvedValueOnce(Inner);
    const LazyInner = lazyComponent(load);

    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      render(
        <TestErrorBoundary>
          <LazyInner label="ok" fallback={<span>loading</span>} />
        </TestErrorBoundary>
      );

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('chunk load failed');
      expect(load).toHaveBeenCalledTimes(1);

      await LazyInner.preload();
      expect(load).toHaveBeenCalledTimes(2);

      render(<LazyInner label="recovered" />);
      expect(screen.getByTestId('recovered').textContent).toBe('recovered');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('propagates preload() rejection to callers and retries on a subsequent preload()', async () => {
    const Inner: React.FC<{ label: string }> = ({ label }) => <div>{label}</div>;
    const load = vi
      .fn<() => Promise<React.ComponentType<{ label: string }>>>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(Inner);
    const LazyInner = lazyComponent(load);

    await expect(LazyInner.preload()).rejects.toThrow('network down');
    expect(load).toHaveBeenCalledTimes(1);

    await LazyInner.preload();
    expect(load).toHaveBeenCalledTimes(2);

    render(<LazyInner label="after-retry" />);
    expect(screen.getByText('after-retry')).toBeTruthy();
  });

  it('forwards ref to a forwardRef component', async () => {
    interface PanelHandle {
      ping: () => string;
    }
    interface PanelProps {
      label: string;
    }
    const ForwardedPanel = forwardRef<PanelHandle, PanelProps>(
      ({ label }, ref) => {
        useImperativeHandle(ref, () => ({ ping: () => `pong:${label}` }), [
          label,
        ]);
        return <div data-testid="panel">{label}</div>;
      }
    );
    const LazyPanel = lazyComponent(async () => ForwardedPanel);
    const handleRef = React.createRef<PanelHandle>();

    render(<LazyPanel ref={handleRef} label="assistant" />);

    expect((await screen.findByTestId('panel')).textContent).toBe('assistant');
    expect(handleRef.current?.ping()).toBe('pong:assistant');
  });

  it('ignores load resolution and rejection after unmount', async () => {
    const Inner: React.FC<{ label: string }> = ({ label }) => <div>{label}</div>;
    const deferredResolve = createDeferred<React.ComponentType<{ label: string }>>();
    const LazyResolve = lazyComponent(() => deferredResolve.promise);

    const deferredReject = createDeferred<React.ComponentType<{ label: string }>>();
    const LazyReject = lazyComponent(() => deferredReject.promise);

    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      const first = render(
        <LazyResolve label="late" fallback={<span>loading</span>} />
      );
      first.unmount();

      await act(async () => {
        deferredResolve.resolve(Inner);
        await deferredResolve.promise;
        await Promise.resolve();
        await Promise.resolve();
      });

      const second = render(
        <LazyReject label="late-err" fallback={<span>loading</span>} />
      );
      second.unmount();

      await act(async () => {
        deferredReject.reject(new Error('late failure'));
        await deferredReject.promise.catch(() => undefined);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
