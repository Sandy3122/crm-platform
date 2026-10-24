import { useState, useCallback, useRef, useEffect } from 'react'
import { Input } from '@base-ui-components/react/input'
import { Popover } from '@base-ui-components/react/popover'

interface Patient {
  id: string
  name: string
  phone: string
}

const PATIENTS: Patient[] = [
  { id: '1', name: 'أحمد محمد علي', phone: '+971501234567' },
  { id: '2', name: 'فاطمة حسن', phone: '+971502345678' },
  { id: '3', name: 'خالد عبدالرحمن', phone: '+971503456789' },
  { id: '4', name: 'مريم الشامسي', phone: '+971504567890' },
  { id: '5', name: 'عبدالله النعيمي', phone: '+971505678901' },
  { id: '6', name: 'نورة المنصوري', phone: '+971506789012' },
  { id: '7', name: 'سعيد الكتبي', phone: '+971507890123' },
  { id: '8', name: 'هند المزروعي', phone: '+971508901234' },
  { id: '9', name: 'Rajesh Kumar', phone: '+919876543210' },
  { id: '10', name: 'Priya Sharma', phone: '+919876543211' },
  { id: '11', name: 'Amit Patel', phone: '+919876543212' },
  { id: '12', name: 'Sunita Reddy', phone: '+919876543213' },
  { id: '13', name: 'Vikram Singh', phone: '+919876543214' },
  { id: '14', name: 'Deepa Nair', phone: '+919876543215' },
  { id: '15', name: 'Suresh Menon', phone: '+919876543216' },
  { id: '16', name: 'Anita Desai', phone: '+919876543217' },
  { id: '17', name: 'محمد الفلاسي', phone: '+971509012345' },
  { id: '18', name: 'Kavita Joshi', phone: '+919876543218' },
  { id: '19', name: 'عائشة الهاشمي', phone: '+971509123456' },
  { id: '20', name: 'Ravi Iyer', phone: '+919876543219' },
]

async function searchPatients(query: string): Promise<Patient[]> {
  await new Promise(r => setTimeout(r, 300))
  console.log('POST /v1/patients/search', JSON.stringify({ query }))
  const q = query.toLowerCase()
  return PATIENTS.filter(p => p.name.toLowerCase().includes(q) || p.phone.includes(q))
}

const listStyle: React.CSSProperties = {
  listStyle: 'none',
  margin: 0,
  padding: 4,
  maxHeight: 200,
  overflowY: 'auto',
}

const itemStyle: React.CSSProperties = {
  padding: '8px 12px',
  cursor: 'pointer',
  borderRadius: 4,
}

export function AsyncCombobox() {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Patient[]>([])
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<Patient | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const timerRef = useRef<ReturnType<typeof setTimeout>>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const doSearch = useCallback((q: string) => {
    if (timerRef.current) clearTimeout(timerRef.current)
    if (q.length < 1) { setResults([]); setOpen(false); return }
    setLoading(true)
    timerRef.current = setTimeout(async () => {
      const r = await searchPatients(q)
      setResults(r)
      setLoading(false)
      setOpen(r.length > 0)
      setActiveIndex(-1)
    }, 100)
  }, [])

  const handleInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value
    setQuery(v)
    setSelected(null)
    doSearch(v)
  }, [doSearch])

  const selectPatient = useCallback((p: Patient) => {
    setSelected(p)
    setQuery(p.name)
    setOpen(false)
  }, [])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (!open) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(i => Math.min(i + 1, results.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(i => Math.max(i - 1, 0))
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault()
      selectPatient(results[activeIndex])
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }, [open, activeIndex, results, selectPatient])

  useEffect(() => {
    if (activeIndex >= 0 && listRef.current) {
      const items = listRef.current.querySelectorAll('li')
      items[activeIndex]?.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex])

  return (
    <div style={{ position: 'relative' }}>
      <label style={{ display: 'block', marginBottom: 8, fontWeight: 600 }}>
        Search patient by name or phone
      </label>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          render={
            <Input
              value={query}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              placeholder="اسم المريض أو رقم الهاتف..."
              aria-label="Search patients"
              aria-expanded={open}
              aria-autocomplete="list"
              role="combobox"
              style={{ padding: '8px 12px', border: '1px solid #999', borderRadius: 4, fontSize: 16, width: '100%' }}
            />
          }
        />
        <Popover.Portal>
          <Popover.Positioner sideOffset={4}>
            <Popover.Popup style={{ background: '#fff', border: '1px solid #ccc', borderRadius: 8, boxShadow: '0 4px 12px rgba(0,0,0,0.15)', minWidth: 300, zIndex: 50 }}>
              {loading && <div style={{ padding: 12, color: '#888' }}>جاري البحث...</div>}
              <ul ref={listRef} role="listbox" style={listStyle}>
                {results.map((p, i) => (
                  <li
                    key={p.id}
                    role="option"
                    aria-selected={i === activeIndex}
                    onClick={() => selectPatient(p)}
                    onMouseEnter={() => setActiveIndex(i)}
                    style={{
                      ...itemStyle,
                      background: i === activeIndex ? '#e8f0fe' : 'transparent',
                    }}
                  >
                    <div style={{ fontWeight: 500 }}>{p.name}</div>
                    <div style={{ fontSize: 13, color: '#666', direction: 'ltr', textAlign: 'end' }}>{p.phone}</div>
                  </li>
                ))}
              </ul>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {selected && (
        <div style={{ marginTop: 8, padding: 8, background: '#f0f7ff', borderRadius: 4 }}>
          تم اختيار: <strong>{selected.name}</strong> — {selected.phone}
        </div>
      )}
    </div>
  )
}
