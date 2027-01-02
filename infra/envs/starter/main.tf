# The starter (PADR-104, an amendment of PADR-055 D for one business's first real use).
# One account, one region, one server running ECS on EC2 (the same containers as the Fargate design, no load balancer, no NAT),
# RDS for PostgreSQL 18 in one zone, private and encrypted with our own key. HTTPS ends on the server (Caddy, Let's Encrypt).
# Growing: a bigger instance_type or database_instance_class is one value; the step to the full design (PADR-055 D) moves the
# same task definitions to Fargate behind a load balancer, and the database stays where it is.

locals {
  name_prefix = "crm-st"
  # the label of the data, not of the size: Magnum's real business data lives here, so it is production (AGENTS.md)
  environment = "production"

  # CRM_DEPLOYMENT_ID: the tag on every secret and the first part of every file name. NEVER CHANGE IT (runbook deploy-release).
  deployment_id = "crm-st-mumbai"
  database_name = "crm"

  region = "ap-south-1"
  # RDS wants a subnet in two zones even when it runs in one; the server goes in var.server_zone
  zones    = ["ap-south-1a", "ap-south-1b", "ap-south-1c"]
  vpc_cidr = "10.30.0.0/16"

  ops_host       = "ops.${var.domain_name}"
  origin         = "https://${var.domain_name}"
  sender_address = "${var.sender_local_part}@${var.domain_name}"

  partition = data.aws_partition.current.partition
  account   = data.aws_caller_identity.current.account_id
  anywhere  = "0.0.0.0/0"

  tags = { environment = local.environment }
}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

# --- one key of our own: database, its snapshots, secrets, files, images, logs, the alarm topic ---------------------------------
# One key instead of five (modules/keys): the starter has one environment and one business; the full design splits them.
# Nobody uses it directly: only through the AWS service that holds the data (kms:ViaService), where an IAM policy allows it too.
resource "aws_kms_key" "main" {
  description             = "${local.name_prefix}: database, secrets, files, images, logs"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountManagesTheKey"
        Effect    = "Allow"
        Principal = { AWS = "arn:${local.partition}:iam::${local.account}:root" }
        Action = [
          "kms:CancelKeyDeletion", "kms:CreateAlias", "kms:DeleteAlias", "kms:DescribeKey", "kms:DisableKey", "kms:EnableKey",
          "kms:EnableKeyRotation", "kms:GetKeyPolicy", "kms:GetKeyRotationStatus", "kms:ListAliases", "kms:ListGrants",
          "kms:ListKeyPolicies", "kms:ListKeyRotations", "kms:ListResourceTags", "kms:PutKeyPolicy", "kms:RetireGrant",
          "kms:RevokeGrant", "kms:RotateKeyOnDemand", "kms:ScheduleKeyDeletion", "kms:TagResource", "kms:UntagResource",
          "kms:UpdateAlias", "kms:UpdateKeyDescription",
        ]
        Resource = "*"
      },
      {
        Sid       = "UseThroughTheServiceOnly"
        Effect    = "Allow"
        Principal = { AWS = "arn:${local.partition}:iam::${local.account}:root" }
        Action    = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*", "kms:DescribeKey"]
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = [for s in ["rds", "secretsmanager", "s3", "ecr", "sns"] : "${s}.${local.region}.amazonaws.com"] } }
      },
      {
        Sid       = "GrantsForTheServiceOnly"
        Effect    = "Allow"
        Principal = { AWS = "arn:${local.partition}:iam::${local.account}:root" }
        Action    = ["kms:CreateGrant"]
        Resource  = "*"
        Condition = {
          StringEquals = { "kms:ViaService" = [for s in ["rds", "secretsmanager", "ecr"] : "${s}.${local.region}.amazonaws.com"] }
          Bool         = { "kms:GrantIsForAWSResource" = "true" }
        }
      },
      {
        Sid       = "CloudWatchLogsOfThisAccount"
        Effect    = "Allow"
        Principal = { Service = "logs.${local.region}.amazonaws.com" }
        Action    = ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]
        Resource  = "*"
        Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:${local.partition}:logs:${local.region}:${local.account}:log-group:*" } }
      },
      {
        Sid       = "AlarmsOfThisAccount"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey*"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
      },
    ]
  })
  tags = local.tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "main" {
  name          = "alias/${local.name_prefix}-main"
  target_key_id = aws_kms_key.main.key_id
}

