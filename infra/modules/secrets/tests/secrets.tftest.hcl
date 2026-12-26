mock_provider "aws" {}

variables {
  name_prefix          = "crm-np"
  environment          = "nonproduction"
  kms_key_arn          = "arn:aws:kms:ap-south-1:111111111111:key/main"
  recovery_kms_key_arn = "arn:aws:kms:ap-south-2:111111111111:key/recovery"
}

run "entries_are_encrypted_copied_and_kept" {
  command = plan

  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.entry : s.kms_key_id == var.kms_key_arn && s.recovery_window_in_days == 30])
    error_message = "An entry is without our key or can be deleted at once."
  }
  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.entry : one(s.replica).region == "ap-south-2" && one(s.replica).kms_key_id == var.recovery_kms_key_arn])
    error_message = "An entry has no copy in Hyderabad with our key there."
  }
}

run "what_the_program_needs_to_start_is_there" {
  command = plan

  assert {
    condition = length(setsubtract([
      "CRM_DB_PASSWORD", "CRM_DB_OWNER_PASSWORD", "CRM_DB_IDENTITY_REMOVER_PASSWORD", "CRM_IDENTITY_HMAC_KEY", "CRM_IDENTITY_ENCRYPTION_KEY",
      "CRM_SECOND_FACTOR_ENCRYPTION_KEY", "CRM_SERVICE_TOKEN_SIGNING_KEY", "CRM_ERASURE_FINGERPRINT_KEY", "FILES_ENCRYPTION_KEY",
    ], keys(aws_secretsmanager_secret.entry))) == 0
    error_message = "A setting without which the program does not start has no entry."
  }
  # an empty entry that a container reads stops the container
  assert {
    condition     = !contains(keys(aws_secretsmanager_secret.entry), "CRM_META_APP_SECRET")
    error_message = "An entry for a feature that is switched off was made."
  }
  # the program names its own secrets sec_...; ours must never look like one, or the program's rights would cover them
  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.entry : !startswith(s.name, output.secret_name_prefix)])
    error_message = "An entry looks like a secret the program made."
  }
}

run "unknown_name_is_refused" {
  command = plan
  variables {
    optional_names = ["SOMETHING_ELSE"]
  }
  expect_failures = [var.optional_names]
}
