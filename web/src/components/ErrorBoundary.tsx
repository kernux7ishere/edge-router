import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Last line of defence for render errors.
 *
 * A single throw during render (a `useMemo` factory, a missing optional field)
 * used to unmount the whole React tree: in production that is a black screen
 * with no message and no way back. The boundary keeps the app shell alive and
 * shows what happened with a Reload button.
 */

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Workers Logs / real-browser consoles: keep the component stack.
    console.error("[EdgeRouter] render error:", error, info.componentStack);
  }

  private reload = () => {
    this.setState({ error: null });
    if (typeof window !== "undefined") window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="min-h-screen w-full bg-bg flex items-center justify-center p-4">
        <div className="w-full max-w-lg rounded-xl border border-border-subtle bg-surface p-5 space-y-3">
          <div className="flex items-center gap-2 text-red-500">
            <span className="material-symbols-outlined">bug_report</span>
            <h1 className="text-base font-semibold">Something went wrong</h1>
          </div>
          <p className="text-sm text-text-muted">
            The dashboard hit an unexpected error while rendering. The rest of
            the gateway (API, routing) is unaffected.
          </p>
          <pre className="max-h-40 overflow-auto rounded-lg bg-bg p-3 text-[11px] font-mono text-text-main whitespace-pre-wrap break-words">
            {error.message}
          </pre>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={this.reload}
              className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-white cursor-pointer"
            >
              Reload
            </button>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="rounded-lg border border-border-subtle px-3 py-1.5 text-sm cursor-pointer"
            >
              Try without reloading
            </button>
          </div>
        </div>
      </div>
    );
  }
}
