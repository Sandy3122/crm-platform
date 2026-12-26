# Logs with an end date and the first alarms (M15-D9, PADR-059). The programs write ids, counts and codes only, never a name,
# a number or a text; an alarm says which alarm it is and nothing about a person.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  account = data.aws_caller_identity.current.account_id
  topic   = "${var.name_prefix}-alarms"

  topic_arn = "arn:${data.aws_partition.current.partition}:sns:${data.aws_region.current.region}:${local.account}:${local.topic}"

  deployment_rule     = "${var.name_prefix}-deployment-failed"
  deployment_rule_arn = "arn:${data.aws_partition.current.partition}:events:${data.aws_region.current.region}:${local.account}:rule/${local.deployment_rule}"

  log_group_names = { for s in ["api", "web", "worker", "ops", "migrate"] : s => "/${var.name_prefix}/${s}" }

  # JSON fields of the program's logger (src/platform/log): "event" is the code, "reason_code" the reason
  log_alarms = {
    schema-not-usable = {
      groups  = ["worker"]
      pattern = "{ $.event = \"worker.schema_not_usable\" }"
      text    = "The worker does not start: the database schema does not fit this version. Runbook deploy-release, B7."
    }
    fingerprint-key-missing = {
      groups  = ["api", "worker"]
      pattern = "{ $.reason_code = \"fingerprint_key_missing\" }"
      text    = "CRM_ERASURE_FINGERPRINT_KEY or one of its versions is missing. Runbook deploy-release, step 3."
    }
    fingerprint-key-wrong = {
      groups  = ["api", "worker"]
      pattern = "{ $.reason_code = \"fingerprint_key_wrong\" }"
      text    = "CRM_ERASURE_FINGERPRINT_KEY does not fit the erasures of a business. Runbook deploy-release, step 3."
    }
    secret-store-deployment = {
      groups  = ["api", "worker"]
      pattern = "{ ($.event = \"secrets.deployment_unconfirmed\") || ($.event = \"secrets.deployment_mixed\") }"
      text    = "Secrets carry the tag of another deployment. Runbook deploy-release, Secret orphans and other deployments."
    }
  }
  log_filters = merge([for name, a in local.log_alarms : { for g in a.groups : "${name}-${g}" => { alarm = name, group = g, pattern = a.pattern } }]...)

  running = var.services_enabled ? toset(["running"]) : toset([])
  behind_balancer = var.services_enabled ? {
    api = var.target_group_arn_suffixes.api
    web = var.target_group_arn_suffixes.web
  } : {}
}

resource "aws_cloudwatch_log_group" "this" {
  for_each = local.log_group_names

  name              = each.value
  retention_in_days = var.log_retention_days
  kms_key_id        = var.key_arns.logs
  tags              = var.tags
}

# --- who is called -------------------------------------------------------------------------------------------------------------
resource "aws_sns_topic" "alarms" {
  name              = local.topic
  kms_master_key_id = var.key_arns.logs
  tags              = var.tags
}

resource "aws_sns_topic_policy" "alarms" {
  arn = aws_sns_topic.alarms.arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AlarmsOfThisAccount"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = local.topic_arn
        Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
      },
      {
        # The message about a failed deployment, from that one rule. The key of the topic cannot have such a condition (AWS does
        # not support it there), so the topic does. The AWS example for SNS shows none: see one real message in the dry run.
        Sid       = "EventBridge"
        Effect    = "Allow"
        Principal = { Service = "events.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = local.topic_arn
        Condition = { ArnEquals = { "aws:SourceArn" = local.deployment_rule_arn } }
      },
    ]
  })
}

resource "aws_sns_topic_subscription" "email" {
  for_each = var.alarm_email_addresses

  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = each.value
}

