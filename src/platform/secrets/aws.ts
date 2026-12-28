// The AWS Secrets Manager store behind the SecretStore port (M15 C1; PADR-079 decision 10, PADR-041). The rules are the port's
// (index.ts); how they map here:
//
//  * The reference IS the secret's name (`sec_<purpose>_<32 hex>`, never a hyphen, so it can never be read as a partial ARN).
//    The tenant is the tag TENANT_TAG and the deployment the tag DEPLOYMENT_TAG (CRM_DEPLOYMENT_ID), both set in the same
//    CreateSecret call, so no secret exists for a moment without them.
//  * A secret of another deployment (a restored copy or a recovery test in the same account sees production's) is refused with
//    its own code, never not_found: `reveal`, `rotate` and `remove` answer `secret_of_other_deployment` and touch nothing, so a
//    caller that clears its row on not_found keeps it (a changed CRM_DEPLOYMENT_ID must not look like every secret gone; the
//    start check, src/app/secret-store-check.ts, refuses that start). A secret of another business answers
//    `secret_of_other_business` when the caller names its business. `listOwn` and `removeAllOf` leave both out.
//    Reading another deployment's secret is refused too: no restore step needs a copy to use production's live credentials (it would send real
//    messages), and a recovery of production itself keeps production's deployment id. The IAM condition on the tag is the
//    second fence (docs/runbooks/deploy-release.md).
//  * `remove` asks first whether the secret is there: a forced delete of a missing secret answers success [1], and the port says
//    "unknown is not_found". It deletes without a recovery window: a removed credential must not stay 30 days.
//  * `removeAllOf` lists by the tag, EVERY page, before it deletes anything; a page that fails is an error. The tag filter matches
//    the start of a value [2], so the whole tag (key and value) is compared, from the list and once more from DescribeSecret right
//    before each delete. A secret that is already gone is fine and is not counted, so a second run answers 0.
//  * One hard deadline per call to AWS, covering every retry (../deadline.ts), short connection and idle limits and few retries.
//    A timeout or any other failure is SecretError('unavailable'), never 'not_found'. Gone is only ResourceNotFoundException or a
//    DeletedDate; InvalidRequestException is an error.
//  * A `put` that fails may still have created the secret (AWS can finish after our deadline), and its caller never learns the
//    reference. So the store removes that name at once, best effort, and `listOwn` lets the daily orphan sweep (orphans.ts)
//    remove what that could not reach, also after the process stopped in between.
//  * No error, cause or log here carries a value, a reference or a tenant id: every AWS error becomes a SecretError with a code
//    only. The SDK's own logger is silenced.
//
// Read in the installed SDK (3.1197.0) types on 2026-12-26; NOT tried against AWS. [CHECK] in the AWS documentation before use:
//  - that ListSecrets filters with different keys are combined (AND) and that a secret marked for deletion is left out;
//  - that a secret marked for deletion answers InvalidRequestException to GetSecretValue / PutSecretValue (taken as an error);
//  - that a retry of a lost CreateSecret answer is not "already there": the SDK marks ClientRequestToken as an idempotency token
//    and fills it when the request is built, before its retries (read in the SDK schema, not seen on AWS);
//  - the IAM policy: secretsmanager:CreateSecret, TagResource (tag on create), GetSecretValue, PutSecretValue, DescribeSecret,
//    DeleteSecret and ListSecrets on `secret:sec_*` only, and kms:Encrypt/Decrypt/GenerateDataKey on the key when one is named.
// [1] DeleteSecretRequest.ForceDeleteWithoutRecovery in the SDK types. [2] SDK type `Filter`: "tag-value: Prefix match".
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
  type Tag,
} from '@aws-sdk/client-secrets-manager';
import { withDeadline } from '../deadline.ts';
import {
  checkBusiness,
  checkRef,
  checkTenant,
  checkValue,
  isSecretRef,
  newSecretRef,
  SecretError,
  type SecretRef,
  type SecretStore,
} from './index.ts';

