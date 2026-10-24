import { useState, useCallback, useRef } from 'react'
import {
  createColumnHelper,
  flexRender,
  createCoreRowModel,
  useTable,
} from '@tanstack/react-table'
import { Checkbox } from '@base-ui-components/react/checkbox'

interface Patient {
  id: string
  name: string
  phone: string
  lastVisit: string
  balance: number
}

const DATA: Patient[] = [
  { id: '1', name: 'أحمد محمد علي', phone: '+971501234567', lastVisit: '2026-10-20', balance: 0 },
  { id: '2', name: 'فاطمة حسن', phone: '+971502345678', lastVisit: '2026-10-18', balance: 250 },
  { id: '3', name: 'Rajesh Kumar', phone: '+919876543210', lastVisit: '2026-10-15', balance: 0 },
  { id: '4', name: 'مريم الشامسي', phone: '+971504567890', lastVisit: '2026-10-12', balance: 500 },
  { id: '5', name: 'Priya Sharma', phone: '+919876543211', lastVisit: '2026-10-10', balance: 0 },
  { id: '6', name: 'خالد عبدالرحمن', phone: '+971503456789', lastVisit: '2026-10-08', balance: 150 },
  { id: '7', name: 'Amit Patel', phone: '+919876543212', lastVisit: '2026-09-28', balance: 0 },
  { id: '8', name: 'نورة المنصوري', phone: '+971506789012', lastVisit: '2026-09-25', balance: 300 },
  { id: '9', name: 'Sunita Reddy', phone: '+919876543213', lastVisit: '2026-09-20', balance: 0 },
  { id: '10', name: 'سعيد الكتبي', phone: '+971507890123', lastVisit: '2026-09-15', balance: 75 },
]

const col = createColumnHelper<Patient>()

const columns = [
  col.display({
    id: 'select',
    header: ({ table }) => (
      <Checkbox.Root
        checked={table.getIsAllRowsSelected()}
        indeterminate={table.getIsSomeRowsSelected()}
        onCheckedChange={() => table.toggleAllRowsSelected()}
        aria-label="Select all"
        style={{ width: 18, height: 18, border: '2px solid #666', borderRadius: 3, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'transparent' }}
      >
        <Checkbox.Indicator style={{ fontSize: 12 }}>✓</Checkbox.Indicator>
      </Checkbox.Root>
    ),
    cell: ({ row }) => (
      <Checkbox.Root
        checked={row.getIsSelected()}
        onCheckedChange={() => row.toggleSelected()}
        aria-label={`Select ${row.original.name}`}
        style={{ width: 18, height: 18, border: '2px solid #666', borderRadius: 3, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'transparent' }}
      >
        <Checkbox.Indicator style={{ fontSize: 12 }}>✓</Checkbox.Indicator>
      </Checkbox.Root>
    ),
  }),
  col.accessor('name', { header: 'الاسم' }),
  col.accessor('phone', {
    header: 'الهاتف',
    cell: info => <span style={{ direction: 'ltr', unicodeBidi: 'embed' }}>{info.getValue()}</span>,
  }),
  col.accessor('lastVisit', { header: 'آخر زيارة' }),
  col.accessor('balance', {
    header: 'الرصيد',
    cell: info => info.getValue() > 0 ? `${info.getValue()} AED` : '—',
  }),
]

const cellStyle: React.CSSProperties = {
  padding: '8px 12px',
  borderBottom: '1px solid #eee',
  textAlign: 'start',
}

export function DataTable() {
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({})
  const [focusCell, setFocusCell] = useState<[number, number]>([0, 0])
  const tableRef = useRef<HTMLTableElement>(null)

  const table = useTable({
    data: DATA,
    columns,
    state: { rowSelection },
    onRowSelectionChange: setRowSelection,
    features: [createCoreRowModel],
    getRowId: r => r.id,
  })

  const rows = table.getRowModel().rows
  const colCount = columns.length

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const [r, c] = focusCell
    let nr = r, nc = c
    if (e.key === 'ArrowDown') nr = Math.min(r + 1, rows.length - 1)
    else if (e.key === 'ArrowUp') nr = Math.max(r - 1, 0)
    else if (e.key === 'ArrowRight') nc = Math.min(c + 1, colCount - 1)
    else if (e.key === 'ArrowLeft') nc = Math.max(c - 1, 0)
    else if (e.key === ' ' && c === 0) { e.preventDefault(); rows[r].toggleSelected() }
    else return
    e.preventDefault()
    setFocusCell([nr, nc])
    const cell = tableRef.current?.querySelector(`[data-row="${nr}"][data-col="${nc}"]`) as HTMLElement
    cell?.focus()
  }, [focusCell, rows, colCount])

  return (
    <div>
      <p style={{ fontSize: 14, color: '#666', marginBottom: 8 }}>
        {Object.keys(rowSelection).length} صف محدد
      </p>
      <table ref={tableRef} style={{ width: '100%', borderCollapse: 'collapse' }} onKeyDown={handleKeyDown}>
        <thead>
          {table.getHeaderGroups().map(hg => (
            <tr key={hg.id}>
              {hg.headers.map(h => (
                <th key={h.id} style={{ ...cellStyle, fontWeight: 600, background: '#f8f8f8' }}>
                  {flexRender(h.column.columnDef.header, h.getContext())}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {rows.map((row, ri) => (
            <tr key={row.id} style={{ background: row.getIsSelected() ? '#eff6ff' : 'transparent' }}>
              {row.getVisibleCells().map((cell, ci) => (
                <td
                  key={cell.id}
                  style={cellStyle}
                  tabIndex={ri === focusCell[0] && ci === focusCell[1] ? 0 : -1}
                  data-row={ri}
                  data-col={ci}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
