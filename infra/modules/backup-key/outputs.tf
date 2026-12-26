output "key_arn" {
  description = "vault_kms_key_arn of modules/backup, side = vault."
  value       = aws_kms_key.vault.arn
}
