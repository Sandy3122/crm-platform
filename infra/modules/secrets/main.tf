# Empty entries in Secrets Manager (M15-D4). Terraform makes the entry; a person puts the value in (README, "Secret values").
# There is no aws_secretsmanager_secret_version here, and there must never be one: its value would stand in the state.
# The names are the settings of src/platform/config/index.ts.

locals {
  names = {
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
  }
  optional = {
    CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS = "the signing key before the present one, while tokens it signed are still in use"
    CRM_META_APP_SECRET                    = "secret of the platform's Meta app"
    CRM_META_VERIFY_TOKEN                  = "answer to Meta's webhook subscription"
    CRM_GOOGLE_OAUTH_CLIENT_SECRET         = "secret of the platform's Google sign-in client"
  }
  entries = merge(local.names, { for name, text in local.optional : name => text if contains(var.optional_names, name) })
}

resource "aws_secretsmanager_secret" "entry" {
  for_each = local.entries

  name                    = "${var.name_prefix}/${each.key}"
  description             = each.value
  kms_key_id              = var.kms_key_arn
  recovery_window_in_days = 30
  tags                    = var.tags

  replica {
    region     = var.recovery_region
    kms_key_id = var.recovery_kms_key_arn
  }

  # several of these cannot be made again: erasures, files and second factors are lost with them
  lifecycle {
    prevent_destroy = true
  }
}
