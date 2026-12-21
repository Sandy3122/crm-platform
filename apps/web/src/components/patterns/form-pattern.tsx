import { CircleAlert } from 'lucide-react';
import {
  createContext,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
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
        // the same sentence as api/errors.ts (CONFLICT), which callers pass as the title
        formError:
          problem?.title ??
          i18n._({
            id: 'api.problem.preconditionFailed',
            message:
              'Someone else saved this record first. Reload to see the latest version. What you typed stays, so check it and save again.',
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

/**
 * The server's errors for one field, for controls that are not a text field (a select, a date picker): they
 * show `error` under the control and call `clear` when the person changes it. `FormField` does the same for text.
 */
export function useFieldError(name: string): { error: string | undefined; clear: () => void } {
  const ctx = useContext(FormErrorsContext);
  const error = ctx?.fieldErrors[name]?.join(' ');
  const clearField = ctx?.clearField;
  return { error, clear: useCallback(() => clearField?.(name), [clearField, name]) };
}

/* ---- Form-level summary ---- */

export function FormErrorSummary({
  title,
  message,
  action,
  className,
  ref,
}: {
  /** a short heading line above the message (a page that is only this alert, such as the invite link page) */
  title?: string;
  message: string | null;
  /** e.g. a "Reload" button for version conflicts. */
  action?: ReactNode;
  className?: string;
  /** so a screen can move focus here when the message appears (keyboard and screen-reader users land on it) */
  ref?: Ref<HTMLDivElement>;
}) {
  if (!message) return null;
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className={cn(
        'flex flex-col gap-2 rounded-[var(--radius-control)] border border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)] p-3 text-[length:var(--text-sm)] text-[var(--color-danger)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 flex-1">
          {title ? <span className="block font-medium">{title}</span> : null}
          {message}
        </span>
      </div>
      {/* the action (Reload, a link to the merged record) sits under the message, in line with its text, so a
          narrow sheet never squeezes the sentence into a column */}
      {action ? <div className="ps-6">{action}</div> : null}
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
