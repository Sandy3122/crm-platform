output "state_bucket_name" {
  description = "bucket in backend.hcl."
  value       = module.state.bucket_name
}

output "state_kms_key_arn" {
  description = "kms_key_id in backend.hcl."
  value       = module.state.kms_key_arn
}

output "github_role_arns" {
  description = "For the secrets of the protected GitHub environment (they hold the account number)."
  value       = one([for r in module.github_roles : r.role_arns])
}
