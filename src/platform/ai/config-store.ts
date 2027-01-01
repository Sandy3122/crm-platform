// What a business chose for AI (PADR-110 points 1, 3, 6 and 11), behind an interface. The gateway reads it on every call, so a
// change (a key replaced, a job switched off, the business's kill switch) applies to the next call without a restart.
// The database implementation comes with the migration (docs/build/TASKS-M15.md, "IX-11 core": ai_provider_key,
// ai_job_config, ai_settings); it reads inside the business's transaction and gets the key through `revealAiKey`.
import { isUuid } from '../ids.ts';
import type { SecretRef, SecretStore } from '../secrets/index.ts';
import { AI_KEY_PURPOSE, checkAiKeyValue, keyLast4, revealAiKey } from './keys.ts';
import { AiGatewayError, type AiJob, type AiProvider } from './types.ts';

export interface AiJobConfig {
  provider: AiProvider;
  /** the vendor's model id; one not on the vendor's list is kept, with a warning to the business (warn, don't block) */
  model: string;
  /** gate 4 of PADR-054 A: the business switched this job on */
  enabled: boolean;
}

export interface AiBusinessSwitches {
  /** the business's own AI kill switch: off stops every job of the business */
  aiEnabled: boolean;
  /** tell the customer an AI reply comes from an automated assistant (on by default; off shows a warning) */
  disclosure: boolean;
}

/** The settings of one business. Every read may throw; the gateway then refuses (`config_unavailable`). */
export interface AiTenantConfig {
  /** the decrypted key, or null when none is stored for the provider */
  getKey(provider: AiProvider): Promise<string | null>;
  getJobConfig(job: AiJob): Promise<AiJobConfig | null>;
  getSwitches(): Promise<AiBusinessSwitches>;
}

export interface AiTenantConfigStore {
  forTenant(tenantId: string): AiTenantConfig;
}

/** A business that never chose anything: AI off, the disclosure on. */
export const DEFAULT_AI_SWITCHES: Readonly<AiBusinessSwitches> = { aiEnabled: false, disclosure: true };

interface Held {
  keys: Map<AiProvider, { ref: SecretRef; last4: string }>;
  jobs: Map<AiJob, AiJobConfig>;
  switches: AiBusinessSwitches;
}

/** For tests (and development): the same contract, kept in memory; the keys go through the secret store like the real one. */
export class InMemoryAiConfigStore implements AiTenantConfigStore {
  readonly #secrets: SecretStore;
  readonly #tenants = new Map<string, Held>();

  constructor(secrets: SecretStore) {
    this.#secrets = secrets;
  }

  #held(tenantId: string): Held {
    if (!isUuid(tenantId)) throw new AiGatewayError('invalid_input');
    let h = this.#tenants.get(tenantId);
    if (!h) {
      h = { keys: new Map(), jobs: new Map(), switches: { ...DEFAULT_AI_SWITCHES } };
      this.#tenants.set(tenantId, h);
    }
    return h;
  }

  /** Stores (or replaces) a business's key; answers only the last 4 characters. */
  async putKey(tenantId: string, provider: AiProvider, value: string): Promise<{ last4: string }> {
    if (!checkAiKeyValue(value)) throw new AiGatewayError('invalid_input');
    const h = this.#held(tenantId);
    const known = h.keys.get(provider);
    if (known) await this.#secrets.rotate(known.ref, value, tenantId);
    else h.keys.set(provider, { ref: await this.#secrets.put(tenantId, AI_KEY_PURPOSE, value), last4: '' });
    const entry = h.keys.get(provider) as { ref: SecretRef; last4: string };
    entry.last4 = keyLast4(value);
    return { last4: entry.last4 };
  }

  async removeKey(tenantId: string, provider: AiProvider): Promise<void> {
    const h = this.#held(tenantId);
    const known = h.keys.get(provider);
    if (!known) return;
    await this.#secrets.remove(known.ref, tenantId);
    h.keys.delete(provider);
  }

  last4(tenantId: string, provider: AiProvider): string | null {
    return this.#held(tenantId).keys.get(provider)?.last4 ?? null;
  }

  setJobConfig(tenantId: string, job: AiJob, config: AiJobConfig | null): void {
    const h = this.#held(tenantId);
    if (config === null) h.jobs.delete(job);
    else h.jobs.set(job, { ...config });
  }

  setSwitches(tenantId: string, switches: Partial<AiBusinessSwitches>): void {
    const h = this.#held(tenantId);
    h.switches = { ...h.switches, ...switches };
  }

  forTenant(tenantId: string): AiTenantConfig {
    return {
      getKey: async (provider) => {
        const known = this.#held(tenantId).keys.get(provider);
        return known ? revealAiKey(this.#secrets, known.ref, tenantId) : null;
      },
      getJobConfig: async (job) => {
        const c = this.#held(tenantId).jobs.get(job);
        return c ? { ...c } : null;
      },
      getSwitches: async () => ({ ...this.#held(tenantId).switches }),
    };
  }
}
