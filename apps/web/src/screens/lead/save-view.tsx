// "Save view" on the Leads list (UI1-07): names the filters that are applied right now and saves them through
// POST /v1/saved-views (entity_type inquiry). The view stores filters only (ids and fixed words, never search text);
// "share" lets everyone who can see Leads pick it, and each of them still sees only their own rows. Opens in a sheet
// like every form (no route, nothing kept after it closes). The form itself is shared with the inbox (records/saved-view-forms).
import { Bookmark } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { entityLabel } from '@/nav/labels';
import { FormSheet } from '@/records/form-sheet';
import { SaveViewForm } from '@/records/saved-view-forms';
import { lower, t } from '@/records/t';
import { type LeadFilters, toViewFilters } from './views';

export { VIEW_NAME_MAX } from '@/records/saved-view-forms';

export function SaveViewButton({ filters }: { filters: LeadFilters }) {
  const [open, setOpen] = useState(false);
  const leads = lower(entityLabel('inquiry', 'many'));
  return (
    <>
      <Button variant="outline" onPress={() => setOpen(true)}>
        <Icon icon={Bookmark} name="Bookmark" className="size-4" />
        {t('leads.views.save', 'Save view')}
      </Button>
      <FormSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('leads.views.save.title', 'Save this view')}
        description={t(
          'leads.views.save.description',
          'Saves the filters you have applied now. It keeps filters only: each person still sees their own {leads}.',
          { leads },
        )}
      >
        <SaveViewForm
          entity="inquiry"
          filters={toViewFilters(filters)}
          shareLabel={t('leads.views.share', 'Share with everyone who can see {leads}', { leads })}
          onClose={() => setOpen(false)}
        />
      </FormSheet>
    </>
  );
}
