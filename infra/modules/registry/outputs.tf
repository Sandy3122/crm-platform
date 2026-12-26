output "repository_urls" {
  description = "The addresses by image: app, web, ops."
  value       = { for name, repository in aws_ecr_repository.main : name => repository.repository_url }
}

output "repository_arns" {
  description = "The repositories by image: app, web, ops."
  value       = { for name, repository in aws_ecr_repository.main : name => repository.arn }
}
