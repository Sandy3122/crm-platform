// The guide parts of the page "WhatsApp > Website tracking" (M15-S7-5): the ready-to-copy script line with the website's key
// filled in, the short steps for each way of building a website, and what to do when it does not work. Text only: the page
// shows the line in a code block and never runs it. The key is public (it sits in the page source of every website).

import { t } from '@/records/t';
import type { Website } from '../ads/data';
import { PANEL, QUIET } from '../ads/parts';
import { scriptTag } from './lead-forms-rules';
import { CopyValue } from './webhooks-parts';
import {
  nextScriptTag,
  PLATFORMS,
  platformName,
  platformSteps,
  scriptHelp,
  scriptTitle,
  stepsHelp,
  stepsTitle,
  troubles,
  troubleTitle,
} from './website-tracking-guide-words';

const HEADING = 'text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]';
const DETAILS = 'rounded-[var(--radius-control)] border border-[var(--color-line)] p-3';
const SUMMARY =
  'cursor-pointer rounded-[var(--radius-control)] text-[length:var(--text-sm)] font-medium text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

export function ScriptPanel({ site }: { site: Website }) {
  const origin = window.location.origin;
  return (
    <section aria-labelledby="script-h" className={`${PANEL} flex flex-col gap-4`} data-part="script">
      <h2 id="script-h" className={HEADING}>
        {`3. ${scriptTitle()}`}
      </h2>
      <p className={QUIET}>{scriptHelp()}</p>
      <CopyValue
        value={scriptTag(origin, site.public_key)}
        label={t('whatsapp.tracking.script.label', 'the script line')}
      />
      <div className="flex flex-col gap-2">
        <h3 className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">{stepsTitle()}</h3>
        <p className={QUIET}>{stepsHelp()}</p>
        <div className="flex flex-col gap-2" data-part="platforms">
          {PLATFORMS.map((id) => (
            <details key={id} className={DETAILS} data-platform={id}>
              <summary className={SUMMARY}>{platformName(id)}</summary>
              <ol className="mt-3 flex list-decimal flex-col gap-1.5 ps-5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {platformSteps(id).map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              {id === 'react' ? (
                <div className="mt-3">
                  <CopyValue
                    multiline
                    value={nextScriptTag(origin, site.public_key)}
                    label={t('whatsapp.tracking.script.next', 'the Next.js script line')}
                  />
                </div>
              ) : null}
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

export function Troubleshooting() {
  return (
    <section
      aria-labelledby="trouble-h"
      className={`${PANEL} flex flex-col gap-3`}
      data-part="troubleshooting"
    >
      <h2 id="trouble-h" className={HEADING}>
        {troubleTitle()}
      </h2>
      <div className="flex flex-col gap-2">
        {troubles().map((x) => (
          <details key={x.id} className={DETAILS} data-trouble={x.id}>
            <summary className={SUMMARY}>{x.title}</summary>
            <p className={`${QUIET} mt-2`}>{x.body}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
