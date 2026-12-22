import React, { useEffect, useState } from 'react';

type LazyComponent<P extends object> = React.FC<
  P & { fallback?: React.ReactNode }
> & {
  /** Loads the code ahead of time, so the next first render shows the component at once. */
  preload: () => Promise<void>;
};

/**
 * Code-splits a component. Used instead of React.lazy because React keeps a
 * Suspense fallback on screen for at least 300 ms, even when the code arrives
 * in 5 ms.
 */
export function lazyComponent<P extends object>(
  load: () => Promise<React.ComponentType<P>>
): LazyComponent<P> {
  let loaded: React.ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;

  const preload = (): Promise<void> => {
    pending ??= load().then(
      (component) => {
        loaded = component;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      }
    );
    return pending;
  };

  const LazyComponent: React.FC<P & { fallback?: React.ReactNode }> = ({
    fallback = null,
    ...props
  }) => {
    const [state, setState] = useState<{
      Component: React.ComponentType<P> | null;
      failure?: { error: unknown };
    }>(() => ({ Component: loaded }));

    useEffect(() => {
      if (state.Component) return;
      let active = true;
      preload().then(
        () => {
          if (active) setState({ Component: loaded });
        },
        (error: unknown) => {
          if (active) setState({ Component: null, failure: { error } });
        }
      );
      return () => {
        active = false;
      };
    }, []);

    // Same as React.lazy: the nearest error boundary handles a failed load.
    if (state.failure) throw state.failure.error;
    const { Component } = state;
    return Component ? <Component {...(props as unknown as P)} /> : fallback;
  };

  return Object.assign(LazyComponent, { preload });
}
