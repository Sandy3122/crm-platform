import { CircleAlert } from 'lucide-react';
import {
  createContext,
  type HTMLAttributes,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from 'react';
import type { TextFieldProps } from 'react-aria-components';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { i18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/* ---- RFC 9457 problem details ---- */

export interface ProblemDetails {
  type?: string;
  title?: string;
  detail?: string;
  status?: number;
  errors?: Record<string, string[]>;
}

export interface FormErrorsState {
  fieldErrors: Record<string, string[]>;
  /** Message not tied to a field (problem title/detail or the conflict message). */
  formError: string | null;
  /** True when the server answered 412 (record changed by someone else). */
  isConflict: boolean;
}

const EMPTY: FormErrorsState = { fieldErrors: {}, formError: null, isConflict: false };

export function useFormErrors() {
  const [state, setState] = useState<FormErrorsState>(EMPTY);

  const clear = useCallback(() => setState(EMPTY), []);

  const clearField = useCallback((name: string) => {
    setState((prev) => {
      if (!prev.fieldErrors[name]) return prev;
      const { [name]: _removed, ...rest } = prev.fieldErrors;
      return { ...prev, fieldErrors: rest };
    });
  }, []);

  /** Map a problem-details body (and its HTTP status) to field and form errors. */
  const applyProblem = useCallback((problem: ProblemDetails | null | undefined, status?: number) => {
    const code = status ?? problem?.status;
    if (code === 412) {
      setState({
        fieldErrors: {},
        isConflict: true,
        formError: i18n._({
          id: 'form.conflict',
          message: 'Record was modified by someone else. Reload and reapply your changes.',
        }),
      });
      return;
    }
    const fieldErrors = problem?.errors ?? {};
    const hasFieldErrors = Object.keys(fieldErrors).length > 0;
    setState({
      fieldErrors,
      isConflict: false,
      formError: hasFieldErrors
        ? null
        : (problem?.detail ??
          problem?.title ??
          i18n._({ id: 'form.genericError', message: 'Something went wrong. Try again.' })),
    });
  }, []);

  return useMemo(
    () => ({ ...state, applyProblem, clear, clearField }),
    [state, applyProblem, clear, clearField],
  );
}

export type FormErrors = ReturnType<typeof useFormErrors>;

const FormErrorsContext = createContext<FormErrors | null>(null);

export function FormErrorsProvider({ errors, children }: { errors: FormErrors; children: ReactNode }) {
  return <FormErrorsContext.Provider value={errors}>{children}</FormErrorsContext.Provider>;
}

/* ---- Form-level summary ---- */

export function FormErrorSummary({
  message,
  action,
  className,
}: {
  message: string | null;
  /** e.g. a "Reload" button for version conflicts. */
  action?: ReactNode;
  className?: string;
}) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-[var(--radius-control)] border border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)] p-3 text-[length:var(--text-sm)] text-[var(--color-danger)]',
        className,
      )}
    >
      <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
      <span className="flex-1">{message}</span>
      {action}
    </div>
  );
}

/* ---- FormSection ---- */

export interface FormSectionProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title: string;
  description?: string;
}

export function FormSection({ title, description, className, children, ...props }: FormSectionProps) {
  return (
    <section
      className={cn(
        'flex flex-col gap-4 border-b border-[var(--color-line)] pb-6 last:border-b-0',
        className,
      )}
      {...props}
    >
      <div>
        <h2 className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">{title}</h2>
        {description ? (
          <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-muted)]">{description}</p>
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">{children}</div>
    </section>
  );
}

/* ---- FormField ---- */

export interface FormFieldProps extends Omit<TextFieldProps, 'children' | 'name'> {
  name: string;
  label: string;
  /** Help text under the field. */
  description?: string;
  /** Client-side error; server errors for `name` are merged in. */
  error?: string;
  children: ReactNode;
}

export function FormField({ name, label, description, error, onChange, children, ...props }: FormFieldProps) {
  const ctx = useContext(FormErrorsContext);
  const serverErrors = ctx?.fieldErrors[name];
  const message = error ?? serverErrors?.join(' ');
  return (
    <Field
      name={name}
      label={label}
      description={description}
      errorMessage={message}
      isInvalid={props.isInvalid ?? Boolean(message)}
      onChange={(value) => {
        ctx?.clearField(name);
        onChange?.(value);
      }}
      {...props}
    >
      {children}
    </Field>
  );
}

/* ---- FormActions ---- */

export function FormActions({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'sticky bottom-0 z-10 -mx-1 flex items-center justify-end gap-2 border-t border-[var(--color-line)] bg-[var(--color-surface)] px-1 py-3',
        className,
      )}
      {...props}
    />
  );
}
