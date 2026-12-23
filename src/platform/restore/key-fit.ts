// The erasure key of this process against the erasures of one tenant (M12-04; PADR-029, 042). A key that does not fit finds
// nobody and says nothing, so an erased person would come back. Used by the load and by the Unite read.
import type { TenantTx } from '../db/index.ts';
import { type FingerprintKeys, fingerprintKeysFit } from '../retention/index.ts';
import { RestoreRefused } from './core.ts';

/** Refuses unless `keys` recognise every erasure of this transaction's tenant. Erased nobody: any key, or none, will do. */
export async function refuseUnfitKeys(tx: TenantTx, keys: FingerprintKeys | undefined): Promise<void> {
  const fit = await fingerprintKeysFit(tx, keys);
  if (fit === 'missing') throw new RestoreRefused('fingerprint_key_missing');
  if (fit === 'wrong') throw new RestoreRefused('fingerprint_key_wrong');
}
