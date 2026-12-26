output "secret_arns" {
  description = "The entries by the name of the program's setting. CRM_DB_IDENTITY_REMOVER_PASSWORD goes to the operations task only."
  value       = { for name, entry in aws_secretsmanager_secret.entry : name => entry.arn }
}

output "secret_name_prefix" {
  description = "Start of the names of the secrets that the program makes itself (src/platform/secrets/aws.ts). They are not in Terraform."
  value       = "sec_"
}
