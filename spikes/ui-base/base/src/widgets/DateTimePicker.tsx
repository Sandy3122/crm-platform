import { useState, useCallback } from 'react'
import { Input } from '@base-ui-components/react/input'

const DUBAI_TZ = 'Asia/Dubai'
const KOLKATA_TZ = 'Asia/Kolkata'

function formatInZone(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

function dubaiLocalToUtc(localStr: string): Date | null {
  if (!localStr) return null
  const [datePart, timePart] = localStr.split('T')
  const [y, m, d] = datePart.split('-').map(Number)
  const [h, min] = timePart.split(':').map(Number)
  const probe = new Date(Date.UTC(y, m - 1, d, h, min))
  const dubaiOffset = getDubaiOffsetMs(probe)
  return new Date(probe.getTime() - dubaiOffset)
}

function getDubaiOffsetMs(refDate: Date): number {
  const utcStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(refDate)
  const dubaiStr = new Intl.DateTimeFormat('en-US', {
    timeZone: DUBAI_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(refDate)
  const parseUS = (s: string) => {
    const [date, time] = s.split(', ')
    const [mo, da, yr] = date.split('/').map(Number)
    const [hr, mi, se] = time.split(':').map(Number)
    return Date.UTC(yr, mo - 1, da, hr, mi, se)
  }
  return parseUS(dubaiStr) - parseUS(utcStr)
}

const inputStyle: React.CSSProperties = {
  padding: '8px 12px',
  border: '1px solid #999',
  borderRadius: 4,
  fontSize: 16,
  direction: 'ltr',
}

export function DateTimePicker() {
  const [dubaiLocal, setDubaiLocal] = useState('')
  const [utcDate, setUtcDate] = useState<Date | null>(null)

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value
    setDubaiLocal(val)
    setUtcDate(dubaiLocalToUtc(val))
  }, [])

  return (
    <div>
      <label style={{ display: 'block', marginBottom: 8, fontWeight: 600 }}>
        Booking time (Dubai, GMT+4)
      </label>
      <Input
        type="datetime-local"
        value={dubaiLocal}
        onChange={handleChange}
        aria-label="Booking date and time in Dubai timezone"
        style={inputStyle}
      />
      {utcDate && (
        <div style={{ marginTop: 12, fontSize: 14, color: '#555' }}>
          <div><strong>Dubai (GMT+4):</strong> {formatInZone(utcDate, DUBAI_TZ)}</div>
          <div><strong>Kolkata (GMT+5:30):</strong> {formatInZone(utcDate, KOLKATA_TZ)}</div>
          <div><strong>UTC:</strong> {utcDate.toISOString()}</div>
        </div>
      )}
    </div>
  )
}
