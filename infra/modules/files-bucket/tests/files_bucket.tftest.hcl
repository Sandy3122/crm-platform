mock_provider "aws" {}

variables {
  name_prefix = "crm-np"
  environment = "nonproduction"
  bucket_name = "crm-np-files-111111111111"
  kms_key_arn = "arn:aws:kms:ap-south-1:111111111111:key/files"
}

run "private_and_encrypted_with_our_key" {
  command = plan

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.files.block_public_acls, aws_s3_bucket_public_access_block.files.block_public_policy,
      aws_s3_bucket_public_access_block.files.ignore_public_acls, aws_s3_bucket_public_access_block.files.restrict_public_buckets,
    ])
    error_message = "The files bucket can be made public."
  }
  assert {
    condition     = one(one(aws_s3_bucket_server_side_encryption_configuration.files.rule).apply_server_side_encryption_by_default).kms_master_key_id == var.kms_key_arn
    error_message = "Files are not encrypted with our key."
  }
  assert {
    condition     = anytrue([for s in jsondecode(aws_s3_bucket_policy.files.policy).Statement : s.Effect == "Deny" && try(s.Condition.Bool["aws:SecureTransport"], "") == "false"])
    error_message = "The bucket answers without TLS."
  }
}

run "a_removed_file_is_gone_within_35_days" {
  command = plan

  assert {
    condition     = 30 + one([for r in aws_s3_bucket_lifecycle_configuration.files.rule : one(r.noncurrent_version_expiration).noncurrent_days if r.id == "old-versions"]) <= 35
    error_message = "A removed export stays longer than 35 days as an old version."
  }
  assert {
    condition     = alltrue([for r in aws_s3_bucket_lifecycle_configuration.files.rule : length(r.expiration) == 0 || try(one(r.expiration).expired_object_delete_marker, false)])
    error_message = "A rule ends present files: the export of a business being deleted would go too early."
  }
}

run "longer_is_refused" {
  command = plan
  variables {
    old_version_days = 6
  }
  expect_failures = [var.old_version_days]
}
