import { CircleAlert } from 'lucide-react';
import {
  FieldError as AriaFieldError,
  type FieldErrorProps,
  TextField,
  type TextFieldProps,
} from 'react-aria-components';
import { Icon } from '@/components/ui/icon';
import { FieldDescription, Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

export function FieldError({ className, children, ...props }: FieldErrorProps) {
  return (
    <AriaFieldError
      className={(values) =>
        cn(
          'flex items-start gap-1 text-[length:var(--text-sm)] text-[color:var(--color-danger)]',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    >
      {(values) => (
        <>
          <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
          <span>
            {typeof children === 'function'
              ? children(values)
              : (children ?? values.validationErrors.join(' '))}
          </span>
        </>
      )}
    </AriaFieldError>
  );
}

interface FieldProps extends Omit<TextFieldProps, 'children'> {
  label: string;
  description?: string;
  errorMessage?: string;
  children: React.ReactNode;
}

export function Field({ label, description, errorMessage, className, children, ...props }: FieldProps) {
  return (
    <TextField
      className={(values) =>
        cn('flex w-full flex-col gap-1', typeof className === 'function' ? className(values) : className)
      }
      {...props}
    >
      <Label>{label}</Label>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      {children}
      <FieldError>{errorMessage}</FieldError>
    </TextField>
  );
}