# --- alarms from the program's own log lines --------------------------------------------------------------------------------------
resource "aws_cloudwatch_log_metric_filter" "this" {
  for_each = local.log_filters

  name           = "${var.name_prefix}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.this[each.value.group].name
  pattern        = each.value.pattern

  metric_transformation {
    namespace     = "CRM/${var.name_prefix}"
    name          = each.value.alarm
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "log" {
  for_each = local.log_alarms

  alarm_name          = "${var.name_prefix}-${each.key}"
  alarm_description   = each.value.text
  namespace           = "CRM/${var.name_prefix}"
  metric_name         = each.key
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# --- the API and the web app ---------------------------------------------------------------------------------------------------
resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  for_each = var.services_enabled ? { target = "HTTPCode_Target_5XX_Count", balancer = "HTTPCode_ELB_5XX_Count" } : {}

  alarm_name          = "${var.name_prefix}-5xx-${each.key}"
  alarm_description   = each.key == "target" ? "The API answers with server errors." : "The load balancer itself answers with server errors: no healthy copy, or a copy that does not answer."
  namespace           = "AWS/ApplicationELB"
  metric_name         = each.value
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  # no error, no number
  treat_missing_data = "notBreaching"
  dimensions = merge(
    { LoadBalancer = var.alb_arn_suffix },
    each.key == "target" ? { TargetGroup = var.target_group_arn_suffixes.api } : {},
  )
  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]
  tags          = var.tags
}

# /readyz of the API (or the page of web) fails on a copy
resource "aws_cloudwatch_metric_alarm" "unhealthy" {
  for_each = local.behind_balancer

  alarm_name          = "${var.name_prefix}-${each.key}-unhealthy"
  alarm_description   = "At least one copy of ${each.key} failed its health check for five minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { LoadBalancer = var.alb_arn_suffix, TargetGroup = each.value }
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# no healthy copy at all; with no copy registered there is no number either, so silence counts as bad
resource "aws_cloudwatch_metric_alarm" "none_healthy" {
  for_each = local.behind_balancer

  alarm_name          = "${var.name_prefix}-${each.key}-down"
  alarm_description   = "No healthy copy of ${each.key} for two minutes: it is down."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { LoadBalancer = var.alb_arn_suffix, TargetGroup = each.value }
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# --- the worker ---------------------------------------------------------------------------------------------------------------
# ECS reports CPU only for a service with a running task. So no number means no worker.
resource "aws_cloudwatch_metric_alarm" "worker_stopped" {
  for_each = local.running

  alarm_name          = "${var.name_prefix}-worker-stopped"
  alarm_description   = "No worker has been running for five minutes: messages, webhooks and reminders wait. Nothing is lost."
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  statistic           = "SampleCount"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions          = { ClusterName = var.cluster_name, ServiceName = var.service_names.worker }
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# --- a deployment that went back by itself -----------------------------------------------------------------------------------------
resource "aws_cloudwatch_event_rule" "deployment_failed" {
  name        = local.deployment_rule
  description = "ECS gave up a deployment and went back to the version before."
  event_pattern = jsonencode({
    source      = ["aws.ecs"]
    detail-type = ["ECS Deployment State Change"]
    detail      = { eventName = ["SERVICE_DEPLOYMENT_FAILED"] }
  })
  tags = var.tags
}

resource "aws_cloudwatch_event_target" "deployment_failed" {
  rule      = aws_cloudwatch_event_rule.deployment_failed.name
  target_id = "alarms"
  arn       = aws_sns_topic.alarms.arn

  input_transformer {
    input_paths    = { reason = "$.detail.reason" }
    input_template = "\"${var.name_prefix}: a deployment failed and ECS went back to the version before. <reason>\""
  }
}

# --- the database -------------------------------------------------------------------------------------------------------------
resource "aws_cloudwatch_metric_alarm" "database" {
  for_each = {
    cpu     = { metric = "CPUUtilization", periods = 3, compare = "GreaterThanOrEqualToThreshold", limit = 80, text = "The database has used more than 80% of its processor for 15 minutes." }
    storage = { metric = "FreeStorageSpace", periods = 1, compare = "LessThanThreshold", limit = var.database_storage_alarm_gib * 1024 * 1024 * 1024, text = "The database runs out of storage. When it is full, nothing can be written." }
    credits = { metric = "CPUCreditBalance", periods = 3, compare = "LessThanThreshold", limit = 50, text = "The database has used up its processor credits: it gets slower or costs extra." }
  }

  alarm_name          = "${var.name_prefix}-database-${each.key}"
  alarm_description   = each.value.text
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  statistic           = "Average"
  period              = 300
  evaluation_periods  = each.value.periods
  threshold           = each.value.limit
  comparison_operator = each.value.compare
  # a database that reports nothing is not fine; an instance class without credits reports no credits
  treat_missing_data = each.key == "credits" ? "notBreaching" : "breaching"
  dimensions         = { DBInstanceIdentifier = var.database_instance_id }
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
  tags               = var.tags
}

# The master user can do everything. Nobody but the bootstrap signs in as it (runbook A2), so each login is told to a person.
resource "aws_cloudwatch_log_metric_filter" "master_login" {
  count = var.database_log_group_name != null && var.database_master_username != null ? 1 : 0

  name           = "${var.name_prefix}-master-login"
  log_group_name = var.database_log_group_name
  pattern        = "\"connection authorized: user=${coalesce(var.database_master_username, "none")} \""

  metric_transformation {
    namespace     = "CRM/${var.name_prefix}"
    name          = "master-login"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "master_login" {
  count = var.database_log_group_name != null && var.database_master_username != null ? 1 : 0

  alarm_name          = "${var.name_prefix}-master-login"
  alarm_description   = "Somebody signed in to the database as the master user. Expected only during a bootstrap or an extension update."
  namespace           = "CRM/${var.name_prefix}"
  metric_name         = "master-login"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}
