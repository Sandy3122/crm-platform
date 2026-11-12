// The outcomes the list APIs accept for `outcome` (enum of GET /v1/inquiries and GET /v1/deals). Plain data, no
// components, so a rule or a unit test can use it.
export const OUTCOMES = ['open', 'won', 'lost'] as const;
export type Outcome = (typeof OUTCOMES)[number];
