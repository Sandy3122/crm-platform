mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }
  mock_resource "aws_sns_topic" {
    override_during = plan
    defaults        = { arn = "arn:aws:sns:ap-south-1:111111111111:crm-test-alarms" }
  }
}

variables {
  name_prefix               = "crm-test"
  environment               = "nonproduction"
  key_arns                  = { logs = "arn:aws:kms:ap-south-1:111111111111:key/logs" }
  alarm_email_addresses     = ["alarms@example.com"]
  services_enabled          = true
  cluster_name              = "crm-test"
  service_names             = { api = "crm-test-api", web = "crm-test-web", worker = "crm-test-worker" }
  alb_arn_suffix            = "app/crm-test-alb/1"
  target_group_arn_suffixes = { api = "targetgroup/crm-test-api/1", web = "targetgroup/crm-test-web/2" }
  database_instance_id      = "crm-test"
}

run "every_log_ends_and_is_encrypted" {
  command = plan

  assert {
    condition = length(aws_cloudwatch_log_group.this) == 5 && alltrue([for g in aws_cloudwatch_log_group.this :
      g.retention_in_days == 30 && g.kms_key_id == var.key_arns.logs
    ])
    error_message = "Five log groups, each with an end date and our key."
  }
}

run "a_log_without_end_is_refused" {
  command = plan

  variables {
    log_retention_days = 0
  }

  expect_failures = [var.log_retention_days]
}

run "a_log_longer_than_the_erasure_lag_is_refused" {
  command = plan

  variables {
    log_retention_days = 60
  }

  expect_failures = [var.log_retention_days]
}

run "silence_is_an_alarm_where_it_means_down" {
  command = plan

  assert {
    condition     = aws_cloudwatch_metric_alarm.worker_stopped["running"].treat_missing_data == "breaching" && aws_cloudwatch_metric_alarm.none_healthy["api"].treat_missing_data == "breaching"
    error_message = "A stopped worker or API sends no number at all."
  }
  assert {
    condition = alltrue([for a in concat(
      values(aws_cloudwatch_metric_alarm.log), values(aws_cloudwatch_metric_alarm.api_5xx), values(aws_cloudwatch_metric_alarm.unhealthy),
      values(aws_cloudwatch_metric_alarm.none_healthy), values(aws_cloudwatch_metric_alarm.worker_stopped), values(aws_cloudwatch_metric_alarm.database),
    ) : contains(a.alarm_actions, "arn:aws:sns:ap-south-1:111111111111:crm-test-alarms")])
    error_message = "Every alarm reaches a person."
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.this["schema-not-usable-worker"].pattern == "{ $.event = \"worker.schema_not_usable\" }" &&
      aws_cloudwatch_log_metric_filter.this["fingerprint-key-missing-worker"].pattern == "{ $.reason_code = \"fingerprint_key_missing\" }" &&
      aws_cloudwatch_log_metric_filter.this["schema-not-usable-worker"].metric_transformation[0].name == aws_cloudwatch_metric_alarm.log["schema-not-usable"].metric_name
    )
    error_message = "The log alarms look for the program's own codes."
  }
}

run "the_topic_is_closed_and_encrypted" {
  command = plan

  assert {
    condition = aws_sns_topic.alarms.kms_master_key_id == var.key_arns.logs && alltrue([for s in jsondecode(aws_sns_topic_policy.alarms.policy).Statement :
      s.Action == "sns:Publish" && contains(["cloudwatch.amazonaws.com", "events.amazonaws.com"], s.Principal.Service)
    ])
    error_message = "Only CloudWatch and EventBridge publish to the topic."
  }
}

run "only_our_rule_and_our_alarms_publish" {
  command = plan

  assert {
    condition = one([for s in jsondecode(aws_sns_topic_policy.alarms.policy).Statement : s.Condition.ArnEquals["aws:SourceArn"] if s.Principal.Service == "events.amazonaws.com"
    ]) == "arn:aws:events:ap-south-1:111111111111:rule/${aws_cloudwatch_event_rule.deployment_failed.name}"
    error_message = "EventBridge publishes for the deployment rule only."
  }
  assert {
    condition = one([for s in jsondecode(aws_sns_topic_policy.alarms.policy).Statement : s.Condition.StringEquals["aws:SourceAccount"] if s.Principal.Service == "cloudwatch.amazonaws.com"
    ]) == "111111111111"
    error_message = "CloudWatch publishes for this account only."
  }
}

run "no_false_alarm_before_the_start" {
  command = plan

  variables {
    services_enabled = false
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.worker_stopped) + length(aws_cloudwatch_metric_alarm.none_healthy) + length(aws_cloudwatch_metric_alarm.unhealthy) + length(aws_cloudwatch_metric_alarm.api_5xx) == 0
    error_message = "Programs that are not switched on raise no alarm."
  }
}

run "a_login_of_the_master_user_is_told" {
  command = plan

  variables {
    database_log_group_name  = "/aws/rds/instance/crm-test/postgresql"
    database_master_username = "crm_master"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_log_metric_filter.master_login[0].pattern, "user=crm_master ") && length(aws_cloudwatch_metric_alarm.master_login) == 1
    error_message = "Each login of the master user is an alarm."
  }
}
