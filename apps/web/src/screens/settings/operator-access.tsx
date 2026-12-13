// Settings > Workspace > Operator access (M10-09). API: GET /v1/operator-access-requests and POST .../{id}/approve,
// /deny, /revoke (all `operator_access.manage`). A platform operator asks for time-limited, read-only access to this
// workspace (a support ticket code and a length); an admin decides. One row per request: who asks and why, the
// location label the operator typed (a claim they made, never proof: the words say so), the length asked for, the
// state, and who decided and when. Open requests offer Approve and Deny; running access offers Revoke.
// - Approving needs a second-factor check on this session within the last ten minutes. When the server answers 403
//   `second_factor_required` the screen says so and links to the Second factor screen (a link, not a dead end). Any
//   other refusal is worded on its own, with no such link.
// - A decision another admin already made answers 409 `operator_access_not_open`: the list is read again (the hook
//   does it) so the row shows what really happened, and the message says so. Nothing is retried by itself.
// - A button with a decision on its way ignores a second press but stays focusable, so a keyboard user keeps their
//   place. After a decision, focus moves to the heading when the row lost its button.
// - No question is asked before a decision: each button names the ticket, and a mistaken Approve is undone with Revoke
//   (it ends access and every operator session at once).
import { Check, ShieldCheck, ShieldOff, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { ApiError, isForbidden, problemMessage } from '@/api/errors';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime, type Place } from '@/lib/format';
import { EmptyPlace } from '@/records/display';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import {
  type Decision,
  type OperatorAccessRequest,
  useDecideOperatorAccess,
  useOperatorAccessRequests,
} from '@/records/operator-access';
import { RecordList } from '@/records/record-states';
import { num, t } from '@/records/t';
import { SettingsPage } from './frame';

const SECOND_FACTOR_PAGE = '/settings/account/second-factor';

type Shown = 'pending' | 'approved' | 'ended' | 'denied' | 'revoked';

/** An approved request whose time has run out has ended (the API has no separate status for it). */
function shownState(r: OperatorAccessRequest, now: number): Shown {
  if (r.status === 'approved' && r.expires_at && Date.parse(r.expires_at) <= now) return 'ended';
  return r.status;
}

const STATE: Record<Shown, { label: () => string; variant: NonNullable<BadgeProps['variant']> }> = {
  pending: {
    label: () => t('settings.operatorAccess.state.pending', 'Waiting for a decision'),
    variant: 'warning',
  },
  approved: { label: () => t('settings.operatorAccess.state.approved', 'Approved'), variant: 'success' },
  ended: { label: () => t('settings.operatorAccess.state.ended', 'Ended'), variant: 'secondary' },
  denied: { label: () => t('settings.operatorAccess.state.denied', 'Denied'), variant: 'secondary' },
  revoked: { label: () => t('settings.operatorAccess.state.revoked', 'Revoked'), variant: 'danger' },
};

interface Failure {
  message: string;
  /** the refusal was `second_factor_required`: offer the way to verify */
  secondFactor: boolean;
}

function failureOf(error: unknown, decision: Decision): Failure {
  if (!(error instanceof ApiError)) {
    return {
      message: t(
        'settings.operatorAccess.offline',
        'We could not reach the server. Check your connection and try again.',
      ),
      secondFactor: false,
    };
  }
  if (error.status === 403 && error.code === 'second_factor_required') {
    return {
      message: t(
        'settings.operatorAccess.secondFactorRequired',
        'Approving needs a second factor verified in the last 10 minutes. Verify your second factor, then approve again.',
      ),
      secondFactor: true,
    };
  }
  if (error.status === 409 && error.code === 'operator_access_not_open') {
    return {
      message:
        decision === 'revoke'
          ? t(
              'settings.operatorAccess.notOpen.revoke',
              'This access had already ended. The list now shows its latest state.',
            )
          : t(
              'settings.operatorAccess.notOpen.decide',
              'This request was already decided. The list now shows its latest state.',
            ),
      secondFactor: false,
    };
  }
  if (error.status === 409 && error.code === 'operator_access_conflict') {
    return {
      message: t(
        'settings.operatorAccess.conflict',
        'This operator is staff of this workspace, or an earlier access of theirs is still running. It cannot be approved now.',
      ),
      secondFactor: false,
    };
  }
  if (isForbidden(error)) {
    return {
      message: t(
        'settings.operatorAccess.forbidden',
        'You cannot do this. Approving needs every permission the operator would be able to read, held across the whole workspace.',
      ),
      secondFactor: false,
    };
  }
  return { message: problemMessage(error), secondFactor: false };
}

