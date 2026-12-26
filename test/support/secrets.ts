// The secret store the tests watch: the real in-memory store, and which references it holds at this moment.
import { InMemorySecretStore, type SecretRef } from '../../src/platform/secrets/index.ts';

/** For tests where nobody looks at whose secret it is. */
export const SOME_TENANT = '01900000-0000-7000-8000-000000000001';

/**
 * Whose secret it is is not looked at here (M15: the business a caller names is left out), so a rig may store every token for
 * SOME_TENANT. The business check itself is tested on the real stores (test/secret-orphans.test.ts, test/secrets-aws.test.ts).
 */
export class WatchedSecrets extends InMemorySecretStore {
  get live(): ReadonlySet<string> {
    return new Set(this.refs());
  }

  override reveal(ref: SecretRef): Promise<string> {
    return super.reveal(ref);
  }

  override rotate(ref: SecretRef, value: string): Promise<void> {
    return super.rotate(ref, value);
  }

  override remove(ref: SecretRef): Promise<void> {
    return super.remove(ref);
  }
}
