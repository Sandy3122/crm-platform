output "name_servers" {
  description = "The four NS records to add for domain_name at the parent domain's DNS."
  value       = aws_route53_zone.this.name_servers
}

output "server_address" {
  description = "The fixed public address (DNS points here; the one outgoing address platforms may allow)."
  value       = aws_eip.server.public_ip
}

output "server_instance_id" {
  value = aws_instance.server.id
}

output "cluster" {
  value = aws_ecs_cluster.this.name
}

output "repository_urls" {
  value = { for name, repo in aws_ecr_repository.this : name => repo.repository_url }
}

output "image_digests" {
  description = "What runs now. Before an apply by hand: terraform output -json image_digests | jq '{image_digests: .}' > images.auto.tfvars.json"
  value       = var.image_digests
}

output "secret_names_to_fill" {
  description = "Empty entries the operator fills (infra/README.md, Secret values); <prefix>/smtp is JSON with username and password."
  value       = concat(sort([for s in aws_secretsmanager_secret.entry : s.name]), ["${local.name_prefix}/smtp"])
}

output "smtp_user_name" {
  value = module.mail.smtp_user_name
}

output "database_address" {
  value = module.database.address
}

output "run_task" {
  description = "A one-off task (bootstrap, migrate, ops). Add --overrides for an ops command; read its log in /crm-st/<log>."
  value       = "aws ecs run-task --cluster ${aws_ecs_cluster.this.name} --launch-type EC2 --task-definition ${local.name_prefix}-<bootstrap|migrate|ops>"
}

output "database_tunnel" {
  description = "From the operator's machine (Session Manager plugin installed): the database on localhost:15432, for DBeaver or psql."
  value       = "aws ssm start-session --region ${local.region} --target ${aws_instance.server.id} --document-name AWS-StartPortForwardingSessionToRemoteHost --parameters host=${module.database.address},portNumber=5432,localPortNumber=15432"
}
