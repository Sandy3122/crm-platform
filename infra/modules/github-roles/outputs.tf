output "role_arns" {
  description = "For the settings of the GitHub environment: push (images), deploy, plan (compares, changes nothing)."
  value       = { for name, role in aws_iam_role.github : name => role.arn }
}
