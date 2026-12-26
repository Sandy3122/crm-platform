output "vault_arns" {
  description = "source: the vault beside the database. backup_account: the locked vault. The other side's one is null."
  value = {
    source         = local.is_source ? aws_backup_vault.this.arn : null
    backup_account = local.is_source ? null : aws_backup_vault.this.arn
  }
}
