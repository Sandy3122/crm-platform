// The "Ad and website" section of the lead page (M16-09, web part). API: GET /v1/inquiries/{id}/visit (`inquiries.view` in the
// lead's Location; never cached). It shows what the website kept about the visit that made this lead: the source, medium,
// campaign, term and content of the link, the page and the time, and any other kept URL values. A second touch is shown
// only when it is a different visit. When there was no visit the section is not drawn at all (a lead made by hand or by
// import has none); a refused or failed read says so inside the section, so the rest of the page is never held up.
// The API sends no click id and no visitor id, so none can appear here: this page cannot say that one is kept, or until
// when (open point for the API owner, in the task file).
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import { RecordSection } from '@/components/patterns/record-page';
import { ErrorState, LoadingState } from '@/components/patterns/states';
import { formatDateTime } from '@/lib/format';
import { FieldList } from '@/records/display';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import { MEANING_PATH } from '../ads/rules';
import {
  hasUnnamedValue,
  otherValues,
  type Touch,
  type TouchKind,
  touchesToShow,
  usualValue,
} from './visit-rules';

const usualLabel = (name: string): string => {
  switch (name) {
    case 'utm_source':
      return t('leads.visit.source', 'Source');
    case 'utm_medium':
      return t('leads.visit.medium', 'Medium');
    case 'utm_campaign':
      return t('leads.visit.campaign', 'Campaign');
    case 'utm_term':
      return t('leads.visit.term', 'Term');
    default:
      return t('leads.visit.content', 'Content');
  }
};

function useVisit(id: string) {
  return useQuery({
    queryKey: ['inquiries', id, 'visit'],
    retry: false,
    // a visit is read again every time the page is opened: it can change while a lead is worked
    staleTime: 0,
    queryFn: async () => unwrap(await api().GET('/v1/inquiries/{id}/visit', { params: { path: { id } } })),
  });
}

function TouchFields({
  touch,
  kind,
  zone,
}: {
  touch: Touch;
  kind: TouchKind;
  zone: ReturnType<ReturnType<typeof useLocations>['placeFor']>;
}) {
  return (
    <FieldList
      fields={[
        {
          key: 'at',
          label: t('leads.visit.at', 'Time of the visit'),
          value: <span className="tabular-nums">{formatDateTime(touch.at, zone)}</span>,
        },
        ...(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const).map((name) => ({
          key: name,
          label: usualLabel(name),
          // a name that was not kept is left out, not shown as an empty line
          value: usualValue(touch.values, name),
        })),
        {
          key: 'page',
          label:
            kind === 'latest' || kind === 'latest_only'
              ? t('leads.visit.page', 'Page')
              : t('leads.visit.firstPage', 'First page'),
          value: touch.page ? (
            <bdi dir="ltr" className="break-all">
              {touch.page}
            </bdi>
          ) : undefined,
        },
        {
          key: 'referrer',
          label: t('leads.visit.referrer', 'Came from'),
          value: touch.referrer ? (
            <bdi dir="ltr" className="break-all">
              {touch.referrer}
            </bdi>
          ) : undefined,
        },
        ...otherValues(touch.values).map((v, i) => ({
          key: `other-${i}`,
          // the meaning the business gave the name, else the name itself (always a URL name, never a person's data)
          label: v.label ?? v.name,
          value: <bdi className="break-all">{v.value}</bdi>,
        })),
      ]}
    />
  );
}

export function LeadVisit({ id, locationId }: { id: string; locationId: string }) {
  const query = useVisit(id);
  const locations = useLocations();
  const zone = locations.placeFor(locationId);
  const title = t('leads.visit.title', 'Ad and website');
  if (query.status === 'pending') {
    return (
      <RecordSection title={title}>
        <LoadingState variant="table" rows={2} />
      </RecordSection>
    );
  }
  if (query.status === 'error') {
    // refused or gone: nothing to say about a visit the person may not see; any other failure can be tried again
    if (query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 404))
      return null;
    return (
      <RecordSection title={title}>
        <ErrorState
          title={t('leads.visit.error', 'The website visit could not be loaded')}
          description={t('leads.visit.error.help', 'Check your connection and try again.')}
          onRetry={() => void query.refetch()}
        />
      </RecordSection>
    );
  }
  const touches = touchesToShow(query.data.first, query.data.latest);
  if (touches.length === 0) return null;
  return (
    <RecordSection title={title} stacked>
      {touches.map(({ kind, touch }) => (
        <div
          key={kind}
          className={`flex flex-col gap-3 ${kind === 'latest' ? 'border-t border-[var(--color-line)] pt-5' : ''}`}
        >
          {kind === 'first' || kind === 'latest' ? (
            <h3 className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">
              {kind === 'first'
                ? t('leads.visit.firstVisit', 'First visit')
                : t('leads.visit.latestVisit', 'Latest visit')}
            </h3>
          ) : null}
          <TouchFields touch={touch} kind={kind} zone={zone} />
        </div>
      ))}
      {touches.some(({ touch }) => hasUnnamedValue(touch.values)) ? (
        // a value shown by its URL name has no label or meaning yet; the page it leads to says plainly when a person may not use it
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          <Link to={MEANING_PATH} className={textLink}>
            {t('leads.visit.meaningLink', 'Give values a meaning')}
          </Link>
        </p>
      ) : null}
    </RecordSection>
  );
}
