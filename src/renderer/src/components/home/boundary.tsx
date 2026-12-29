import { Component, type ReactNode } from "react";

/** A widget that throws loses its own card, not the page. */
export class WidgetBoundary extends Component<{ fallback: ReactNode | ((retry: () => void) => ReactNode); children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    const { fallback, children } = this.props;
    if (!this.state.failed) return children;
    return typeof fallback === "function" ? fallback(() => this.setState({ failed: false })) : fallback;
  }
}
