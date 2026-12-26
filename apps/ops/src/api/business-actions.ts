// The calls of Plan and limits, State, Close account, Restore or move, Needs a decision and the plan editor (M17-08 to
// M17-10); shapes as api/ops-openapi.yaml says (tags Plans, State, Close and move). apps/ops never imports the server's
// code, so they are written out here. Ids in addresses only, never a business name.
import type { Why } from '@ops/api/businesses';
import { ops } from '@ops/api/ops';
import type { BusinessState } from '@ops/lib/business-filters';

export type LimitValues = Record<string, number>;
export type LimitBounds = Record<string, { min: number; max: number; overridable?: false }>;

export interface LimitInfo {
  name: string;
  kind: 'cap' | 'allowance' | 'rate';
  overridable: boolean;
}

export interface CataloguePlan {
  code: string;
  limits: LimitValues;
  bounds: LimitBounds;
}

export interface Catalogue {
  limits: LimitInfo[];
  plans: CataloguePlan[];
}

export interface BusinessPlan {
  planCode: string;
  overrides: LimitValues;
  effectiveFrom: string | null;
  limits: LimitValues;
}

export interface PlanSet {
  planCode: string;
  overrides: LimitValues;
  limits: LimitValues;
}

export interface PlanEditPreview {
  code: string;
  created: boolean;
  limits: LimitValues;
  bounds: LimitBounds;
  businessesOnPlan: number;
  overridesOutside: number;
}

export interface DecisionDueItem {
  businessId: string;
  name: string | null;
  state: BusinessState | null;
  bundleId: string | null;
  bundleEndedOn: string | null;
  decisionDueOn: string | null;
}

export const STATE_COMMANDS = [
  'suspend',
  'reactivate',
  'extend',
  'start_maintenance',
  'end_maintenance',
] as const;
export type StateCommand = (typeof STATE_COMMANDS)[number];
export type Phase = BusinessState | 'maintenance';

export interface StateExtra {
  days?: number;
  acceptLeftBehind?: string[];
  acceptNotOnUnite?: string[];
  acceptEntriesLeft?: boolean;
}

export interface StatePreview {
  command: StateCommand;
  from: Phase;
  to: Phase;
  impact: { remindersDueNext7Days: number; openConversations: number; queuedSends: number };
}

export interface StateChanged {
  command: StateCommand;
  from: Phase;
  to: Phase;
  decisionDueOn: string | null;
  notified: boolean;
  remindersPassed: { bookingId: string; startsAt: string; laterSetup: boolean }[];
  messagesUnread: string[];
}

export const CLOSE_STEPS = ['request', 'freeze', 'export', 'confirm', 'delete'] as const;
export type CloseStep = (typeof CLOSE_STEPS)[number];

export interface CloseStanding {
  state: BusinessState;
  mode: 'normal' | 'maintenance';
  step: number | null;
  nextStep: CloseStep | null;
  exportId: string | null;
  receiptConfirmed: boolean;
  waitUntil: string | null;
  deletedAt: string | null;
  movedTo: string | null;
  moveSource: string | null;
  moveLoaded: boolean;
  notExported: { code: string }[];
}

export interface CloseFields {
  adminMembershipId?: string;
  sha256?: string;
  acceptNotExported?: string[];
}

/** The step's own result: codes, counts, ids and times only. */
export type StepResult = { step: number | string } & Record<string, unknown>;

export const MOVE_STEPS = ['export_for_move', 'cancel_move'] as const;
export type MoveStep = (typeof MOVE_STEPS)[number];

export interface MoveFields {
  fromBusinessId: string;
  toBusinessId?: string;
  adminMembershipId?: string;
  acceptWaiting?: boolean;
}

const id = (businessId: string) => `/businesses/${encodeURIComponent(businessId)}`;

export const plans = {
  catalogue: () => ops.get<Catalogue>('/plans'),
  ofBusiness: (businessId: string) => ops.get<BusinessPlan>(`${id(businessId)}/plan`),
  preview: (businessId: string, body: { planCode: string; overrides: LimitValues }) =>
    ops.post<PlanSet>(`${id(businessId)}/plan/preview`, body),
  set: (businessId: string, body: { planCode: string; overrides: LimitValues } & Why) =>
    ops.post<PlanSet>(`${id(businessId)}/plan`, body),
  previewEdit: (code: string, body: { limits: LimitValues; bounds: LimitBounds }) =>
    ops.post<PlanEditPreview>(`/plans/${encodeURIComponent(code)}/preview`, body),
  save: (code: string, body: { limits: LimitValues; bounds: LimitBounds; reason: string; ticket?: string }) =>
    ops.request<{ code: string; created: boolean }>('PUT', `/plans/${encodeURIComponent(code)}`, body),
};

export const lifecycle = {
  decisionDue: () => ops.get<{ items: DecisionDueItem[] }>('/decision-due'),
  preview: (businessId: string, command: StateCommand, extra: StateExtra) =>
    ops.post<StatePreview>(`${id(businessId)}/state/${command}/preview`, extra),
  change: (businessId: string, command: StateCommand, body: StateExtra & Why) =>
    ops.post<StateChanged>(`${id(businessId)}/state/${command}`, body),
  clinicPhone: (businessId: string, body: { phone: string | null } & Why) =>
    ops.post<{ set: boolean }>(`${id(businessId)}/clinic-phone`, body),
};

export const closing = {
  standing: (businessId: string) => ops.get<CloseStanding>(`${id(businessId)}/close`),
  preview: (businessId: string, step: CloseStep) =>
    ops.post<{ step: CloseStep; inOrder: boolean; standing: CloseStanding }>(
      `${id(businessId)}/close/${step}/preview`,
      {},
    ),
  run: (businessId: string, step: CloseStep, body: CloseFields & Why) =>
    ops.post<StepResult>(`${id(businessId)}/close/${step}`, body),
};

export const moves = {
  preview: (step: MoveStep, body: MoveFields) => ops.post<StepResult>(`/moves/${step}/preview`, body),
  run: (step: MoveStep, body: MoveFields & Why) => ops.post<StepResult>(`/moves/${step}`, body),
};