export function Component() {
  const query = useOperatorAccessRequests();
  const place = useLocations().placeFor(null);
  const requests = query.data?.data ?? [];
  const [failure, setFailure] = useState<Failure | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const now = Date.now();

  return (
    <SettingsPage
      title={t('settings.operatorAccess.title', 'Operator access')}
      description={t(
        'settings.operatorAccess.description',
        'Platform operators ask for time-limited, read-only access to this workspace to help with a support ticket. Nothing is open until you approve it, and you can end access at any time.',
      )}
      headingRef={headingRef}
      {...(query.status === 'success' ? { count: requests.length } : {})}
    >
      <RecordList
        query={query}
        isEmpty={requests.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={ShieldCheck}
            iconName="ShieldCheck"
            title={t('settings.operatorAccess.empty.title', 'No requests')}
            description={t(
              'settings.operatorAccess.empty.description',
              'When a platform operator asks for access, the request appears here.',
            )}
          />
        }
      >
        {failure ? (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--color-danger)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-danger)]"
          >
            <p>{failure.message}</p>
            {failure.secondFactor ? (
              <p>
                <Link to={SECOND_FACTOR_PAGE} className={textLink}>
                  {t('settings.operatorAccess.verifyLink', 'Verify your second factor')}
                </Link>
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
          <Table aria-label={t('settings.operatorAccess.table', 'Operator access requests')}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('settings.operatorAccess.col.request', 'Request')}</TableHead>
                <TableHead scope="col">
                  {t('settings.operatorAccess.col.location', 'Location they gave')}
                </TableHead>
                <TableHead scope="col">{t('settings.operatorAccess.col.length', 'Length')}</TableHead>
                <TableHead scope="col">{t('settings.operatorAccess.col.state', 'State')}</TableHead>
                <TableHead scope="col">{t('settings.operatorAccess.col.decided', 'Decided')}</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">{t('settings.operatorAccess.col.actions', 'Actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {requests.map((r) => (
                <Row
                  key={r.id}
                  request={r}
                  now={now}
                  place={place}
                  onStart={() => setFailure(null)}
                  onDone={() => headingRef.current?.focus()}
                  onFail={setFailure}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      </RecordList>
    </SettingsPage>
  );
}

/**
 * One row owns its own mutation, so two decisions in flight on different rows each finish on their own (a mutation
 * instance only reports its latest call, which would drop the first one's answer). `mutateAsync` settles for every call.
 */
function Row({
  request: r,
  now,
  place,
  onStart,
  onDone,
  onFail,
}: {
  request: OperatorAccessRequest;
  now: number;
  place: Place;
  onStart: () => void;
  onDone: () => void;
  onFail: (failure: Failure) => void;
}) {
  const decide = useDecideOperatorAccess();
  const sending = useRef(false);
  const busy = decide.isPending;
  const onDecide = async (decision: Decision) => {
    if (sending.current) return;
    sending.current = true;
    onStart();
    try {
      await decide.mutateAsync({ id: r.id, decision });
      onDone();
    } catch (error) {
      onFail(failureOf(error, decision));
    } finally {
      sending.current = false;
    }
  };
  const state = STATE[shownState(r, now)];
  const when = (iso: string) => formatDateTime(iso, place);
  return (
    <TableRow>
      <TableCell>
        <span className="block font-medium">{r.ticket_code}</span>
        <span className="block text-[length:var(--text-xs)] text-[var(--color-muted)]" dir="ltr">
          {r.operator_subject}
        </span>
        <span className="block text-[length:var(--text-xs)] text-[var(--color-muted)]">
          {t('settings.operatorAccess.asked', 'Asked {when}', { when: when(r.created_at) })}
        </span>
      </TableCell>
      <TableCell>
        {r.requested_location ? (
          <span dir="ltr">{r.requested_location}</span>
        ) : (
          <span className="text-[var(--color-muted)]">
            {t('settings.operatorAccess.noLocation', 'None given')}
          </span>
        )}
      </TableCell>
      <TableCell className="tabular-nums">
        {t('settings.operatorAccess.minutes', '{count} minutes', { count: num(r.requested_minutes) })}
      </TableCell>
      <TableCell>
        <Badge variant={state.variant}>{state.label()}</Badge>
        {r.status === 'approved' && r.expires_at ? (
          <span className="mt-1 block text-[length:var(--text-xs)] text-[var(--color-muted)]">
            {t('settings.operatorAccess.until', 'Until {when}', { when: when(r.expires_at) })}
          </span>
        ) : null}
        {r.revoked_at ? (
          <span className="mt-1 block text-[length:var(--text-xs)] text-[var(--color-muted)]">
            {when(r.revoked_at)}
          </span>
        ) : null}
      </TableCell>
      <TableCell>
        {r.decided_at ? (
          <>
            <span className="block">{when(r.decided_at)}</span>
            {r.decided_by ? (
              <span
                className="block break-all text-[length:var(--text-xs)] text-[var(--color-muted)]"
                dir="ltr"
              >
                {t('settings.operatorAccess.by', 'Decided by member {id}', { id: r.decided_by })}
              </span>
            ) : null}
          </>
        ) : (
          <span className="text-[var(--color-muted)]">{t('settings.operatorAccess.notYet', 'Not yet')}</span>
        )}
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap justify-end gap-2">
          {r.status === 'pending' ? (
            <>
              <Button
                size="sm"
                aria-label={t('settings.operatorAccess.approve.label', 'Approve request {ticket}', {
                  ticket: r.ticket_code,
                })}
                isPending={busy}
                onPress={() => void onDecide('approve')}
              >
                <Icon icon={Check} name="Check" className="size-4" />
                {t('settings.operatorAccess.approve', 'Approve')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                aria-label={t('settings.operatorAccess.deny.label', 'Deny request {ticket}', {
                  ticket: r.ticket_code,
                })}
                isPending={busy}
                onPress={() => void onDecide('deny')}
              >
                <Icon icon={X} name="X" className="size-4" />
                {t('settings.operatorAccess.deny', 'Deny')}
              </Button>
            </>
          ) : null}
          {shownState(r, now) === 'approved' ? (
            <Button
              size="sm"
              variant="destructive"
              aria-label={t('settings.operatorAccess.revoke.label', 'Revoke access for {ticket}', {
                ticket: r.ticket_code,
              })}
              isPending={busy}
              onPress={() => void onDecide('revoke')}
            >
              <Icon icon={ShieldOff} name="ShieldOff" className="size-4" />
              {t('settings.operatorAccess.revoke', 'Revoke')}
            </Button>
          ) : null}
        </div>
      </TableCell>
    </TableRow>
  );
}
