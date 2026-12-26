// A page that throws while it draws shows the console's error state instead of an empty screen. (The data router used to
// draw its own English-only error page; the declarative router has none.) Nothing about the error is logged or shown:
// a raw error can carry personal data (PADR-070 privacy rule).

import { t } from '@ops/lib/t';
import { Component, type ReactNode } from 'react';
import { ErrorState } from '@/components/patterns/states';

interface Props {
  /** the page's address: a new address clears the error */
  resetKey: string;
  children: ReactNode;
}

export class PageErrorBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidUpdate(prev: Props) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <ErrorState
        variant="full-page"
        title={t('ops.state.error.title', 'This page could not be loaded')}
        description={t('ops.state.crash.description', 'Reload the page to try again.')}
        onRetry={() => window.location.reload()}
      />
    );
  }
}
