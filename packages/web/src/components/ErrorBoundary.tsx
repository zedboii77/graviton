import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw, X } from 'lucide-react';
import {
  clearChunkReloadGuard,
  isChunkLoadError,
  resetFailedLazyModules,
} from '../lib/lazy-retry';

export interface ErrorBoundaryProps {
  children: ReactNode;
  variant?: 'page' | 'panel' | 'modal' | 'inline';
  title?: string;
  resetKeys?: readonly unknown[];
  onClose?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  retryCount: number;
}

function resetKeysChanged(a?: readonly unknown[], b?: readonly unknown[]): boolean {
  if (a === b) return false;
  if (!a || !b || a.length !== b.length) return true;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return true;
  }
  return false;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, retryCount: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error ?? 'Unknown error')),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `[Graviton] Caught render error in ${this.props.title ?? this.props.variant ?? 'view'}:`,
      error,
      info.componentStack,
    );
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      resetFailedLazyModules();
      this.setState({ error: null });
    }
  }

  componentWillUnmount(): void {
    if (this.state.error) {
      resetFailedLazyModules();
    }
  }

  private handleRetry = (): void => {
    resetFailedLazyModules();
    this.setState((prev) => ({ error: null, retryCount: prev.retryCount + 1 }));
  };

  private handleReload = (): void => {
    clearChunkReloadGuard();
    window.location.reload();
  };

  render(): ReactNode {
    const { error, retryCount } = this.state;
    const { children, variant = 'panel', title, onClose } = this.props;

    if (!error) {
      return <Fragment key={retryCount}>{children}</Fragment>;
    }

    const isChunk = isChunkLoadError(error);
    const label = title || 'this view';
    const heading = isChunk
      ? 'App updated — reload to open'
      : variant === 'page'
        ? 'Something went wrong'
        : `Couldn’t display ${label}`;

    const description = isChunk
      ? 'Graviton was rebuilt or updated in the background, so this section’s files changed. Reloading picks up the latest version — your running sessions stay active on the server.'
      : variant === 'page'
        ? 'Graviton ran into an unexpected display error. Your sessions are still running safely on the server.'
        : 'An unexpected error occurred in this section. The rest of your workspace is unaffected.';

    if (variant === 'inline') {
      return (
        <div className="oc-error-inline" role="alert">
          <AlertTriangle size={15} className="oc-error-ico" aria-hidden="true" />
          <div className="oc-error-inline-body">
            <span>{heading}</span>
            <small>{error.message}</small>
          </div>
          <button type="button" className="btn btn-ghost xs" onClick={this.handleRetry}>
            <RotateCcw size={12} />
            <span>Retry</span>
          </button>
        </div>
      );
    }

    const actions = (
      <div className="oc-error-actions">
        {isChunk ? (
          <>
            <button type="button" className="btn btn-primary" onClick={this.handleReload}>
              <RefreshCw size={14} />
              <span>Reload page</span>
            </button>
            <button type="button" className="btn btn-ghost" onClick={this.handleRetry}>
              <RotateCcw size={14} />
              <span>Try again</span>
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-primary" onClick={this.handleRetry}>
              <RotateCcw size={14} />
              <span>Try again</span>
            </button>
            <button type="button" className="btn btn-ghost" onClick={this.handleReload}>
              <RefreshCw size={14} />
              <span>Reload page</span>
            </button>
          </>
        )}
      </div>
    );

    const card = (
      <div className={`oc-error-card oc-error-${variant}`} role="alert">
        <div className="oc-error-head">
          <div className="oc-error-title-row">
            <AlertTriangle size={18} className="oc-error-ico" aria-hidden="true" />
            <h2>{heading}</h2>
          </div>
          {onClose && (
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label={`Close ${label}`}
            >
              <X size={16} strokeWidth={1.75} />
            </button>
          )}
        </div>
        <p className="oc-error-desc">{description}</p>
        {actions}
        {error.message && (
          <details className="oc-error-details">
            <summary>Technical details</summary>
            <pre>{error.message}</pre>
          </details>
        )}
      </div>
    );

    if (variant === 'modal') {
      return (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={heading}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose?.();
          }}
        >
          {card}
        </div>
      );
    }

    return <div className={`oc-error-wrap oc-error-wrap-${variant}`}>{card}</div>;
  }
}
