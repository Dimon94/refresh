import { Component, type ErrorInfo, type ReactNode } from "react";
import { T } from "gt-react";

interface PluginErrorBoundaryProps {
  readonly pluginId: string;
  readonly slot: "sidebar" | "main" | "config";
  readonly onError?: (error: Error) => void;
  readonly fallback?: ReactNode;
  readonly children: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly error: Error | null;
}

export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  override state: PluginErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): PluginErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.onError?.(error);
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      return (
        <div
          role="alert"
          data-plugin-error-boundary={`${this.props.pluginId}:${this.props.slot}`}
          className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
        >
          <p className="font-medium">
            <T>Plugin render failed</T>
          </p>
          <p className="mt-1 font-mono text-2xs opacity-90">{this.state.error.message}</p>
        </div>
      );
    }
    return this.props.children;
  }
}
