output "bucket_name" {
  description = "CRM_FILES_S3_BUCKET."
  value       = aws_s3_bucket.files.bucket
}

output "bucket_arn" {
  description = "For the rights of the task roles, always with the deployment's prefix: <bucket_arn>/<CRM_DEPLOYMENT_ID>/*."
  value       = "arn:aws:s3:::${aws_s3_bucket.files.bucket}"
}
