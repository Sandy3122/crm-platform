// One AI auto-reply, end to end except the send (PADR-110 points 7 to 9). The caller (the inbox processing, a later IX task)
// reads the chat and the business's settings inside the business's transaction, calls this, and then:
//   * `send`: sends the text through the ONE send path as a `reply` (which checks the window, the opt-out and the consent once
//     more at run time), marks the message "Sent by AI" for staff, and records the reply's time for the cap; a queued reply
//     reads the switches again (`gateway.canRun`, job `auto_reply`) right before it is sent;
//   * `handoff`: flags the chat for staff and sends the holding reply named (`standard` or `emergency`), or nothing (`none`);
//   * `no_reply`: nothing at all (a STOP, or there is no customer message to answer).
// Fail closed: every gateway error (no key, a refused key, a vendor error or timeout, an exhausted quota, a switch off) and
// every validator hit is a hand-off, never a send.
import type { TenantTx } from '../db/index.ts';
import { saidStopAnywhere } from '../inbound/index.ts';
import type { AiGateway } from './gateway.ts';
import {
  type AutoReplyBlock,
  type AutoReplyContext,
  type AutoReplyPromptInput,
  buildAutoReplyPrompt,
  type HoldingReply,
  OUTPUT_DEFAULT_MAX,
  type OutputPolicy,
  planAutoReply,
  type ValidatorRule,
  validateAutoReplyOutput,
  withDisclosure,
} from './safety.ts';
import { type AiErrorCode, isAiGatewayError } from './types.ts';

/** The one opt-out reading for an auto-reply: a STOP to ANY number of the business stops it (as an automated message). */
export async function readAutoReplyStop(tx: TenantTx, senderKey: string): Promise<boolean> {
  return saidStopAnywhere(tx, senderKey);
}

export type AutoReplyOutcome =
  | { kind: 'send'; text: string; sentByAi: true; tokens: { in: number; out: number } }
  | { kind: 'no_reply'; reason: AutoReplyBlock }
  | {
      kind: 'handoff';
      reason: AutoReplyBlock | 'ai_unavailable' | 'validator';
      holdingReply: HoldingReply;
      /** the rules that fired (validator), or the gateway's code: codes only, for the audit row and the counters */
      rules?: ValidatorRule[];
      errorCode?: AiErrorCode;
    };

export interface ComposeAutoReplyInput {
  gateway: Pick<AiGateway, 'run'>;
  tenant: string;
  ctx: AutoReplyContext;
  prompt: Omit<AutoReplyPromptInput, 'history' | 'maxLength' | 'nonce'>;
  policy: Omit<OutputPolicy, 'nonce'>;
  /** the business's disclosure setting (on by default) */
  disclosure: boolean;
  formatLocale?: string | undefined;
  correlationId?: string | undefined;
  /** tests only */
  nonce?: string | undefined;
}

export async function composeAutoReply(a: ComposeAutoReplyInput): Promise<AutoReplyOutcome> {
  const plan = planAutoReply(a.ctx);
  if (!plan.go)
    return plan.handoff
      ? { kind: 'handoff', reason: plan.reason, holdingReply: plan.holdingReply }
      : { kind: 'no_reply', reason: plan.reason };
  const maxLength = a.policy.maxLength ?? OUTPUT_DEFAULT_MAX;
  const built = buildAutoReplyPrompt({ ...a.prompt, history: a.ctx.history, maxLength, nonce: a.nonce });
  let text: string;
  let tokens: { in: number; out: number };
  try {
    const out = await a.gateway.run({
      tenant: a.tenant,
      job: 'auto_reply',
      input: { system: built.system, messages: built.messages },
      ...(a.correlationId ? { correlationId: a.correlationId } : {}),
    });
    text = out.text;
    tokens = out.usage;
  } catch (e) {
    return {
      kind: 'handoff',
      reason: 'ai_unavailable',
      holdingReply: 'standard',
      errorCode: isAiGatewayError(e) ? e.code : 'vendor_error',
    };
  }
  const checked = validateAutoReplyOutput(text, { ...a.policy, maxLength, nonce: built.nonce });
  if (!checked.ok)
    return { kind: 'handoff', reason: 'validator', holdingReply: 'standard', rules: checked.rules };
  return {
    kind: 'send',
    text: withDisclosure(checked.text, { disclosure: a.disclosure, formatLocale: a.formatLocale }),
    sentByAi: true,
    tokens,
  };
}
