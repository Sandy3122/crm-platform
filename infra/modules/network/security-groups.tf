# Who may talk to whom. Every open port of the environment is in this file and nowhere else.

locals {
  groups = {
    alb      = "Load balancer: HTTPS from the internet, to the API and the web app"
    api      = "API: from the load balancer only"
    web      = "Web app files: from the load balancer only"
    worker   = "Worker: nobody calls it"
    ops      = "Operator task: nobody calls it"
    database = "Database: from API, worker and operator task only"
  }

  # The load balancer reaches exactly these.
  behind_alb = { api = var.app_port, web = var.web_port }

  database_clients = toset(["api", "worker", "ops"])

  # Everything that runs in a container fetches its image, secrets and keys over 443.
  internet_clients = {
    api_https    = { group = "api", port = 443 }
    web_https    = { group = "web", port = 443 }
    worker_https = { group = "worker", port = 443 }
    ops_https    = { group = "ops", port = 443 }
    api_mail     = { group = "api", port = var.smtp_port }
    worker_mail  = { group = "worker", port = var.smtp_port }
    ops_mail     = { group = "ops", port = var.smtp_port } # tools/ops/reset-second-factor.ts tells the person by e-mail
  }
}

resource "aws_security_group" "this" {
  for_each = local.groups

  name        = "${var.name_prefix}-${each.key}"
  description = each.value
  vpc_id      = aws_vpc.this.id
  tags        = merge(var.tags, { Name = "${var.name_prefix}-${each.key}" })
}

# Port 80 stays closed: the load balancer does not listen there, not even to redirect (modules/edge).
resource "aws_vpc_security_group_ingress_rule" "alb_from_internet" {
  security_group_id = aws_security_group.this["alb"].id
  description       = "Internet to the load balancer, HTTPS"
  cidr_ipv4         = local.anywhere
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "alb_to_service" {
  for_each = local.behind_alb

  security_group_id            = aws_security_group.this["alb"].id
  description                  = "Load balancer to ${each.key}"
  referenced_security_group_id = aws_security_group.this[each.key].id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
  tags                         = var.tags
}

resource "aws_vpc_security_group_ingress_rule" "service_from_alb" {
  for_each = local.behind_alb

  security_group_id            = aws_security_group.this[each.key].id
  description                  = "Load balancer to ${each.key}"
  referenced_security_group_id = aws_security_group.this["alb"].id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
  tags                         = var.tags
}

# Open to every address on purpose: platforms, mail and the webhook addresses of customers have no fixed ranges. Only these ports.
# A security group cannot say "not into our own network"; every group above refuses such a call at its own door.
#trivy:ignore:AWS-0104
resource "aws_vpc_security_group_egress_rule" "service_to_internet" {
  for_each = local.internet_clients

  security_group_id = aws_security_group.this[each.value.group].id
  description       = "Out to the internet, ${each.key}"
  cidr_ipv4         = local.anywhere
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "client_to_database" {
  for_each = local.database_clients

  security_group_id            = aws_security_group.this[each.key].id
  description                  = "${each.key} to the database"
  referenced_security_group_id = aws_security_group.this["database"].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  tags                         = var.tags
}

# The database group has no outgoing rule.
resource "aws_vpc_security_group_ingress_rule" "database_from_client" {
  for_each = local.database_clients

  security_group_id            = aws_security_group.this["database"].id
  description                  = "${each.key} to the database"
  referenced_security_group_id = aws_security_group.this[each.key].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  tags                         = var.tags
}
