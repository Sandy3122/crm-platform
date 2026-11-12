// Settings > Account > Profile (UI1-08). Read only: the API's session read (`GET /v1/auth/session`) answers the
// tenant, when this session ends and the CSRF token, and there is no profile route yet, so the page does not show or
// ask for a name, an e-mail, a language or a photo, and says so instead of showing empty boxes. What it does show:
// when this sign-in ends (in the viewer's own time zone) and the way to sign out. No secret is shown (the CSRF token
// and the tenant id stay out of the page), and nothing is kept in the browser.
import { LogOut } from 'lucide-react';
import { useNavigate } from 'react-router';
import { logout } from '@/api/auth';
import { useSession } from '@/api/session';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { formatDateTime } from '@/lib/format';
import { FieldList } from '@/records/display';
import { t } from '@/records/t';
import { SettingsPage } from './frame';

export function Component() {
  const session = useSession();
  const navigate = useNavigate();
  // logout clears every client cache even when the server cannot be reached; then the sign-in screen
  const signOut = () => {
    void logout()
      .catch(() => undefined)
      .finally(() => navigate('/sign-in', { replace: true }));
  };
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <SettingsPage
      title={t('settings.profile.title', 'Profile')}
      description={t('settings.profile.description', 'Your sign-in on this device.')}
    >
      <RecordSection title={t('settings.profile.session', 'This sign-in')}>
        <FieldList
          fields={[
            {
              key: 'ends',
              label: t('settings.profile.ends', 'Ends at the latest'),
              value: session ? formatDateTime(session.expiresAt, zone) : null,
            },
          ]}
        />
        <p className="mt-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.profile.idle',
            'It also ends sooner if you are inactive for a while. Signing out ends it now on this device.',
          )}
        </p>
        <div className="mt-4">
          <Button variant="outline" onPress={signOut}>
            <Icon icon={LogOut} name="LogOut" className="size-4" />
            {t('settings.profile.signOut', 'Sign out')}
          </Button>
        </div>
      </RecordSection>
      <RecordSection title={t('settings.profile.details', 'Your details')}>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.profile.details.none',
            'Your name, e-mail address and language cannot be shown or changed here yet. Ask your administrator.',
          )}
        </p>
      </RecordSection>
    </SettingsPage>
  );
}
