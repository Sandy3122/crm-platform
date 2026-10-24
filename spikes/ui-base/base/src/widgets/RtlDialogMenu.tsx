import { Dialog } from '@base-ui-components/react/dialog'
import { Menu } from '@base-ui-components/react/menu'
import { Popover } from '@base-ui-components/react/popover'

const btnStyle: React.CSSProperties = {
  padding: '8px 16px',
  border: '1px solid #666',
  borderRadius: 4,
  background: '#fff',
  cursor: 'pointer',
  fontSize: 14,
  marginInlineEnd: 8,
}

const focusStyle = `
  [data-base-ui]:focus-visible, button:focus-visible, [role="menuitem"]:focus-visible {
    outline: 2px solid #2563eb;
    outline-offset: 2px;
  }
`

export function RtlDialogMenu() {
  return (
    <>
      <style>{focusStyle}</style>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {/* Dialog */}
        <Dialog.Root>
          <Dialog.Trigger style={btnStyle}>فتح الحوار</Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Backdrop style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 100 }} />
            <Dialog.Popup
              style={{
                position: 'fixed',
                insetBlockStart: '50%',
                insetInlineStart: '50%',
                transform: 'translate(-50%, -50%)',
                background: '#fff',
                borderRadius: 12,
                padding: 24,
                minWidth: 320,
                zIndex: 101,
                boxShadow: '0 8px 32px rgba(0,0,0,0.2)',
              }}
            >
              <Dialog.Title style={{ fontSize: 18, fontWeight: 600, marginBottom: 12 }}>
                تأكيد الحجز
              </Dialog.Title>
              <Dialog.Description style={{ marginBottom: 16, color: '#555' }}>
                هل تريد تأكيد هذا الحجز؟ يمكنك التعديل أو الإلغاء لاحقاً.
              </Dialog.Description>

              {/* Nested menu inside dialog */}
              <Menu.Root>
                <Menu.Trigger style={{ ...btnStyle, marginBottom: 12 }}>
                  خيارات إضافية ▾
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner sideOffset={4}>
                    <Menu.Popup style={{
                      background: '#fff',
                      border: '1px solid #ddd',
                      borderRadius: 8,
                      padding: 4,
                      boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                      minWidth: 180,
                      zIndex: 200,
                    }}>
                      <Menu.Item style={{ padding: '8px 12px', borderRadius: 4, cursor: 'pointer' }}>
                        إعادة جدولة
                      </Menu.Item>
                      <Menu.Item style={{ padding: '8px 12px', borderRadius: 4, cursor: 'pointer' }}>
                        إرسال تذكير
                      </Menu.Item>
                      <Menu.Item style={{ padding: '8px 12px', borderRadius: 4, cursor: 'pointer', color: '#dc2626' }}>
                        إلغاء الحجز
                      </Menu.Item>
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>

              {/* Nested popover inside dialog */}
              <Popover.Root>
                <Popover.Trigger style={btnStyle}>معلومات إضافية</Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner sideOffset={8}>
                    <Popover.Popup style={{
                      background: '#fffbeb',
                      border: '1px solid #f59e0b',
                      borderRadius: 8,
                      padding: 12,
                      maxWidth: 250,
                      zIndex: 200,
                    }}>
                      <p style={{ margin: 0, fontSize: 14 }}>
                        سيتم إرسال رسالة تأكيد عبر واتساب بعد الحفظ.
                      </p>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>

              <div style={{ marginTop: 16, display: 'flex', gap: 8, justifyContent: 'flex-start' }}>
                <Dialog.Close style={{ ...btnStyle, background: '#2563eb', color: '#fff', border: 'none' }}>
                  تأكيد
                </Dialog.Close>
                <Dialog.Close style={btnStyle}>إلغاء</Dialog.Close>
              </div>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      </div>
    </>
  )
}
