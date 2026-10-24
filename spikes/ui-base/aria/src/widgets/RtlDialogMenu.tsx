import {
  DialogTrigger,
  Dialog,
  Modal,
  ModalOverlay,
  Heading,
  Button,
  MenuTrigger,
  Menu,
  MenuItem,
  Popover as AriaPopover,
} from 'react-aria-components';

const btnStyle: React.CSSProperties = {
  padding: '8px 16px',
  border: '1px solid #888',
  borderRadius: 4,
  background: '#fff',
  cursor: 'pointer',
};

const menuItemStyle: React.CSSProperties = {
  padding: '8px 12px',
  cursor: 'pointer',
  outline: 'none',
};

export function RtlDialogMenu() {
  return (
    <div style={{ border: '1px solid #ccc', padding: 16, borderRadius: 8 }}>
      <h2>3. Dialog + Dropdown Menu + Popover (RTL, Keyboard)</h2>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {/* Dialog */}
        <DialogTrigger>
          <Button style={btnStyle}>فتح الحوار (Open Dialog)</Button>
          <ModalOverlay
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Modal
              style={{
                background: '#fff',
                padding: 24,
                borderRadius: 8,
                minWidth: 300,
              }}
            >
              <Dialog>
                {({ close }) => (
                  <>
                    <Heading slot="title">تفاصيل الحجز</Heading>
                    <p>هذا حوار مع اتجاه من اليمين إلى اليسار</p>
                    <p>Focus is trapped. Press Escape to close.</p>
                    <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
                      <MenuTrigger>
                        <Button style={btnStyle}>القائمة (Menu) ▼</Button>
                        <AriaPopover>
                          <Menu
                            style={{
                              background: '#fff',
                              border: '1px solid #ccc',
                              borderRadius: 4,
                              padding: 4,
                              minWidth: 150,
                            }}
                            onAction={(key) => console.log('Menu action:', key)}
                          >
                            <MenuItem id="edit" style={menuItemStyle}>
                              تعديل (Edit)
                            </MenuItem>
                            <MenuItem id="reschedule" style={menuItemStyle}>
                              إعادة الجدولة (Reschedule)
                            </MenuItem>
                            <MenuItem id="cancel" style={menuItemStyle}>
                              إلغاء (Cancel)
                            </MenuItem>
                          </Menu>
                        </AriaPopover>
                      </MenuTrigger>
                      <Button style={btnStyle} onPress={close}>
                        إغلاق (Close)
                      </Button>
                    </div>
                  </>
                )}
              </Dialog>
            </Modal>
          </ModalOverlay>
        </DialogTrigger>

        {/* Standalone dropdown menu */}
        <MenuTrigger>
          <Button style={btnStyle}>إجراءات (Actions) ▼</Button>
          <AriaPopover>
            <Menu
              style={{
                background: '#fff',
                border: '1px solid #ccc',
                borderRadius: 4,
                padding: 4,
                minWidth: 150,
              }}
              onAction={(key) => console.log('Standalone menu:', key)}
            >
              <MenuItem id="view" style={menuItemStyle}>عرض (View)</MenuItem>
              <MenuItem id="print" style={menuItemStyle}>طباعة (Print)</MenuItem>
              <MenuItem id="delete" style={menuItemStyle}>حذف (Delete)</MenuItem>
            </Menu>
          </AriaPopover>
        </MenuTrigger>
      </div>
    </div>
  );
}
