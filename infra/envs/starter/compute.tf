# The one server: ECS on EC2 (ECS itself costs nothing). ARM (Graviton), Amazon's ECS image, no SSH: a person reaches it, and the
# database through it, with Session Manager only (an AWS sign-in with MFA, nothing open to the internet).

data "aws_ssm_parameter" "ecs_ami" {
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id"
}

resource "aws_ecs_cluster" "this" {
  name = local.name_prefix

  # off: it writes a log group of its own and costs per metric; the alarms do not need it
  setting {
    name  = "containerInsights"
    value = "disabled"
  }
  tags = local.tags
}

# --- what the server itself may do: be an ECS host, be reached by Session Manager, report its heartbeat -------------------------
# The programs never get this role: the metadata service answers only one hop (containers are two), and only with a token.
# Their own rights come from their task roles, handed out by ECS.
resource "aws_iam_role" "server" {
  name        = "${local.name_prefix}-server"
  description = "The ECS host: registers with the cluster, Session Manager, heartbeat metric."
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy_attachment" "server" {
  for_each = {
    ecs = "arn:${local.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
    ssm = "arn:${local.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
  }
  role       = aws_iam_role.server.name
  policy_arn = each.value
}

# PutMetricData has no resource to name; the namespace condition is the limit
#trivy:ignore:AWS-0057
resource "aws_iam_role_policy" "server_heartbeat" {
  name = "heartbeat"
  role = aws_iam_role.server.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "HeartbeatMetricOnly"
      Effect    = "Allow"
      Action    = ["cloudwatch:PutMetricData"]
      Resource  = "*"
      Condition = { StringEquals = { "cloudwatch:namespace" = "CRM/Starter" } }
    }]
  })
}

resource "aws_iam_instance_profile" "server" {
  name = "${local.name_prefix}-server"
  role = aws_iam_role.server.name
  tags = local.tags
}

resource "aws_instance" "server" {
  ami           = data.aws_ssm_parameter.ecs_ami.insecure_value
  instance_type = var.instance_type
  # ap-south-1b: on 2026-12-30 AWS had no t4g.small capacity in ap-south-1a (InsufficientInstanceCapacity)
  subnet_id              = aws_subnet.public[1].id
  vpc_security_group_ids = [aws_security_group.server.id]
  iam_instance_profile   = aws_iam_instance_profile.server.name
  monitoring             = false # 5-minute metrics are free and enough for the alarms

  # IMDSv2 only, one hop: the host reads its role, a container (one hop more, through the Docker bridge) cannot
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 30
    encrypted             = true
    delete_on_termination = true
  }

  user_data = templatefile("${path.module}/host/user-data.sh.tftpl", {
    cluster = aws_ecs_cluster.this.name
    region  = local.region
    domain  = var.domain_name
  })

  tags = merge(local.tags, { Name = "${local.name_prefix}-server" })

  lifecycle {
    # a newer ECS image comes by a planned replacement (runbook), never as a side effect of an apply
    ignore_changes = [ami]
  }
}

# The fixed address: DNS points here, and it is the one address Unite and other platforms may allow (PADR-050 static egress).
resource "aws_eip" "server" {
  domain   = "vpc"
  instance = aws_instance.server.id
  tags     = merge(local.tags, { Name = "${local.name_prefix}-server" })
}
