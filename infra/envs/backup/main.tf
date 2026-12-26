# The backup account, Hyderabad: the locked vault for the daily copy of production's database, with a key production cannot use.

locals {
  name_prefix = "crm-live"
  tags        = { project = "crm", environment = "production", part = "backup", managed-by = "terraform" }
}

module "key" {
  source      = "../../modules/backup-key"
  name_prefix = local.name_prefix
  account_id  = var.account_id
  tags        = local.tags

  break_glass_role_arn = var.break_glass_role_arn
}

module "vault" {
  source             = "../../modules/backup"
  side               = "vault"
  name_prefix        = local.name_prefix
  environment        = "production"
  vault_kms_key_arn  = module.key.key_arn
  source_account_ids = [var.production_account_id]
  tags               = local.tags

  break_glass_role_arn = var.break_glass_role_arn
  alarm_emails         = var.alarm_emails
}
