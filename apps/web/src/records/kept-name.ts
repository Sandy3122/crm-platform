// Names kept in history after a setting was deleted (PADR-107 point 5). Kept here, apart from delete-words.ts, so history and
// report screens can show them without loading the Delete dialog's words.
//
// The database writes a fixed English placeholder when a history row arrives with neither a reference nor a kept name (a
// restore from an older export: schema 110, `platform.history_label_fallback`). Those placeholders are data, not words, so
// every screen passes a kept name through `storedName` and the placeholder is shown in the reader's language (M15-DEL-F).
import { t } from './t';

/** The placeholders of schema 110, as the database writes them. Never shown as they are. */
const PLACEHOLDERS: Record<string, () => string> = {
  '(deleted stage)': () => t('delete.keptName.stage', 'a deleted stage'),
  '(deleted automation)': () => t('delete.keptName.automation', 'A deleted automation'),
};

/** A kept name as it is, or the database's placeholder in words. */
export function storedName(name: string): string {
  return PLACEHOLDERS[name]?.() ?? name;
}

/** A kept name of a deleted setting: "Consultation (deleted)"; a placeholder already says it was deleted. */
export function deletedName(name: string): string {
  const placeholder = PLACEHOLDERS[name];
  return placeholder ? placeholder() : t('delete.keptName', '{name} (deleted)', { name });
}
