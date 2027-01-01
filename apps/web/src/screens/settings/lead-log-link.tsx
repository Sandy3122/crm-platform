// "See in Lead log" (M15-L5): a link from a page about one kind of source to the Lead log, opened on that source. The filter
// travels in the router state (codes and an id), never in the address, and the Lead log reads it once when it opens.
import { Link } from 'react-router';
import { entityLabel } from '@/nav/labels';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { LEAD_LOG_PATH, type LeadLogLinkState, linkState } from './lead-log-rules';

export function LeadLogLink({ filter }: { filter: LeadLogLinkState['leadLog'] }) {
  return (
    <Link to={LEAD_LOG_PATH} state={linkState(filter)} className={textLink} data-lead-log-link>
      {t('leadLog.link', 'See in {lead} log', { lead: entityLabel('inquiry', 'one') })}
    </Link>
  );
}
