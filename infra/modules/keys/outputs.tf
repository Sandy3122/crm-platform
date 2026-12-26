output "key_arns" {
  description = "The keys in the main region: database, secrets, files, logs, registry."
  value = {
    database = aws_kms_key.main["database"].arn
    secrets  = aws_kms_key.main["secrets"].arn
    files    = aws_kms_key.main["files"].arn
    logs     = aws_kms_key.main["logs"].arn
    registry = aws_kms_key.main["registry"].arn
  }
}

output "recovery_key_arns" {
  description = "The keys of the copies in the recovery region: database, secrets, registry."
  value = {
    database = aws_kms_key.recovery["database"].arn
    secrets  = aws_kms_key.recovery["secrets"].arn
    registry = aws_kms_key.recovery["registry"].arn
  }
}
