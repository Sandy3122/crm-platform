// The sheet that adds a website or changes one (M16-07). Name, the website addresses (one to a line) and the start mode.
// The key is made by the server and never typed. A change sends only the fields the person changed, so a field that
// somebody else changed meanwhile is not overwritten by a copy of the old value. After a 412 the typed text stays and a
// field the person did not touch takes the newest value. Nothing here is personal data, and nothing is kept after the sheet.
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { addWebsite, changeWebsite, SITES, useWebsiteWrite, type Website, type Written } from './data';
import { QUIET } from './parts';
import {
  type ConsentMode,
  checkWebsite,
  mergeReloaded,
  NAME_MAX,
  patchOf,
  tidyOrigins,
  valuesOf,
  type WebsiteValues,
} from './rules';
import { modeHelp, modeName, modeNote, originsHelp, problemWords } from './words';

type S = components['schemas'];
const MODES: readonly ConsentMode[] = ['immediate', 'wait'];
const EMPTY: WebsiteValues = { name: '', origins: '', mode: 'immediate' };

export function WebsiteForm({
  website,
  onClose,
  onSaved,
}: {
  /** the live record of the website being changed (its version moves on after a Reload); none: add */
  website?: Website;
  onClose: () => void;
  onSaved: (saved: Written, created: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const modeId = useId();
  const noteId = useId();
  const [base, setBase] = useState<WebsiteValues>(website ? valuesOf(website) : EMPTY);
  // the version the person started from: it moves on only at Reload, never because the page read the website again (that
  // would let a save overwrite a colleague's change of the same field without a 412)
  const [version, setVersion] = useState(website?.version);
  const [values, setValues] = useState<WebsiteValues>(base);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const create = useWebsiteWrite<S['TrackingWebsiteCreate']>({ send: addWebsite, inSheet: true });
  const change = useWebsiteWrite<S['TrackingWebsitePatch']>({
    ...(website ? { id: website.id } : {}),
    ...(version !== undefined ? { version } : {}),
    send: changeWebsite(website?.id ?? ''),
    inSheet: true,
  });
  const write = website ? change : create;

  const submit = async () => {
    const problems = checkWebsite(values);
    setErrors(Object.fromEntries(problems.map((p) => [p.field, problemWords(p)])));
    if (problems.length > 0) return;
    let saved: Written | null;
    if (website) {
      const patch = patchOf(values, base);
      if (!patch) {
        onClose(); // nothing changed: nothing to send
        return;
      }
      saved = await change.submit(patch);
    } else {
      saved = await create.submit({
        name: values.name.trim(),
        allowed_origins: tidyOrigins(values.origins),
        consent_mode: values.mode,
      });
    }
    if (saved) {
      onSaved(saved, !website);
      onClose();
    }
  };

  // 412: read the website again; what was typed stays, an untouched field takes the newest value
  const reload = async () => {
    if (!website) return;
    await write.refresh();
    await write.reload();
    const latest = queryClient.getQueryData<Website>([SITES, website.id]);
    if (!latest) return;
    const fresh = valuesOf(latest);
    setValues((typed) => mergeReloaded(typed, base, fresh));
    setBase(fresh);
    setVersion(latest.version);
  };

  return (
    <SheetForm
      write={write}
      submitLabel={
        website ? t('ads.websites.form.save', 'Save changes') : t('ads.websites.form.create', 'Add website')
      }
      pendingLabel={
        website ? t('ads.websites.form.saving', 'Saving…') : t('ads.websites.form.adding', 'Adding…')
      }
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      <FormField
        name="name"
        label={t('ads.websites.field.name', 'Name')}
        description={t('ads.websites.field.name.help', 'Only you see this name. For example: Main website.')}
        value={values.name}
        onChange={(name) => setValues((v) => ({ ...v, name }))}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.name ? { error: errors.name } : {})}
      >
        <Input maxLength={NAME_MAX} autoComplete="off" />
      </FormField>
      <FormField
        name="allowed_origins"
        label={t('ads.websites.field.origins', 'Website addresses')}
        description={originsHelp()}
        value={values.origins}
        onChange={(origins) => setValues((v) => ({ ...v, origins }))}
        isRequired
        validationBehavior="aria"
        {...(errors.allowed_origins ? { error: errors.allowed_origins } : {})}
      >
        <Textarea rows={4} dir="ltr" spellCheck={false} autoComplete="off" />
      </FormField>
      <div className="flex flex-col gap-2">
        <span id={modeId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
          {t('ads.websites.field.mode', 'When to start saving visits')}
        </span>
        <RadioGroup
          aria-labelledby={modeId}
          aria-describedby={noteId}
          value={values.mode}
          onChange={(v) => setValues((cur) => ({ ...cur, mode: v === 'wait' ? 'wait' : 'immediate' }))}
          className="gap-3"
        >
          {MODES.map((m) => (
            <Radio key={m} value={m} className="items-start">
              <span className="flex flex-col">
                <span>{modeName(m)}</span>
                <span className={QUIET}>{modeHelp(m)}</span>
              </span>
            </Radio>
          ))}
        </RadioGroup>
        <p id={noteId} className={QUIET}>
          {modeNote()}
        </p>
      </div>
    </SheetForm>
  );
}
