import { useState } from 'react'
import { Field } from '@base-ui-components/react/field'
import { Input } from '@base-ui-components/react/input'

interface ProblemDetails {
  type: string
  title: string
  status: number
  detail: string
  errors: Array<{ field: string; message: string; code: string }>
}

const MOCK_ERROR: ProblemDetails = {
  type: 'urn:crm:validation',
  title: 'Validation Failed',
  status: 422,
  detail: 'الحقول المدخلة تحتوي على أخطاء',
  errors: [
    { field: 'name', message: 'الاسم مطلوب', code: 'required' },
    { field: 'email', message: 'صيغة البريد الإلكتروني غير صحيحة', code: 'invalid_format' },
    { field: 'phone', message: 'رقم الهاتف يجب أن يبدأ بـ +971 أو +91', code: 'invalid_country' },
  ],
}

const inputStyle: React.CSSProperties = {
  padding: '8px 12px',
  border: '1px solid #999',
  borderRadius: 4,
  fontSize: 16,
  width: '100%',
}

const errorInputStyle: React.CSSProperties = {
  ...inputStyle,
  borderColor: '#dc2626',
}

const errorTextStyle: React.CSSProperties = {
  color: '#dc2626',
  fontSize: 13,
  marginTop: 4,
}

const fieldWrapStyle: React.CSSProperties = {
  marginBottom: 16,
}

const labelStyle: React.CSSProperties = {
  display: 'block',
  marginBottom: 4,
  fontWeight: 500,
  fontSize: 14,
}

export function FormWithErrors() {
  const [submitted, setSubmitted] = useState(false)
  const [formData, setFormData] = useState({ name: '', email: 'bad-email', phone: '0501234', dob: '' })

  const errorMap = submitted
    ? Object.fromEntries(MOCK_ERROR.errors.map(e => [e.field, e.message]))
    : {}

  const handleChange = (field: string) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setFormData(prev => ({ ...prev, [field]: e.target.value }))
  }

  return (
    <form
      onSubmit={e => { e.preventDefault(); setSubmitted(true) }}
      noValidate
    >
      {submitted && (
        <div
          role="alert"
          style={{ padding: 12, background: '#fef2f2', border: '1px solid #fca5a5', borderRadius: 6, marginBottom: 16 }}
        >
          <strong>{MOCK_ERROR.title}</strong>: {MOCK_ERROR.detail}
        </div>
      )}

      <Field.Root invalid={!!errorMap.name} style={fieldWrapStyle}>
        <Field.Label style={labelStyle}>الاسم الكامل</Field.Label>
        <Input
          value={formData.name}
          onChange={handleChange('name')}
          aria-required
          style={errorMap.name ? errorInputStyle : inputStyle}
        />
        {errorMap.name && <Field.Error style={errorTextStyle}>{errorMap.name}</Field.Error>}
      </Field.Root>

      <Field.Root invalid={!!errorMap.email} style={fieldWrapStyle}>
        <Field.Label style={labelStyle}>البريد الإلكتروني</Field.Label>
        <Input
          type="email"
          value={formData.email}
          onChange={handleChange('email')}
          style={errorMap.email ? errorInputStyle : inputStyle}
        />
        {errorMap.email && <Field.Error style={errorTextStyle}>{errorMap.email}</Field.Error>}
      </Field.Root>

      <Field.Root invalid={!!errorMap.phone} style={fieldWrapStyle}>
        <Field.Label style={labelStyle}>رقم الهاتف</Field.Label>
        <Input
          type="tel"
          value={formData.phone}
          onChange={handleChange('phone')}
          dir="ltr"
          style={errorMap.phone ? errorInputStyle : inputStyle}
        />
        {errorMap.phone && <Field.Error style={errorTextStyle}>{errorMap.phone}</Field.Error>}
      </Field.Root>

      <Field.Root style={fieldWrapStyle}>
        <Field.Label style={labelStyle}>تاريخ الميلاد</Field.Label>
        <Input
          type="date"
          value={formData.dob}
          onChange={handleChange('dob')}
          style={inputStyle}
        />
      </Field.Root>

      <button
        type="submit"
        style={{
          padding: '10px 24px',
          background: '#2563eb',
          color: '#fff',
          border: 'none',
          borderRadius: 6,
          fontSize: 16,
          cursor: 'pointer',
        }}
      >
        حفظ
      </button>
    </form>
  )
}