/** The tag that names the tenant a secret belongs to. */
export const TENANT_TAG = 'crm:tenant';
/** The tag that names the deployment (CRM_DEPLOYMENT_ID) a secret belongs to. */
export const DEPLOYMENT_TAG = 'crm:deployment';
/** the recovery window of the operator's orphan removal (tools/ops/secret-orphans.ts): long enough to see a mistake */
export const ORPHAN_RECOVERY_DAYS = 7;

/** Limits of one call. Seconds, not minutes: a secret is read inside a request or a work item. */
export const SECRET_TIMING = {
  /** the whole call, every retry included */
  callMs: 6_000,
  /** to open a connection */
  connectMs: 1_500,
  /** a connection that sends nothing for this long is closed */
  idleMs: 3_000,
  /** tries in all (the first and two retries) */
  attempts: 3,
};

/** listing pages are 100 secrets; this many pages is far beyond any tenant and stops a store that never ends its list */
const MAX_PAGES = 10_000;

export interface AwsSecretStoreOptions {
  region: string;
  /** CRM_DEPLOYMENT_ID: every secret made gets it as a tag, and only secrets with it are read, changed or removed */
  deployment: string;
  /** the customer-managed KMS key new secrets are encrypted with (id, ARN or alias); absent = the account's default key */
  kmsKeyId?: string | undefined;
  /** tests only: a local stand-in for the service */
  endpoint?: string | undefined;
  /** tests only: made-up keys. Absent = the SDK's default chain (the task role on ECS) */
  credentials?: { accessKeyId: string; secretAccessKey: string } | undefined;
  /** tests only: shorter limits */
  timing?: Partial<typeof SECRET_TIMING> | undefined;
}

const SILENT = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

const nameOf = (e: unknown): string | undefined => {
  const n = (e as { name?: unknown } | null)?.name;
  return typeof n === 'string' ? n : undefined;
};
/** gone; a secret that waits for its deletion shows a DeletedDate in DescribeSecret instead */
const isGone = (e: unknown): boolean => nameOf(e) === 'ResourceNotFoundException';
const hasTag = (tags: Tag[] | undefined, key: string, value: string): boolean =>
  (tags ?? []).some((t) => t.Key === key && t.Value === value);
const hasTenantTag = (tags: Tag[] | undefined, tenantId: string): boolean =>
  hasTag(tags, TENANT_TAG, tenantId);
/** letters, digits and dashes, as CRM_DEPLOYMENT_ID */
export const DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;

export class AwsSecretStore implements SecretStore {
  readonly #client: SecretsManagerClient;
  readonly #kmsKeyId: string | undefined;
  readonly #timing: typeof SECRET_TIMING;
  readonly #deployment: string;

