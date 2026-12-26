# Plan only, with a made-up provider: no account, no credentials, no call to AWS.
mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }

  # Known names, so that a plan can show which group and which table a rule belongs to.
  override_resource {
    target          = aws_security_group.this["alb"]
    override_during = plan
    values          = { id = "sg-alb" }
  }

  override_resource {
    target          = aws_security_group.this["api"]
    override_during = plan
    values          = { id = "sg-api" }
  }

  override_resource {
    target          = aws_security_group.this["web"]
    override_during = plan
    values          = { id = "sg-web" }
  }

  override_resource {
    target          = aws_security_group.this["worker"]
    override_during = plan
    values          = { id = "sg-worker" }
  }

  override_resource {
    target          = aws_security_group.this["ops"]
    override_during = plan
    values          = { id = "sg-ops" }
  }

  override_resource {
    target          = aws_security_group.this["database"]
    override_during = plan
    values          = { id = "sg-database" }
  }

  override_resource {
    target          = aws_route_table.database
    override_during = plan
    values          = { id = "rtb-database" }
  }

  override_resource {
    target          = aws_route_table.private
    override_during = plan
    values          = { id = "rtb-private" }
  }

  override_resource {
    target          = aws_subnet.database["ap-south-1a"]
    override_during = plan
    values          = { id = "subnet-database-a" }
  }

  override_resource {
    target          = aws_subnet.database["ap-south-1b"]
    override_during = plan
    values          = { id = "subnet-database-b" }
  }

  override_resource {
    target          = aws_subnet.database["ap-south-1c"]
    override_during = plan
    values          = { id = "subnet-database-c" }
  }
}

variables {
  name_prefix = "crm-np"
  environment = "nonproduction"
}

run "database_is_closed" {
  command = plan

  assert {
    condition     = toset(keys(aws_vpc_security_group_ingress_rule.database_from_client)) == toset(["api", "worker", "ops"])
    error_message = "The database may be reached by API, worker and ops only."
  }

  assert {
    condition = alltrue([
      for name, rule in aws_vpc_security_group_ingress_rule.database_from_client :
      rule.security_group_id == aws_security_group.this["database"].id &&
      rule.referenced_security_group_id == aws_security_group.this[name].id &&
      rule.from_port == 5432 && rule.to_port == 5432 && rule.cidr_ipv4 == null && rule.cidr_ipv6 == null
    ])
    error_message = "The database port is opened to groups, never to addresses."
  }

  # No other rule of this module may open something on the database group.
  assert {
    condition = alltrue([
      for rule in concat([aws_vpc_security_group_ingress_rule.alb_from_internet], values(aws_vpc_security_group_ingress_rule.service_from_alb)) :
      rule.security_group_id != aws_security_group.this["database"].id
    ])
    error_message = "Another rule opens the database group."
  }

  assert {
    condition = length(aws_route_table.database.route) == 0 && alltrue([
      for zone, link in aws_route_table_association.database :
      link.route_table_id == aws_route_table.database.id && link.subnet_id == aws_subnet.database[zone].id
    ])
    error_message = "All database subnets use the table without a route out."
  }

  assert {
    condition     = !contains(aws_vpc_endpoint.s3.route_table_ids, aws_route_table.database.id)
    error_message = "The database subnets have no way to S3."
  }

  assert {
    condition     = alltrue([for subnet in concat(values(aws_subnet.public), values(aws_subnet.private), values(aws_subnet.database)) : !subnet.map_public_ip_on_launch])
    error_message = "No subnet may hand out public addresses."
  }
}

run "internet_reaches_only_the_load_balancer" {
  command = plan

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.alb_from_internet.security_group_id == aws_security_group.this["alb"].id &&
      aws_vpc_security_group_ingress_rule.alb_from_internet.from_port == 443 &&
      aws_vpc_security_group_ingress_rule.alb_from_internet.to_port == 443
    )
    error_message = "Only the load balancer is open to the internet, and only on 443."
  }

  assert {
    condition = toset(keys(aws_vpc_security_group_ingress_rule.service_from_alb)) == toset(["api", "web"]) && alltrue([
      for rule in aws_vpc_security_group_ingress_rule.service_from_alb :
      rule.referenced_security_group_id == aws_security_group.this["alb"].id && rule.cidr_ipv4 == null && rule.cidr_ipv6 == null
    ])
    error_message = "API and web answer the load balancer only; worker and ops accept no call."
  }

  assert {
    condition     = length(aws_default_security_group.closed.ingress) == 0 && length(aws_default_security_group.closed.egress) == 0
    error_message = "The default group must have no rule."
  }
}

run "ways_out" {
  command = plan

  assert {
    condition = toset([
      for rule in aws_vpc_security_group_egress_rule.service_to_internet : rule.security_group_id if rule.from_port == 587 && rule.to_port == 587
    ]) == toset(["sg-api", "sg-worker", "sg-ops"])
    error_message = "API, worker and ops send mail; the web app does not."
  }

  assert {
    condition = alltrue([
      for rule in aws_vpc_security_group_egress_rule.service_to_internet : contains([443, 587], rule.from_port) && rule.from_port == rule.to_port
    ])
    error_message = "Only HTTPS and the mail port lead out."
  }
}

run "three_zones_one_fixed_address" {
  command = plan

  assert {
    condition = alltrue([
      for group in [aws_subnet.public, aws_subnet.private, aws_subnet.database] :
      length(distinct([for subnet in group : subnet.availability_zone])) == 3
    ])
    error_message = "Each kind of subnet needs three zones."
  }

  assert {
    condition     = length(aws_nat_gateway.this) == 1 && length(aws_eip.nat) == 1 && length(aws_route.private_out) == 3
    error_message = "One NAT gateway with one address serves all three zones."
  }

  assert {
    condition     = aws_vpc_endpoint.s3.vpc_endpoint_type == "Gateway" && aws_vpc_endpoint.s3.service_name == "com.amazonaws.ap-south-1.s3"
    error_message = "S3 goes through its own endpoint."
  }
}

run "nat_per_zone" {
  command = plan

  variables {
    nat_per_zone = true
  }

  assert {
    condition     = length(aws_nat_gateway.this) == 3 && length(aws_eip.nat) == 3
    error_message = "One NAT gateway per zone."
  }
}

run "two_zones_are_refused" {
  command = plan

  variables {
    availability_zones = ["ap-south-1a", "ap-south-1b"]
  }

  expect_failures = [var.availability_zones]
}
