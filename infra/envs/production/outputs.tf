# These hold addresses and account numbers: never into a workflow log, an issue or a pull request.

output "dns_records" {
  description = "For whoever changes the DNS: the certificate, the mail domain, and the public name itself (a CNAME)."
  value = {
    certificate = module.edge.certificate_validation_records
    mail        = module.mail.dns_records
    public_name = { type = "CNAME", name = var.domain_name, value = module.edge.alb_dns_name }
  }
}

output "secret_names_to_fill" {
  description = "Entries that need a value before the programs start."
  value       = keys(module.secrets.secret_arns)
}

output "smtp" {
  description = "Where the operator puts the SMTP user and password, and the user whose key it is."
  value       = { secret_arn = module.mail.smtp_secret_arn, user = module.mail.smtp_user_name }
}

output "repository_urls" {
  description = "Where the images are pushed."
  value       = module.registry.repository_urls
}

output "run_task" {
  description = "For the one-off tasks: migrate (the deployment starts it), ops and bootstrap (a person starts them)."
  value = {
    cluster              = module.services.cluster_name
    migrate_task         = module.services.migrate_task_definition_arn
    ops_task             = module.services.ops_task_definition_arn
    bootstrap_task       = module.services.bootstrap_task_definition_arn
    subnets              = module.network.private_subnet_ids
    ops_security_group   = module.network.security_group_ids.ops
    database_instance_id = module.database.instance_id
  }
}

output "nat_public_ips" {
  description = "The addresses our outgoing calls come from; partners put them on their lists."
  value       = module.network.nat_public_ips
}

output "image_digests" {
  description = "The digests of the last apply. Before an apply by hand: take them from here (README, \"One owner of the running version\")."
  value       = var.image_digests
}
