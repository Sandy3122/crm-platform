import { useState } from 'react';
import {
  TextField,
  Label,
  Input,
  FieldError,
  DateField,
  DateInput,
  DateSegment,
  Form,
  Button,
} from 'react-aria-components';

interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  errors: Record<string, { detail: string; pointer: string }>;
}

const MOCK_ERROR_RESPONSE: ProblemDetails = {
  type: 'urn:crm:validation',
  title: 'Validation Failed',
  status: 422,
  detail: 'The request body contains invalid fields.',
  errors: {
    name: { detail: 'Name is required and must be at least 2 characters.', pointer: '/name' },
    email: { detail: 'Invalid email address format.', pointer: '/email' },
    phone: { detail: 'Phone number must be in E.164 format (e.g. +971501234567).', pointer: '/phone' },
    dob: { detail: 'Date of birth cannot be in the future.', pointer: '/dob' },
  },
};

export function FormWithErrors() {
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const mapped: Record<string, string> = {};
    for (const [field, err] of Object.entries(MOCK_ERROR_RESPONSE.errors)) {
      mapped[field] = err.detail;
    }
    setServerErrors(mapped);
    setSubmitted(true);
    console.log('POST /v1/patients — 422:', MOCK_ERROR_RESPONSE);
  };

  return (
    <div style={{ border: '1px solid #ccc', padding: 16, borderRadius: 8 }}>
      <h2>5. Form with Problem-Details Errors (RFC 9457)</h2>

      <Form onSubmit={handleSubmit} validationErrors={submitted ? serverErrors : undefined}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 400 }}>
          <TextField name="name" isRequired>
            <Label>الاسم (Name)</Label>
            <Input
              style={{
                display: 'block',
                width: '100%',
                padding: '6px 8px',
                border: '1px solid #888',
                borderRadius: 4,
                boxSizing: 'border-box',
              }}
            />
            <FieldError style={{ color: '#dc2626', fontSize: 13, marginTop: 4 }} />
          </TextField>

          <TextField name="email" type="email" isRequired>
            <Label>البريد الإلكتروني (Email)</Label>
            <Input
              style={{
                display: 'block',
                width: '100%',
                padding: '6px 8px',
                border: '1px solid #888',
                borderRadius: 4,
                boxSizing: 'border-box',
              }}
            />
            <FieldError style={{ color: '#dc2626', fontSize: 13, marginTop: 4 }} />
          </TextField>

          <TextField name="phone" isRequired>
            <Label>الهاتف (Phone)</Label>
            <Input
              style={{
                display: 'block',
                width: '100%',
                padding: '6px 8px',
                border: '1px solid #888',
                borderRadius: 4,
                boxSizing: 'border-box',
              }}
            />
            <FieldError style={{ color: '#dc2626', fontSize: 13, marginTop: 4 }} />
          </TextField>

          <DateField name="dob">
            <Label>تاريخ الميلاد (Date of Birth)</Label>
            <DateInput
              style={{
                display: 'flex',
                gap: 2,
                padding: '6px 8px',
                border: '1px solid #888',
                borderRadius: 4,
              }}
            >
              {(segment) => <DateSegment segment={segment} />}
            </DateInput>
            <FieldError style={{ color: '#dc2626', fontSize: 13, marginTop: 4 }} />
          </DateField>

          <Button
            type="submit"
            style={{
              padding: '8px 24px',
              background: '#4f46e5',
              color: '#fff',
              border: 'none',
              borderRadius: 4,
              cursor: 'pointer',
              alignSelf: 'start',
            }}
          >
            إرسال (Submit)
          </Button>
        </div>
      </Form>

      {submitted && (
        <div
          style={{
            marginTop: 16,
            padding: 12,
            background: '#fef2f2',
            border: '1px solid #fecaca',
            borderRadius: 4,
          }}
        >
          <strong>{MOCK_ERROR_RESPONSE.title}</strong> — {MOCK_ERROR_RESPONSE.detail}
        </div>
      )}
    </div>
  );
}
