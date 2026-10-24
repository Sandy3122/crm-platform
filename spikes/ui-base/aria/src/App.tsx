import { I18nProvider } from 'react-aria-components';
import { DateTimePicker } from './widgets/DateTimePicker';
import { AsyncCombobox } from './widgets/AsyncCombobox';
import { RtlDialogMenu } from './widgets/RtlDialogMenu';
import { DataTable } from './widgets/DataTable';
import { FormWithErrors } from './widgets/FormWithErrors';

export default function App() {
  return (
    <I18nProvider locale="ar-AE">
      <div dir="rtl" style={{ maxWidth: 900, margin: '0 auto', padding: 24, fontFamily: 'system-ui, sans-serif' }}>
        <h1>React Aria Spike — Base Comparison</h1>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <DateTimePicker />
          <AsyncCombobox />
          <RtlDialogMenu />
          <DataTable />
          <FormWithErrors />
        </div>
      </div>
    </I18nProvider>
  );
}
