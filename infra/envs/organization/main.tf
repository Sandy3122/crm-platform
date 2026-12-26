# The main account: rules for all accounts and the audit trail. No program runs here.

module "organization" {
  source                = "../../modules/organization"
  name_prefix           = "crm-org"
  management_account_id = var.management_account_id
  account_ids           = var.account_ids
  region_rule_on        = var.region_rule_on
  smtp_user_names       = { nonproduction = "crm-np-smtp", production = "crm-live-smtp" } # modules/mail: <prefix>-smtp
  break_glass_role_arn  = var.break_glass_role_arn
  tags                  = { project = "crm", part = "organization", managed-by = "terraform" }
}
