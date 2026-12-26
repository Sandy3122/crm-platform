output "address" {
  description = "CRM_DB_HOST. The certificate is checked against this name: use no other."
  value       = aws_db_instance.this.address
}

output "port" {
  description = "CRM_DB_PORT."
  value       = aws_db_instance.this.port
}

output "instance_id" {
  description = "Name of the instance, for alarms (DBInstanceIdentifier)."
  value       = aws_db_instance.this.identifier
}

output "instance_arn" {
  description = "For modules/backup."
  value       = aws_db_instance.this.arn
}

output "master_secret_arn" {
  description = "Where RDS keeps the master password. Only the ops task may read it."
  value       = one(aws_db_instance.this.master_user_secret[*].secret_arn)
}

output "parameter_group_name" {
  description = "Give a restored copy this group too, or its log settings are the default ones."
  value       = aws_db_parameter_group.this.name
}

output "log_group_name" {
  description = "The server log in CloudWatch, for the alarm on a login of the master user (observability: database_log_group_name)."
  value       = aws_cloudwatch_log_group.postgresql.name
}

output "master_username" {
  description = "observability: database_master_username."
  value       = local.master_username
}
