// Is a finished export still whole (M12-05)? Offboarding asks before the clinic's receipt counts and once more before anything
// is deleted: from then on the export is all the clinic has. Every file the manifest lists is read back on the server, as a
// stream, and its size and checksum compared; the manifest file must say what the export's row says. Reads only.
import { isDeepStrictEqual } from 'node:util';
import { type Files, FilesError } from '../files/index.ts';
import { EXPORT_FORMAT, type ExportManifest, exportFolder, MANIFEST_NAME } from './core.ts';

/** a file that is not there, was altered, or has a name the helper refuses: damage. Anything else (a disk error) is thrown. */
const DAMAGE = ['not_found', 'integrity', 'invalid_key'];

export async function exportIsWhole(
  files: Files,
  tenantId: string,
  exportId: string,
  manifest: ExportManifest,
): Promise<boolean> {
  if (manifest.format !== EXPORT_FORMAT || manifest.export_id !== exportId) return false;
  const listed = Array.isArray(manifest.files) ? manifest.files : [];
  if (listed.length === 0 || new Set(listed.map((f) => f.name)).size !== listed.length) return false;
  const folder = exportFolder(exportId, manifest);
  try {
    const own = JSON.parse((await files.get(tenantId, `${folder}${MANIFEST_NAME}`)).toString('utf8'));
    if (!isDeepStrictEqual(own, manifest)) return false;
    for (const f of listed) {
      const d = await files.digest(tenantId, `${folder}${f.name}`);
      if (d.bytes !== f.bytes || d.sha256 !== f.sha256) return false;
    }
    return true;
  } catch (e) {
    if (e instanceof SyntaxError || (e instanceof FilesError && DAMAGE.includes(e.code))) return false;
    throw e;
  }
}
