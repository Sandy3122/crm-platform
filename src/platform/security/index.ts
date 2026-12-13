// Security settings a tenant controls (PADR-017). First: the tenant-wide IP allow-list (M9-07).
export {
  addIpAllowlistEntry,
  canonicalCidr,
  type FieldError,
  type IpAllowlistEntry,
  type IpAllowlistRow,
  type IpAllowlistSettings,
  IpAllowlistValidationError,
  insertIpAllowlistEntry,
  ipAllowedBy,
  isInternalAddress,
  listIpAllowlist,
  listIpAllowlistRows,
  MAX_ENTRIES,
  removeIpAllowlistEntry,
  validateEntry,
  validateSettings,
} from './ip-allowlist.ts';
// The tenant's optional list of allowed operator access locations (M10-03): self-declared labels, not verified.
export {
  insertOperatorAccessLocation,
  isLocationLabel,
  listOperatorAccessLocationRows,
  listOperatorAccessLocations,
  locationAllowedBy,
  MAX_ENTRIES as MAX_OPERATOR_ACCESS_LOCATIONS,
  type OperatorAccessLocationEntry,
  type OperatorAccessLocationRow,
  type OperatorAccessLocationSettings,
  OperatorAccessLocationValidationError,
  removeOperatorAccessLocation,
  validateEntry as validateOperatorAccessLocation,
  validateSettings as validateOperatorAccessLocations,
} from './operator-access-location.ts';
export {
  type ClearIpAllowlistInput,
  ClearIpAllowlistInputError,
  type ClearIpAllowlistResult,
  clearIpAllowlistAsOperator,
} from './recovery.ts';
// The tenant's sign-in policy (M10-04b): which methods a tenant-admin identity must have verified on its session.
export {
  DEFAULT_REQUIRED_METHODS,
  policySatisfied,
  readRequiredMethods,
  SIGN_IN_METHODS,
  type SignInMethod,
  SignInPolicyValidationError,
  validateRequiredMethods,
  writeRequiredMethods,
} from './sign-in-policy.ts';