# --- network: a public part for the one server, a closed part for the database. No NAT gateway: nothing private calls out. ----
resource "aws_vpc" "this" {
  cidr_block           = local.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.tags, { Name = local.name_prefix })
}

# the default group of the network allows nothing
resource "aws_default_security_group" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${local.name_prefix}-default-unused" })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = local.name_prefix })
}

resource "aws_subnet" "public" {
  count             = length(local.zones)
  vpc_id            = aws_vpc.this.id
  availability_zone = local.zones[count.index]
  cidr_block        = cidrsubnet(local.vpc_cidr, 8, count.index)
  # the server gets its fixed address from the Elastic IP below, never one at launch
  map_public_ip_on_launch = false
  tags                    = merge(local.tags, { Name = "${local.name_prefix}-public-${local.zones[count.index]}" })
}

resource "aws_subnet" "database" {
  count             = length(local.zones)
  vpc_id            = aws_vpc.this.id
  availability_zone = local.zones[count.index]
  cidr_block        = cidrsubnet(local.vpc_cidr, 8, 10 + count.index)
  tags              = merge(local.tags, { Name = "${local.name_prefix}-database-${local.zones[count.index]}" })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${local.name_prefix}-public" })
}

resource "aws_route" "public_out" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = local.anywhere
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  count          = length(local.zones)
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# no route out at all: the database cannot reach the internet, and the internet cannot reach it
resource "aws_route_table" "database" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${local.name_prefix}-database" })
}

resource "aws_route_table_association" "database" {
  count          = length(local.zones)
  subnet_id      = aws_subnet.database[count.index].id
  route_table_id = aws_route_table.database.id
}

# --- who may talk to whom: every open port of the environment is here -------------------------------------------------------
resource "aws_security_group" "server" {
  name        = "${local.name_prefix}-server"
  description = "The server: HTTP and HTTPS from the internet (Caddy), nothing else in; no SSH (Session Manager instead)"
  vpc_id      = aws_vpc.this.id
  tags        = merge(local.tags, { Name = "${local.name_prefix}-server" })
}

resource "aws_security_group" "database" {
  name        = "${local.name_prefix}-database"
  description = "Database: from the server only"
  vpc_id      = aws_vpc.this.id
  tags        = merge(local.tags, { Name = "${local.name_prefix}-database" })
}

# Port 80 only answers Let's Encrypt's check and sends everybody else to HTTPS (Caddy); no page is served on it.
#trivy:ignore:AWS-0107
resource "aws_vpc_security_group_ingress_rule" "server_from_internet" {
  for_each = { http = 80, https = 443 }

  security_group_id = aws_security_group.server.id
  description       = "Internet to the server, ${each.key}"
  cidr_ipv4         = local.anywhere
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
  tags              = local.tags
}

# Open to every address on purpose: AWS APIs, the image registry, Let's Encrypt, platforms (Unite, WhatsApp, Meta) and
# customers' webhook addresses have no fixed ranges. Only these ports.
#trivy:ignore:AWS-0104
resource "aws_vpc_security_group_egress_rule" "server_to_internet" {
  for_each = { https = 443, mail = 587 }

  security_group_id = aws_security_group.server.id
  description       = "Out to the internet, ${each.key}"
  cidr_ipv4         = local.anywhere
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
  tags              = local.tags
}

resource "aws_vpc_security_group_egress_rule" "server_to_database" {
  security_group_id            = aws_security_group.server.id
  description                  = "Server to the database"
  referenced_security_group_id = aws_security_group.database.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  tags                         = local.tags
}

# The database group has no outgoing rule.
resource "aws_vpc_security_group_ingress_rule" "database_from_server" {
  security_group_id            = aws_security_group.database.id
  description                  = "Server to the database"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  tags                         = local.tags
}
