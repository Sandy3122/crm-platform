output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "cluster_arn" {
  value = aws_ecs_cluster.this.arn
}

output "service_names" {
  value = { for s in ["api", "web", "worker"] : s => "${var.name_prefix}-${s}" }
}

output "ops_task_definition_arn" {
  value = aws_ecs_task_definition.this["ops"].arn
}

output "migrate_task_definition_arn" {
  description = "The migration of a release. Started by a person, as ops and bootstrap; GitHub has no right to it."
  value       = aws_ecs_task_definition.this["migrate"].arn
}

output "bootstrap_task_definition_arn" {
  description = "The only task that gets the master user of the database. After each use its password is rotated (runbook A2)."
  value       = aws_ecs_task_definition.this["bootstrap"].arn
}

output "task_role_arns" {
  value = { for name, r in aws_iam_role.task : name => r.arn }
}

output "execution_role_arns" {
  description = "The deploy role may pass these and task_role_arns of api, web and worker only, never of migrate, ops or bootstrap."
  value       = { for name, r in aws_iam_role.execution : name => r.arn }
}
