# Where the data lives: the database, files, images, secret entries, the mail sender and the DNS zone.

module "database" {
  source = "../../modules/database"

  name_prefix                = local.name_prefix
  environment                = local.environment
  tags                       = local.tags
  database_subnet_ids        = aws_subnet.database[*].id
  security_group_ids         = { database = aws_security_group.database.id }
  kms_key_arn                = aws_kms_key.main.arn
  master_secret_kms_key_arn  = aws_kms_key.main.arn
  logs_kms_key_arn           = aws_kms_key.main.arn
  multi_az                   = false
  single_zone_accepted       = true # PADR-104: one zone for the starter; the second zone is one value (multi_az) later
  auto_minor_version_upgrade = true
  instance_class             = var.database_instance_class
  allocated_storage_gib      = var.database_storage_gib
  max_allocated_storage_gib  = var.database_storage_gib * 5
}

module "files" {
  source = "../../modules/files-bucket"

  name_prefix      = local.name_prefix
  environment      = local.environment
  tags             = local.tags
  bucket_name      = "${local.name_prefix}-files-${local.account}"
  kms_key_arn      = aws_kms_key.main.arn
  old_version_days = 5 # an export lives 30 days and its old version 5 more: 35 in all (PADR-058 C)
}

# --- image registry: one repository per image, digests only, never a moved tag ----------------------------------------------
locals {
  repositories = toset(["app", "web", "ops", "edge"])
}

resource "aws_ecr_repository" "this" {
  for_each = local.repositories

  name                 = "${local.name_prefix}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.main.arn
  }
  tags = local.tags
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each   = local.repositories
  repository = aws_ecr_repository.this[each.key].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep the 20 newest images; a rollback needs the older ones"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 20 }
      action       = { type = "expire" }
    }]
  })
}

# --- secret entries: Terraform makes the entry, the operator puts the value in (infra/README.md, "Secret values") ------------
# No aws_secretsmanager_secret_version here, and there must never be one: its value would stand in the state.
locals {
  secret_names = {
    CRM_DB_PASSWORD                  = "password of the database roles of the program"
    CRM_DB_OWNER_PASSWORD            = "password of crm_owner, the owner of the tables, who can switch off row security; for the migrate and bootstrap tasks only"
    CRM_DB_IDENTITY_REMOVER_PASSWORD = "password of crm_identity_remover; for the operations task only, never the API or the worker"
    CRM_IDENTITY_HMAC_KEY            = "keyed hash of sign-in addresses, 32 bytes or more, base64"
    CRM_IDENTITY_ENCRYPTION_KEY      = "encryption of sign-in addresses, 32 bytes, base64"
    CRM_SECOND_FACTOR_ENCRYPTION_KEY = "encryption of the second factor, 32 bytes, base64, another one than the address key"
    CRM_SERVICE_TOKEN_SIGNING_KEY    = "private JSON Web Key that signs the tokens of service clients"
    CRM_ERASURE_FINGERPRINT_KEY      = "NEVER CHANGE IT: erased people are recognised with it, 32 bytes or more, base64"
    CRM_WEBHOOK_PARK_KEY             = "keyed hash of parked webhook events, 32 characters or more"
    FILES_ENCRYPTION_KEY             = "encryption of stored files, 32 bytes, base64; a lost key means lost files"
    CRM_FIRST_OWNER_EMAIL            = "sign-in address of the first owner of the operator console; read once by tools/ops/create-first-owner.ts (its automation mode), so the address stays out of logs and task overrides"
  }
}

resource "aws_secretsmanager_secret" "entry" {
  for_each = local.secret_names

  name                    = "${local.name_prefix}/${each.key}"
  description             = each.value
  kms_key_id              = aws_kms_key.main.arn
  recovery_window_in_days = 30
  tags                    = local.tags

  # several of these cannot be made again: erasures, files and second factors are lost with them
  lifecycle {
    prevent_destroy = true
  }
}

# --- mail: the domain in SES and a send-only SMTP user (its key is made by the operator, never by Terraform) -----------------
module "mail" {
  source = "../../modules/mail"

  name_prefix    = local.name_prefix
  environment    = local.environment
  tags           = local.tags
  mail_domain    = var.domain_name
  sender_address = local.sender_address
  dmarc_policy   = "quarantine"
  key_arns       = { secrets = aws_kms_key.main.arn }
}

# --- DNS: the zone of domain_name (delegated by four NS records at the parent domain) ----------------------------------------
# Made by hand on 2026-12-30 so the delegation could start early, then taken over: terraform import aws_route53_zone.this <zone id>
resource "aws_route53_zone" "this" {
  name    = var.domain_name
  comment = "CRM starter (Terraform-managed after import)"
  tags    = local.tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_route53_record" "server" {
  for_each = toset([var.domain_name, local.ops_host])

  zone_id = aws_route53_zone.this.zone_id
  name    = each.value
  type    = "A"
  ttl     = 300
  records = [aws_eip.server.public_ip]
}

# only Let's Encrypt may issue certificates for these names
resource "aws_route53_record" "caa" {
  zone_id = aws_route53_zone.this.zone_id
  name    = var.domain_name
  type    = "CAA"
  ttl     = 3600
  records = ["0 issue \"letsencrypt.org\"", "0 issuewild \";\""]
}

# DKIM names are known only after SES made them, so the records are counted, not keyed by name (the list has a fixed length)
resource "aws_route53_record" "mail" {
  count = length(module.mail.dns_records)

  zone_id = aws_route53_zone.this.zone_id
  name    = module.mail.dns_records[count.index].name
  type    = module.mail.dns_records[count.index].type
  ttl     = 3600
  records = [module.mail.dns_records[count.index].value]
}
