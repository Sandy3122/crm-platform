import { DirectionProvider } from '@base-ui-components/react/direction-provider'
import { DateTimePicker } from './widgets/DateTimePicker'
import { AsyncCombobox } from './widgets/AsyncCombobox'
import { RtlDialogMenu } from './widgets/RtlDialogMenu'
import { DataTable } from './widgets/DataTable'
import { FormWithErrors } from './widgets/FormWithErrors'

const sectionStyle: React.CSSProperties = {
  marginBottom: 32,
  padding: 16,
  border: '1px solid #ddd',
  borderRadius: 8,
}

export default function App() {
  return (
    <DirectionProvider direction="rtl">
      <div dir="rtl" style={{ fontFamily: 'system-ui, sans-serif', padding: 24, maxWidth: 900, margin: '0 auto' }}>
        <h1>Base UI Spike — RTL</h1>

        <section style={sectionStyle}>
          <h2>1. Date-Time Picker (Dubai ↔ Kolkata)</h2>
          <DateTimePicker />
        </section>

        <section style={sectionStyle}>
          <h2>2. Async Combobox (Patient Search)</h2>
          <AsyncCombobox />
        </section>

        <section style={sectionStyle}>
          <h2>3. Dialog + Menu + Popover (RTL, keyboard)</h2>
          <RtlDialogMenu />
        </section>

        <section style={sectionStyle}>
          <h2>4. Data Table (row selection, keyboard nav)</h2>
          <DataTable />
        </section>

        <section style={sectionStyle}>
          <h2>5. Form with Problem-Details Errors</h2>
          <FormWithErrors />
        </section>
      </div>
    </DirectionProvider>
  )
}
