// The operator console's platform side (M17, PADR-102). M17-02: operator accounts and the activity log; the policy, the
// sessions and the routes come with M17-03 and M17-04.
export {
  createFirstOwner,
  FirstOwnerRefused,
  type FirstOwnerState,
  firstOwnerState,
  OPERATOR_ACTION_RESULTS,
  OPERATOR_ISSUER,
  OPERATOR_ROLES,
  type Operator,
  type OperatorActionEntry,
  OperatorActionInputError,
  type OperatorActionResult,
  type OperatorRole,
  openOperatorEmail,
  operatorByEmail,
  operatorEmailHash,
  recordOperatorAction,
  sealOperatorEmail,
} from './operators.ts';
