import { AlertTriangle, Copy, RotateCw } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  error: Error | null;
  correlationId: string | null;
}

const ERROR_MESSAGES: Record<string, () => string> = {
  tenant_not_found: () =>
    t('errors.tenant_not_found', 'This organisation could not be found. Check the URL or contact support.'),
  forbidden: () =>
    t('errors.forbidden', 'You do not have permission to view this. Ask your administrator for access.'),
  not_found: () => t('errors.not_found', 'The record you are looking for does not exist or was removed.'),
  conflict: () => t('errors.conflict', 'Someone else changed this record. Reload and try again.'),
  validation_error: () =>
    t('errors.validation_error', 'The data you entered is not valid. Check the highlighted fields.'),
  rate_limited: () => t('errors.rate_limited', 'Too many requests. Wait a moment and try again.'),
  service_unavailable: () =>
    t('errors.service_unavailable', 'The service is temporarily unavailable. Try again shortly.'),
};

function mapErrorMessage(error: Error): string {
  for (const [key, msg] of Object.entries(ERROR_MESSAGES)) {
    if (error.message.includes(key)) return msg();
  }
  return t(
    'errors.generic',
    'Something went wrong. If this keeps happening, contact support with the reference below.',
  );
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { error: null, correlationId: null };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    const id = crypto.randomUUID().slice(0, 8);
    return { error, correlationId: id };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Intentionally no-op: raw errors may contain personal data (PADR-070 privacy rule).
    // The correlation ID on screen is the reference for support.
  }

  override render() {
    if (this.state.error) {
      if (this.props.fallback) return this.props.fallback;

      const message = mapErrorMessage(this.state.error);

      return (
        <div className="flex min-h-[50svh] flex-col items-center justify-center gap-4 p-8 text-center">
          <div className="flex size-12 items-center justify-center rounded-[var(--radius-panel)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)]">
            <Icon icon={AlertTriangle} name="AlertTriangle" className="size-6 text-[var(--color-danger)]" />
          </div>
          <div className="max-w-md">
            <h2 className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
              {t('errors.title', 'Something went wrong')}
            </h2>
            <p className="mt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">{message}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="default"
              onPress={() => {
                this.setState({ error: null, correlationId: null });
                window.location.reload();
              }}
            >
              <Icon icon={RotateCw} name="RotateCw" className="size-4" />
              {t('errors.reload', 'Reload')}
            </Button>
            {this.state.correlationId && (
              <Button
                variant="outline"
                onPress={() => {
                  void navigator.clipboard?.writeText(this.state.correlationId ?? '').catch(() => undefined);
                }}
              >
                <Icon icon={Copy} name="Copy" className="size-4" />
                {t('errors.copyReference', 'Copy reference: {id}', { id: this.state.correlationId })}
              </Button>
            )}
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
