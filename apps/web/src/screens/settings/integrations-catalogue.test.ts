// The Integrations page must never claim a connection the server did not report (LEADSAKA_ADAPTATION.md §6).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONNECTORS, GROUP_ORDER, groupedConnectors } from './integrations-catalogue';

describe('integrations catalogue', () => {
  it('has unique ids and a message id for every summary', () => {
    expect(new Set(CONNECTORS.map((c) => c.id)).size).toBe(CONNECTORS.length);
    for (const c of CONNECTORS) expect(c.summary.id).toMatch(/^integrations\.[a-z]+\.summary$/);
  });

  it('puts every connector in a known group, in order, with no empty group', () => {
    for (const c of CONNECTORS) expect(GROUP_ORDER).toContain(c.group);
    const groups = groupedConnectors();
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) expect(g.items.length).toBeGreaterThan(0);
  });

  it('carries no connection state: nothing here can say Connected', () => {
    const source = readFileSync(new URL('./integrations-catalogue.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/status:\s*'connected'/);
    expect(CONNECTORS.every((c) => !('status' in c))).toBe(true);
  });

  it('links a connector to a Settings page only when one is built, and only inside Settings', () => {
    const linked = CONNECTORS.filter((c) => c.page);
    expect(linked.map((c) => c.id)).toEqual(['unite-emr', 'whatsapp', 'meta-lead-ads', 'hosted-forms']);
    for (const c of linked) expect(c.page).toMatch(/^\/settings\/integrations\/[a-z-]+$/);
  });

  it('keeps secrets out: no key, token or secret field in the catalogue', () => {
    expect(JSON.stringify(CONNECTORS)).not.toMatch(/token|secret|password|api_key/i);
  });
});
