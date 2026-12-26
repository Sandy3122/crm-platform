// The business page's action panels (M17-08 to M17-10): Plan and limits for every role (read; the owner changes it), and
// for the owner State, Restore or move, and Close account. A closed business keeps only its Close account record.

import type { BusinessFacts } from '@ops/api/businesses';
import { ClosePanel } from '@ops/components/close-panel';
import { MovePanel } from '@ops/components/move-panel';
import { PlanPanel } from '@ops/components/plan-panel';
import { StatePanel } from '@ops/components/state-panel';
import { ownerActionsFor } from '@ops/lib/business-actions';
import type { OpsRole } from '@ops/nav/menu';

export function BusinessActionPanels({
  business,
  role,
  onChanged,
}: {
  business: BusinessFacts;
  role: OpsRole | undefined;
  onChanged: () => void;
}) {
  const can = ownerActionsFor(role);
  const open = business.state !== 'deleted';
  return (
    <>
      {open ? (
        <PlanPanel
          businessId={business.id}
          canChange={can.plan}
          canEditPlans={can.editPlans}
          onChanged={onChanged}
        />
      ) : null}
      {can.state && open ? <StatePanel business={business} onChanged={onChanged} /> : null}
      {can.move && open ? <MovePanel businessId={business.id} onChanged={onChanged} /> : null}
      {can.close ? (
        <ClosePanel businessId={business.id} businessName={business.name} onChanged={onChanged} />
      ) : null}
    </>
  );
}
