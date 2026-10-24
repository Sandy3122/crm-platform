import { useState, useCallback } from 'react';
import {
  createColumnHelper,
  useTable,
  createCoreRowModel,
  flexRender,
} from '@tanstack/react-table';
import { Checkbox } from 'react-aria-components';

interface PatientRow {
  id: string;
  name: string;
  phone: string;
  dob: string;
  lastVisit: string;
}

const DATA: PatientRow[] = [
  { id: '1', name: 'أحمد محمد', phone: '+971501234567', dob: '1985-03-15', lastVisit: '2026-10-01' },
  { id: '2', name: 'فاطمة عبدالله', phone: '+971502345678', dob: '1990-07-22', lastVisit: '2026-09-28' },
  { id: '3', name: 'Rajesh Kumar', phone: '+919876543210', dob: '1978-11-05', lastVisit: '2026-10-10' },
  { id: '4', name: 'Priya Sharma', phone: '+919765432109', dob: '1995-01-18', lastVisit: '2026-10-15' },
  { id: '5', name: 'خالد العمري', phone: '+971503456789', dob: '1982-06-30', lastVisit: '2026-09-20' },
  { id: '6', name: 'Amit Patel', phone: '+919654321098', dob: '1988-12-25', lastVisit: '2026-10-05' },
  { id: '7', name: 'نورة حسين', phone: '+971504567890', dob: '1993-04-12', lastVisit: '2026-10-18' },
  { id: '8', name: 'Sunita Devi', phone: '+919543210987', dob: '1975-08-08', lastVisit: '2026-09-15' },
  { id: '9', name: 'عمر يوسف', phone: '+971505678901', dob: '1991-02-14', lastVisit: '2026-10-20' },
  { id: '10', name: 'Vikram Singh', phone: '+919432109876', dob: '1986-09-03', lastVisit: '2026-10-12' },
];

const col = createColumnHelper<PatientRow>();

const cellStyle: React.CSSProperties = {
  padding: '8px 12px',
  borderBottom: '1px solid #eee',
  textAlign: 'start',
};

export function DataTable() {
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});
  const [focusedCell, setFocusedCell] = useState<{ row: number; col: number }>({ row: 0, col: 0 });

  const columns = [
    col.display({
      id: 'select',
      header: () => (
        <Checkbox
          isSelected={Object.keys(rowSelection).length === DATA.length}
          isIndeterminate={
            Object.keys(rowSelection).length > 0 &&
            Object.keys(rowSelection).length < DATA.length
          }
          onChange={(checked) => {
            setRowSelection(
              checked ? Object.fromEntries(DATA.map((_, i) => [String(i), true])) : {}
            );
          }}
          aria-label="Select all"
        >
          <div className="checkbox-indicator" style={{ width: 16, height: 16, border: '1px solid #888', borderRadius: 3, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {Object.keys(rowSelection).length > 0 ? '✓' : ''}
          </div>
        </Checkbox>
      ),
      cell: ({ row }) => (
        <Checkbox
          isSelected={!!rowSelection[row.id]}
          onChange={(checked) =>
            setRowSelection((prev) => {
              const next = { ...prev };
              if (checked) next[row.id] = true;
              else delete next[row.id];
              return next;
            })
          }
          aria-label={`Select ${row.original.name}`}
        >
          <div style={{ width: 16, height: 16, border: '1px solid #888', borderRadius: 3, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {rowSelection[row.id] ? '✓' : ''}
          </div>
        </Checkbox>
      ),
    }),
    col.accessor('name', { header: 'الاسم (Name)' }),
    col.accessor('phone', { header: 'الهاتف (Phone)' }),
    col.accessor('dob', { header: 'تاريخ الميلاد (DOB)' }),
    col.accessor('lastVisit', { header: 'آخر زيارة (Last Visit)' }),
  ];

  const table = useTable({
    data: DATA,
    columns,
    _rowModels: { core: createCoreRowModel() },
    state: { rowSelection },
    onRowSelectionChange: setRowSelection,
    getRowId: (_, index) => String(index),
  });

  const rows = table.getRowModel().rows;
  const headerGroups = table.getHeaderGroups();
  const totalCols = columns.length;

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const { row, col: c } = focusedCell;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setFocusedCell({ row: Math.min(row + 1, rows.length - 1), col: c });
          break;
        case 'ArrowUp':
          e.preventDefault();
          setFocusedCell({ row: Math.max(row - 1, 0), col: c });
          break;
        case 'ArrowRight':
          e.preventDefault();
          setFocusedCell({ row, col: Math.min(c + 1, totalCols - 1) });
          break;
        case 'ArrowLeft':
          e.preventDefault();
          setFocusedCell({ row, col: Math.max(c - 1, 0) });
          break;
        case ' ':
        case 'Enter':
          e.preventDefault();
          if (c === 0) {
            setRowSelection((prev) => {
              const next = { ...prev };
              const key = String(row);
              if (next[key]) delete next[key];
              else next[key] = true;
              return next;
            });
          }
          break;
      }
    },
    [focusedCell, rows.length, totalCols]
  );

  return (
    <div style={{ border: '1px solid #ccc', padding: 16, borderRadius: 8 }}>
      <h2>4. Data Table (Row Selection, Keyboard Nav)</h2>
      <p style={{ fontSize: 13, color: '#666' }}>
        Selected: {Object.keys(rowSelection).length} row(s). Use arrow keys to navigate, Space/Enter to select.
      </p>
      <div
        role="grid"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        style={{ outline: 'none', overflowX: 'auto' }}
      >
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            {headerGroups.map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => (
                  <th key={header.id} style={{ ...cellStyle, fontWeight: 600, background: '#f5f5f5' }}>
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {rows.map((row, ri) => (
              <tr key={row.id}>
                {row.getVisibleCells().map((cell, ci) => (
                  <td
                    key={cell.id}
                    style={{
                      ...cellStyle,
                      background:
                        focusedCell.row === ri && focusedCell.col === ci
                          ? '#e0e7ff'
                          : rowSelection[row.id]
                            ? '#f0f4ff'
                            : 'transparent',
                      outline:
                        focusedCell.row === ri && focusedCell.col === ci
                          ? '2px solid #4f46e5'
                          : 'none',
                    }}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
