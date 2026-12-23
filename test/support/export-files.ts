// Where a file of an export lies: in the folder of the run that wrote it (M12-05). For exports with one run.
import type { Files } from '../../src/platform/files/index.ts';

export async function exportFileKey(
  files: Files,
  tenantId: string,
  exportId: string,
  name: string,
): Promise<string> {
  const keys = (await files.list(tenantId, `exports/${exportId}/`)).filter((k) => k.endsWith(`/${name}`));
  if (keys.length !== 1) throw new Error(`export ${exportId}: ${keys.length} files named ${name}`);
  return keys[0] as string;
}
