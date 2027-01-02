# First alarms, by e-mail. Each address confirms its subscription once (AWS sends the mail).

resource "aws_sns_topic" "alarms" {
  name              = "${local.name_prefix}-alarms"
  kms_master_key_id = aws_kms_key.main.arn
  tags              = local.tags
}

resource "aws_sns_topic_policy" "alarms" {
  arn = aws_sns_topic.alarms.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AlarmsOfThisAccountOnly"
      Effect    = "Allow"
      Principal = { Service = "cloudwatch.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.alarms.arn
      Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
    }]
  })
}

resource "aws_sns_topic_subscription" "email" {
  for_each  = toset(var.alarm_email_addresses)
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = each.value
}

locals {
  alarm_actions = [aws_sns_topic.alarms.arn]
  server_dims   = { InstanceId = aws_instance.server.id }
  database_dims = { DBInstanceIdentifier = "${local.name_prefix}-postgres" }

  alarms = {
    # the server's hardware or AWS's side failed: AWS moves it to healthy hardware (same disk, same address)
    server-hardware = {
      namespace     = "AWS/EC2", metric = "StatusCheckFailed_System", dims = local.server_dims, stat = "Maximum",
      op            = "GreaterThanOrEqualToThreshold", threshold = 1, periods = 2, period = 60, missing = "missing",
      extra_actions = ["arn:${local.partition}:automate:${local.region}:ec2:recover"]
      text          = "The server's hardware check failed; AWS recovers it onto other hardware."
    }
    # the operating system hangs: restart it
    server-system = {
      namespace     = "AWS/EC2", metric = "StatusCheckFailed_Instance", dims = local.server_dims, stat = "Maximum",
      op            = "GreaterThanOrEqualToThreshold", threshold = 1, periods = 3, period = 60, missing = "missing",
      extra_actions = ["arn:${local.partition}:automate:${local.region}:ec2:reboot"]
      text          = "The server's own check failed three minutes long; it is restarted."
    }
    server-cpu = {
      namespace = "AWS/EC2", metric = "CPUUtilization", dims = local.server_dims, stat = "Average",
      op        = "GreaterThanThreshold", threshold = 70, periods = 12, period = 300, missing = "missing", extra_actions = []
      text      = "The server's CPU was above 70% for an hour: time for the next size (instance_type)."
    }
    database-cpu = {
      namespace = "AWS/RDS", metric = "CPUUtilization", dims = local.database_dims, stat = "Average",
      op        = "GreaterThanThreshold", threshold = 60, periods = 12, period = 300, missing = "missing", extra_actions = []
      text      = "The database's CPU was above 60% for an hour (PADR-055 E): time for the next size."
    }
    database-credits = {
      namespace = "AWS/RDS", metric = "CPUCreditBalance", dims = local.database_dims, stat = "Minimum",
      op        = "LessThanThreshold", threshold = 30, periods = 3, period = 300, missing = "missing", extra_actions = []
      text      = "The database is running out of CPU credits (PADR-055 E): next size soon."
    }
    database-memory = {
      namespace = "AWS/RDS", metric = "FreeableMemory", dims = local.database_dims, stat = "Minimum",
      op        = "LessThanThreshold", threshold = 100 * 1024 * 1024, periods = 6, period = 300, missing = "missing", extra_actions = []
      text      = "The database has less than 100 MB of free memory for half an hour: next size."
    }
    database-disk = {
      namespace = "AWS/RDS", metric = "FreeStorageSpace", dims = local.database_dims, stat = "Minimum",
      op        = "LessThanThreshold", threshold = 4 * 1024 * 1024 * 1024, periods = 1, period = 300, missing = "missing", extra_actions = []
      text      = "The database has less than 4 GB of free disk (it grows by itself up to its limit; look why)."
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each = local.alarms

  alarm_name          = "${local.name_prefix}-${each.key}"
  alarm_description   = each.value.text
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dims
  statistic           = each.value.stat
  comparison_operator = each.value.op
  threshold           = each.value.threshold
  evaluation_periods  = each.value.periods
  period              = each.value.period
  treat_missing_data  = each.value.missing
  alarm_actions       = concat(local.alarm_actions, each.value.extra_actions)
  ok_actions          = local.alarm_actions
  tags                = local.tags
}

# The heartbeat of the server (host/user-data.sh.tftpl): the API ready and the page over HTTPS, once a minute.
# No beat counts as a failure: a dead server sends none.
resource "aws_cloudwatch_metric_alarm" "heartbeat" {
  count = var.services_enabled ? 1 : 0

  alarm_name          = "${local.name_prefix}-down"
  alarm_description   = "The CRM did not answer for 5 minutes (API not ready, HTTPS page failed, or the server is gone)."
  namespace           = "CRM/Starter"
  metric_name         = "Healthy"
  statistic           = "Minimum"
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  evaluation_periods  = 5
  period              = 60
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
  tags                = local.tags
}

# A login of the master user outside a bootstrap is a warning sign (the programs never use it).
resource "aws_cloudwatch_log_metric_filter" "master_login" {
  name           = "${local.name_prefix}-master-login"
  log_group_name = module.database.log_group_name
  pattern        = "\"connection authorized: user=crm_master \""
  metric_transformation {
    name      = "MasterUserLogins"
    namespace = "CRM/Starter"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "master_login" {
  alarm_name          = "${local.name_prefix}-master-login"
  alarm_description   = "Somebody signed in to the database as the master user. Expected only during a bootstrap run."
  namespace           = "CRM/Starter"
  metric_name         = "MasterUserLogins"
  statistic           = "Sum"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  period              = 300
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  tags                = local.tags
}
