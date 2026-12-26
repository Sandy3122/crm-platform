output "vpc_id" {
  description = "The network."
  value       = aws_vpc.this.id
}

output "public_subnet_ids" {
  description = "For the load balancer only, in the order of availability_zones."
  value       = [for zone in var.availability_zones : aws_subnet.public[zone].id]
}

output "private_subnet_ids" {
  description = "For the containers."
  value       = [for zone in var.availability_zones : aws_subnet.private[zone].id]
}

output "database_subnet_ids" {
  description = "For RDS only: no way to the internet."
  value       = [for zone in var.availability_zones : aws_subnet.database[zone].id]
}

output "security_group_ids" {
  description = "One group per part of the system."
  value = {
    alb      = aws_security_group.this["alb"].id
    api      = aws_security_group.this["api"].id
    web      = aws_security_group.this["web"].id
    worker   = aws_security_group.this["worker"].id
    ops      = aws_security_group.this["ops"].id
    database = aws_security_group.this["database"].id
  }
}

output "nat_public_ips" {
  description = "The fixed addresses our outgoing calls come from."
  value       = [for address in aws_eip.nat : address.public_ip]
}
