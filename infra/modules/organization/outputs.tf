output "organization_id" {
  description = "The organization."
  value       = aws_organizations_organization.this.id
}

output "region_rule_on" {
  description = "The accounts where the region rule holds."
  value       = var.region_rule_on
}
