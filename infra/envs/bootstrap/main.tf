# First run in each of the four accounts: the bucket of the Terraform state, the budget and, where programs run, GitHub's roles.
# The first time the state lies on the operator's machine, because its bucket does not exist yet: README, "First run".

locals {
  # only the accounts where programs run are reached by GitHub
  environments = { crm-np = "nonproduction", crm-live = "production" }
  github       = { for prefix, environment in local.environments : prefix => environment if prefix == var.name_prefix }
  tags         = { project = "crm", part = "bootstrap", managed-by = "terraform" }
}

module "state" {
  source      = "../../modules/state"
  name_prefix = var.name_prefix
  account_id  = var.account_id
  tags        = local.tags
}

module "budget" {
  source            = "../../modules/budget"
  name_prefix       = var.name_prefix
  monthly_limit_usd = var.monthly_limit_usd
  alert_emails      = var.budget_alert_emails
  tags              = local.tags
}

module "github_roles" {
  source   = "../../modules/github-roles"
  for_each = local.github

  name_prefix           = each.key
  environment           = each.value
  account_id            = var.account_id
  github_subject_prefix = var.github_subject_prefix
  state_bucket_name     = module.state.bucket_name
  state_kms_key_arn     = module.state.kms_key_arn
  tags                  = local.tags
}
