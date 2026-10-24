import {
  ComboBox,
  Label,
  Input,
  Popover,
  ListBox,
  ListBoxItem,
} from 'react-aria-components';
import { useAsyncList } from 'react-stately';

interface Patient {
  id: string;
  name: string;
  phone: string;
}

const MOCK_PATIENTS: Patient[] = [
  { id: '1', name: 'أحمد محمد الحسن', phone: '+971501234567' },
  { id: '2', name: 'فاطمة عبدالله', phone: '+971502345678' },
  { id: '3', name: 'خالد سعيد العمري', phone: '+971503456789' },
  { id: '4', name: 'نورة حسين', phone: '+971504567890' },
  { id: '5', name: 'عمر يوسف', phone: '+971505678901' },
  { id: '6', name: 'Rajesh Kumar', phone: '+919876543210' },
  { id: '7', name: 'Priya Sharma', phone: '+919765432109' },
  { id: '8', name: 'Amit Patel', phone: '+919654321098' },
  { id: '9', name: 'Sunita Devi', phone: '+919543210987' },
  { id: '10', name: 'Vikram Singh', phone: '+919432109876' },
  { id: '11', name: 'عبدالرحمن القاسم', phone: '+971506789012' },
  { id: '12', name: 'مريم الفهد', phone: '+971507890123' },
  { id: '13', name: 'Deepika Reddy', phone: '+919321098765' },
  { id: '14', name: 'سارة النعيمي', phone: '+971508901234' },
  { id: '15', name: 'Arjun Nair', phone: '+919210987654' },
  { id: '16', name: 'محمد العلي', phone: '+971509012345' },
  { id: '17', name: 'Kavita Mishra', phone: '+919109876543' },
  { id: '18', name: 'يوسف الشامسي', phone: '+971501122334' },
  { id: '19', name: 'Rahul Gupta', phone: '+919008765432' },
  { id: '20', name: 'لينا المنصوري', phone: '+971502233445' },
];

export function AsyncCombobox() {
  const list = useAsyncList<Patient>({
    async load({ filterText }) {
      await new Promise((r) => setTimeout(r, 300));
      const q = (filterText ?? '').toLowerCase();
      const results = q
        ? MOCK_PATIENTS.filter(
            (p) =>
              p.name.toLowerCase().includes(q) ||
              p.phone.includes(q)
          )
        : MOCK_PATIENTS.slice(0, 5);

      console.log('POST /api/patients/search', { body: { query: q } });
      return { items: results };
    },
  });

  return (
    <div style={{ border: '1px solid #ccc', padding: 16, borderRadius: 8 }}>
      <h2>2. Async Combobox (Patient Search)</h2>
      <ComboBox
        items={list.items}
        inputValue={list.filterText}
        onInputChange={list.setFilterText}
        onSelectionChange={(key) => {
          const patient = MOCK_PATIENTS.find((p) => p.id === key);
          if (patient) console.log('Selected:', patient);
        }}
      >
        <Label>Search patient by name or phone</Label>
        <div style={{ display: 'flex', gap: 4 }}>
          <Input
            style={{
              flex: 1,
              padding: '6px 8px',
              border: '1px solid #888',
              borderRadius: 4,
            }}
          />
        </div>
        <Popover>
          <ListBox>
            {(item: Patient) => (
              <ListBoxItem
                id={item.id}
                textValue={item.name}
                style={{ padding: '6px 8px', cursor: 'pointer' }}
              >
                <div>{item.name}</div>
                <div style={{ fontSize: 12, color: '#666' }}>{item.phone}</div>
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </ComboBox>
    </div>
  );
}
