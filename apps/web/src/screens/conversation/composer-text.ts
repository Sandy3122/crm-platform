// Pure helpers of the inbox composer and header (M15-IX-7): the compact time left on the 24-hour window for the chip beside
// the name, and putting a piece of text (an emoji) where the caret is. No React here, so both run in a plain unit test.
import { i18n } from '@lingui/core';
import { t } from '@/records/t';

const unit = (value: number, of: 'hour' | 'minute'): string =>
  new Intl.NumberFormat(i18n.locale || undefined, {
    style: 'unit',
    unit: of,
    unitDisplay: 'narrow',
    maximumFractionDigits: 0,
  }).format(value);

/**
 * The chip's text: whole hours while an hour or more is left ("22h"), whole minutes under an hour ("45m"), "<1m" in the
 * last minute (never "0m" while time remains), and "Window closed" once the window has closed (the words of the list's badge). `minutesLeft` may be fractional.
 */
export function windowChipText(open: boolean, minutesLeft: number): string {
  if (!open) return t('inbox.window.chip.closed', 'Window closed');
  if (minutesLeft < 1) return t('inbox.window.chip.lt1', '<{time}', { time: unit(1, 'minute') });
  if (minutesLeft < 60) return unit(Math.floor(minutesLeft), 'minute');
  return unit(Math.floor(minutesLeft / 60), 'hour');
}

/**
 * `piece` put in place of the selection `start`..`end` of `value` (a caret is an empty selection). The positions are the
 * textarea's own (UTF-16 units), kept within the text; `caret` is the position right after the inserted piece.
 */
export function insertAt(
  value: string,
  start: number,
  end: number,
  piece: string,
): { value: string; caret: number } {
  const clamp = (n: number) => Math.min(Math.max(0, Number.isFinite(n) ? n : value.length), value.length);
  const from = clamp(Math.min(start, end));
  const to = clamp(Math.max(start, end));
  return { value: value.slice(0, from) + piece + value.slice(to), caret: from + piece.length };
}