  constructor(options: AwsSecretStoreOptions) {
    if (!DEPLOYMENT_ID.test(options.deployment)) throw new SecretError('invalid');
    this.#deployment = options.deployment;
    this.#timing = { ...SECRET_TIMING, ...options.timing };
    this.#kmsKeyId = options.kmsKeyId;
    const t = this.#timing;
    this.#client = new SecretsManagerClient({
      region: options.region,
      maxAttempts: t.attempts,
      retryMode: 'standard',
      logger: SILENT,
      requestHandler: {
        connectionTimeout: t.connectMs,
        socketTimeout: t.idleMs,
        requestTimeout: t.callMs,
        throwOnRequestTimeout: true,
        logger: SILENT,
      },
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
    });
  }

  /** One call to AWS under the deadline. Every failure that is not mapped by the caller becomes 'unavailable'. */
  async #call<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return withDeadline(this.#timing.callMs, send);
  }

  async #create(tenantId: string, ref: string, value: string): Promise<void> {
    try {
      await this.#call((abortSignal) =>
        this.#client.send(
          new CreateSecretCommand({
            Name: ref,
            SecretString: value,
            Tags: [
              { Key: TENANT_TAG, Value: tenantId },
              { Key: DEPLOYMENT_TAG, Value: this.#deployment },
            ],
            ...(this.#kmsKeyId ? { KmsKeyId: this.#kmsKeyId } : {}),
          }),
          { abortSignal },
        ),
      );
    } catch (e) {
      // there already, or a secret of that name waits for its deletion
      if (nameOf(e) === 'ResourceExistsException' || nameOf(e) === 'InvalidRequestException')
        throw new SecretError('invalid');
      throw new SecretError('unavailable');
    }
  }

  async put(tenantId: string, purpose: string, value: string): Promise<SecretRef> {
    checkTenant(tenantId);
    checkValue(value);
    const ref = newSecretRef(purpose);
    try {
      await this.#create(tenantId, ref, value);
    } catch (e) {
      if (!(e instanceof SecretError && e.code === 'unavailable')) throw e;
      // nobody else knows this name: a create that AWS finishes after our deadline would stay. One try now; the orphan sweep
      // takes it when this try comes too early or the process stops first
      await this.#delete(ref).catch(() => undefined);
      throw e;
    }
    return ref;
  }

  async putAt(tenantId: string, ref: SecretRef, value: string): Promise<void> {
    checkTenant(tenantId);
    checkRef(ref);
    checkValue(value);
    await this.#create(tenantId, ref, value);
  }

  /** Throws not_found unless the secret is there and carries this deployment's tag. */
  /** Throws not_found when it is not there, and its own code when it is another deployment's or (named) business's. */
  async #mustBeOurs(ref: string, tenantId: string | undefined): Promise<Tag[]> {
    const tags = await this.#describe(ref);
    if (tags === undefined) throw new SecretError('not_found');
    if (!hasTag(tags, DEPLOYMENT_TAG, this.#deployment)) throw new SecretError('secret_of_other_deployment');
    if (tenantId !== undefined && !hasTenantTag(tags, tenantId))
      throw new SecretError('secret_of_other_business');
    return tags;
  }

  /**
   * The start check only (src/app/secret-store-check.ts): the deployment tag of a secret, null when it has none, undefined when
   * it is not there. Never the value.
   */
  async deploymentOf(ref: SecretRef): Promise<string | null | undefined> {
    checkRef(ref);
    const tags = await this.#describe(ref);
    if (tags === undefined) return undefined;
    return tags.find((t) => t.Key === DEPLOYMENT_TAG)?.Value ?? null;
  }

  /** This store's deployment id (CRM_DEPLOYMENT_ID). */
  get deployment(): string {
    return this.#deployment;
  }

  async reveal(ref: SecretRef, tenantId?: string): Promise<string> {
    checkRef(ref);
    await this.#mustBeOurs(ref, tenantId);
    let value: unknown;
    try {
      const out = await this.#call((abortSignal) =>
        this.#client.send(new GetSecretValueCommand({ SecretId: ref }), { abortSignal }),
      );
      value = out.SecretString;
    } catch (e) {
      throw await this.#failure(ref, e);
    }
    // a binary secret is none of ours
    if (typeof value !== 'string') throw new SecretError('invalid');
    return value;
  }

  async rotate(ref: SecretRef, value: string, tenantId?: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    await this.#mustBeOurs(ref, tenantId);
    try {
      await this.#call((abortSignal) =>
        this.#client.send(new PutSecretValueCommand({ SecretId: ref, SecretString: value }), { abortSignal }),
      );
    } catch (e) {
      throw await this.#failure(ref, e);
    }
  }

  /**
   * The error for a failed read or write of a secret. Gone is only ResourceNotFoundException; an InvalidRequestException (also
   * what a secret that waits for its deletion answers) is asked about once with DescribeSecret: not found or a DeletedDate there
   * is gone, anything else is an error.
   */
  async #failure(ref: string, e: unknown): Promise<SecretError> {
    if (isGone(e)) return new SecretError('not_found');
    if (nameOf(e) !== 'InvalidRequestException') return new SecretError('unavailable');
    try {
      return (await this.#describe(ref)) === undefined
        ? new SecretError('not_found')
        : new SecretError('unavailable');
    } catch {
      return new SecretError('unavailable');
    }
  }

  /** The secret's tags, or undefined when it is gone (ResourceNotFoundException) or has a DeletedDate; anything else throws. */
  async #describe(ref: string): Promise<Tag[] | undefined> {
    try {
      const out = await this.#call((abortSignal) =>
        this.#client.send(new DescribeSecretCommand({ SecretId: ref }), { abortSignal }),
      );
      return out.DeletedDate ? undefined : (out.Tags ?? []);
    } catch (e) {
      if (isGone(e)) return undefined;
      throw new SecretError('unavailable');
    }
  }

  async #delete(ref: string): Promise<void> {
    try {
      await this.#call((abortSignal) =>
        this.#client.send(new DeleteSecretCommand({ SecretId: ref, ForceDeleteWithoutRecovery: true }), {
          abortSignal,
        }),
      );
    } catch (e) {
      if (isGone(e)) return; // gone meanwhile: what was asked for
      throw new SecretError('unavailable');
    }
  }

  async remove(ref: SecretRef, tenantId?: string): Promise<void> {
    checkRef(ref);
    await this.#mustBeOurs(ref, tenantId);
    await this.#delete(ref);
  }

  /**
   * Every secret of the tenant and this deployment (both whole tags) with the time it was made, every page; a page that fails
   * is an error. For the orphan report (orphans.ts) and the operator's command only.
   */
  async listOwn(tenantId: string): Promise<{ ref: SecretRef; createdAt: Date | undefined }[]> {
    checkBusiness(tenantId);
    return this.#listTenant(tenantId);
  }

  async #listTenant(tenantId: string): Promise<{ ref: SecretRef; createdAt: Date | undefined }[]> {
    const found: { ref: SecretRef; createdAt: Date | undefined }[] = [];
    let token: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new SecretError('unavailable');
      const out = await this.#call((abortSignal) =>
        this.#client.send(
          new ListSecretsCommand({
            Filters: [
              { Key: 'tag-key', Values: [TENANT_TAG] },
              { Key: 'tag-value', Values: [tenantId] },
              { Key: 'name', Values: ['sec_'] },
            ],
            MaxResults: 100,
            ...(token ? { NextToken: token } : {}),
          }),
          { abortSignal },
        ),
      ).catch(() => {
        throw new SecretError('unavailable');
      });
      for (const entry of out.SecretList ?? []) {
        const name = entry.Name;
        if (
          name &&
          isSecretRef(name) &&
          hasTenantTag(entry.Tags, tenantId) &&
          hasTag(entry.Tags, DEPLOYMENT_TAG, this.#deployment) &&
          !seen.has(name)
        ) {
          seen.add(name);
          found.push({ ref: name as SecretRef, createdAt: entry.CreatedDate });
        }
      }
      token = out.NextToken || undefined;
      if (!token) return found;
    }
  }

  async removeAllOf(tenantId: string): Promise<number> {
    checkBusiness(tenantId);
    // 1. every page first: a page that fails throws before anything is deleted
    const names = (await this.#listTenant(tenantId)).map((s) => s.ref);
    // 2. each one: the whole tag once more, right before its deletion; one already gone is not counted
    let removed = 0;
    for (const name of names) {
      const tags = await this.#describe(name);
      if (!this.#isOurs(tags, tenantId)) continue;
      await this.#delete(name);
      removed++;
    }
    return removed;
  }

  #isOurs(tags: Tag[] | undefined, tenantId: string): tags is Tag[] {
    return (
      tags !== undefined && hasTenantTag(tags, tenantId) && hasTag(tags, DEPLOYMENT_TAG, this.#deployment)
    );
  }

  /**
   * The operator's orphan removal only (tools/ops/secret-orphans.ts): after the whole tag is checked once more, the secret is
   * deleted WITH a recovery window of ORPHAN_RECOVERY_DAYS, so a mistake can be restored (RestoreSecret). Every other removal
   * stays immediate. Answers false when it is gone or not this tenant's and this deployment's.
   */
  async removeRecoverable(tenantId: string, ref: SecretRef): Promise<boolean> {
    checkTenant(tenantId);
    checkRef(ref);
    if (!this.#isOurs(await this.#describe(ref), tenantId)) return false;
    try {
      await this.#call((abortSignal) =>
        this.#client.send(
          new DeleteSecretCommand({ SecretId: ref, RecoveryWindowInDays: ORPHAN_RECOVERY_DAYS }),
          {
            abortSignal,
          },
        ),
      );
    } catch (e) {
      if (isGone(e)) return false;
      throw new SecretError('unavailable');
    }
    return true;
  }
}
