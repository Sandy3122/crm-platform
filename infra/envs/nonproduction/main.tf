# One environment. This file, variables.tf and outputs.tf are the same in envs/nonproduction and envs/production; what differs
# stands in settings.tf.

locals {
  tags = { project = "crm", environment = local.environment, managed-by = "terraform" }
}

module "keys" {
  source            = "../../modules/keys"
  name_prefix       = local.name_prefix
  environment       = local.environment
  account_id        = var.account_id
  backup_account_id = local.database_copies ? var.backup_account_id : ""
  tags              = local.tags
}

module "secrets" {
  source               = "../../modules/secrets"
  name_prefix          = local.name_prefix
  environment          = local.environment
  kms_key_arn          = module.keys.key_arns.secrets
  recovery_kms_key_arn = module.keys.recovery_key_arns.secrets
  optional_names       = var.optional_secret_entries
  tags                 = local.tags
}

module "registry" {
  source               = "../../modules/registry"
  name_prefix          = local.name_prefix
  environment          = local.environment
  account_id           = var.account_id
  kms_key_arn          = module.keys.key_arns.registry
  recovery_kms_key_arn = module.keys.recovery_key_arns.registry
  tags                 = local.tags
}

module "files_bucket" {
  source      = "../../modules/files-bucket"
  name_prefix = local.name_prefix
  environment = local.environment
  bucket_name = "${local.name_prefix}-files-${var.account_id}"
  kms_key_arn = module.keys.key_arns.files
  tags        = local.tags
}

module "network" {
  source       = "../../modules/network"
  name_prefix  = local.name_prefix
  environment  = local.environment
  vpc_cidr     = local.vpc_cidr
  nat_per_zone = local.nat_per_zone
  tags         = local.tags
}

module "database" {
  source                     = "../../modules/database"
  name_prefix                = local.name_prefix
  environment                = local.environment
  database_subnet_ids        = module.network.database_subnet_ids
  security_group_ids         = module.network.security_group_ids
  kms_key_arn                = module.keys.key_arns.database
  master_secret_kms_key_arn  = module.keys.key_arns.secrets
  logs_kms_key_arn           = module.keys.key_arns.logs
  instance_class             = var.database_instance_class
  multi_az                   = local.database_multi_az
  auto_minor_version_upgrade = local.database_auto_minor_upgrade
  tags                       = local.tags
}

module "backup" {
  source                = "../../modules/backup"
  side                  = "source"
  name_prefix           = local.name_prefix
  environment           = local.environment
  vault_kms_key_arn     = module.keys.key_arns.database
  database_instance_arn = module.database.instance_arn
  database_kms_key_arn  = module.keys.key_arns.database
  destination_vault_arn = local.database_copies ? var.backup_vault_arn : null
  tags                  = local.tags

  # format() tells Terraform that the value is not null, though the key does not exist yet on the first apply; the module counts on it
  replica_kms_key_arn = local.database_copies ? format("%s", module.keys.recovery_key_arns.database) : null
}

module "edge" {
  source                = "../../modules/edge"
  name_prefix           = local.name_prefix
  environment           = local.environment
  domain_name           = var.domain_name
  certificate_validated = var.certificate_validated
  vpc_id                = module.network.vpc_id
  public_subnet_ids     = module.network.public_subnet_ids
  security_group_ids    = module.network.security_group_ids
  tags                  = local.tags
}

module "mail" {
  source         = "../../modules/mail"
  name_prefix    = local.name_prefix
  environment    = local.environment
  mail_domain    = var.mail_domain
  sender_address = var.sender_address
  key_arns       = module.keys.key_arns
  tags           = local.tags
}

module "observability" {
  source                    = "../../modules/observability"
  name_prefix               = local.name_prefix
  environment               = local.environment
  key_arns                  = module.keys.key_arns
  alarm_email_addresses     = var.alarm_email_addresses
  services_enabled          = var.services_enabled
  cluster_name              = module.services.cluster_name
  service_names             = module.services.service_names
  alb_arn_suffix            = module.edge.alb_arn_suffix
  target_group_arn_suffixes = module.edge.target_group_arn_suffixes
  database_instance_id      = module.database.instance_id
  database_log_group_name   = module.database.log_group_name
  database_master_username  = module.database.master_username
  tags                      = local.tags
}

module "services" {
  source      = "../../modules/services"
  name_prefix = local.name_prefix
  environment = local.environment
  tags        = local.tags

  services_enabled       = var.services_enabled
  image_digests          = var.image_digests
  bootstrap_image_digest = var.bootstrap_image_digest
  repository_urls        = module.registry.repository_urls
  repository_arns        = module.registry.repository_arns
  api_count              = local.api_count
  web_count              = local.web_count
  secrets_revision       = var.secrets_revision

  private_subnet_ids = module.network.private_subnet_ids
  security_group_ids = module.network.security_group_ids
  target_group_arns  = module.edge.target_group_arns
  log_group_names    = module.observability.log_group_names

  domain_name          = var.domain_name
  deployment_id        = local.deployment_id
  operator_issuers     = var.operator_issuers
  service_token_key_id = var.service_token_key_id
  extra_environment    = var.extra_environment

  database_address  = module.database.address
  database_port     = module.database.port
  database_name     = local.database_name
  master_secret_arn = module.database.master_secret_arn

  secret_arns           = module.secrets.secret_arns
  optional_secret_names = var.optional_secret_names
  key_arns              = module.keys.key_arns
  bucket_name           = module.files_bucket.bucket_name
  bucket_arn            = module.files_bucket.bucket_arn

  smtp_secret_arn = module.mail.smtp_secret_arn
  smtp_host       = module.mail.smtp_host
  sender_address  = var.sender_address
}
