// "Save view" on the Leads list (UI1-07): names the filters that are applied right now and saves them through
// POST /v1/saved-views (entity_type inquiry). The view stores filters only (ids and fixed words, never search text);
// "share" lets everyone who can see Leads pick it, and each of them still sees only their own rows. Opens in a sheet
// like every form (no route, nothing kept after it closes).
import { Bookmark } from 'lucide-react';
import { useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import type { SavedView } from '@/records/saved-views';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { type LeadFilters, toViewFilters } from './views';

export const VIEW_NAME_MAX = 200;

export function SaveViewButton({ filters }: { filters: LeadFilters }) {
  const [open, setOpen] = useState(false);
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
          { leads: lower(entityLabel('inquiry', 'many')) },
        )}
      >
        <SaveViewForm filters={filters} onClose={() => setOpen(false)} />
      </FormSheet>
    </>
  );
}

function SaveViewForm({ filters, onClose }: { filters: LeadFilters; onClose: () => void }) {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const write = useWrite<
    { entity_type: 'inquiry'; name: string; filters: Record<string, string>; shared: boolean },
    SavedView
  >({
    resource: 'saved-views',
    precondition: 'none',
    deferRefresh: true,
    place: (field) => (field === 'name' ? 'name' : null),
    send: (body, h) =>
      api().POST('/v1/saved-views', { params: { header: { 'Idempotency-Key': h.idempotencyKey } }, body }),
  });
  const submit = async () => {
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > VIEW_NAME_MAX) {
      write.errors.applyProblem(
        {
          errors: {
            name: [
              trimmed.length === 0
                ? t('leads.views.name.required', 'Enter a name for this view.')
                : t('leads.views.name.tooLong', 'Use {max} characters or fewer.', {
                    max: String(VIEW_NAME_MAX),
                  }),
            ],
          },
        },
        400,
      );
      return;
    }
    const done = await write.submit({
      entity_type: 'inquiry',
      name: trimmed,
      filters: toViewFilters(filters),
      shared,
    });
    if (done) {
      onClose();
      toast(t('leads.views.saved', 'View saved'));
    }
  };
  return (
    <SheetForm
      write={write}
      submitLabel={t('leads.views.save.submit', 'Save view')}
      pendingLabel={t('form.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="name"
        label={t('leads.views.name', 'Name')}
        value={name}
        onChange={setName}
        autoFocus
        isRequired
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <Checkbox isSelected={shared} onChange={setShared}>
        {t('leads.views.share', 'Share with everyone who can see {leads}', {
          leads: lower(entityLabel('inquiry', 'many')),
        })}
      </Checkbox>
    </SheetForm>
  );
}
