output "bucket_name" {
  description = "For backend.hcl of every environment in this account."
  value       = aws_s3_bucket.state.bucket
}

output "kms_key_arn" {
  description = "The key of the state."
  value       = aws_kms_key.state.arn
}
