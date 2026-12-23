// The secret store the tests watch: the real in-memory store, and which references it holds at this moment.
import { InMemorySecretStore } from '../../src/platform/secrets/index.ts';

/** For tests where nobody looks at whose secret it is. */
export const SOME_TENANT = '01900000-0000-7000-8000-000000000001';

export class WatchedSecrets extends InMemorySecretStore {
  get live(): ReadonlySet<string> {
    return new Set(this.refs());
  }
}
