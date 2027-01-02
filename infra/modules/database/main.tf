# The database of one environment (M15-D5): RDS for PostgreSQL 18, private, one instance and not a cluster (PADR-055 A).
# The bootstrap (tools/db/bootstrap.ts, run by the ops task) makes our database and roles. The program never uses the master user.

locals {
  identifier      = "${var.name_prefix}-postgres"
  master_username = "crm_master"

  # A server log without row values: the settings of compose.yaml (05e 2.7 fix 4, proof A11), and one more, because this log goes
  # to CloudWatch. Tried on PostgreSQL 18 on 2026-12-26: with the settings of compose.yaml alone the first line of an error still
  # holds a value (invalid input syntax for type date: "..."). `log` leaves errors and warnings out and keeps logins, lock waits,
  # crashes and refused logins. The program logs its own errors, without values.
  private_log_settings = {
    log_min_messages                  = "log"
    log_error_verbosity               = "terse" # no DETAIL line: it holds the row
    log_min_error_statement           = "panic" # no text of a failed statement
    log_statement                     = "none"
    log_min_duration_statement        = "-1" # no text of a slow statement
    log_parameter_max_length          = "0"
    log_parameter_max_length_on_error = "0"
  }

  restart_parameters = ["rds.force_ssl"]

  parameters = merge(local.private_log_settings, {
    "rds.force_ssl"            = "1"
    "rds.log_retention_period" = "10080" # minutes: 7 days, the longest RDS allows
    # for the alarm on a login of the master user (modules/observability). PostgreSQL 18 takes a list of stages, no longer 1:
    # RDS refused "1" on 2026-12-30 (allowed: receipt, authentication, authorization, setup_durations, all). "authorization"
    # writes the line the alarm reads, "connection authorized: user=... database=..."
    log_connections = "authorization"
  })
}

resource "aws_db_subnet_group" "this" {
  name        = "${var.name_prefix}-database"
  description = "Subnets without a way to the internet"
  subnet_ids  = var.database_subnet_ids
  tags        = var.tags
}

resource "aws_db_parameter_group" "this" {
  name_prefix = "${var.name_prefix}-postgres18-"
  description = "Forced TLS and a server log without row values"
  family      = "postgres18"
  tags        = var.tags

  dynamic "parameter" {
    for_each = local.parameters

    content {
      name  = parameter.key
      value = parameter.value
      # RDS keeps rds.force_ssl as taking effect at the next restart; "immediate" for it would show as a change in every plan
      apply_method = contains(local.restart_parameters, parameter.key) ? "pending-reboot" : "immediate"
    }
  }

  lifecycle {
    create_before_destroy = true
  }
}

# RDS writes to exactly this name. Made before the database: RDS would make it without an end date and without our key.
resource "aws_cloudwatch_log_group" "postgresql" {
  name              = "/aws/rds/instance/${local.identifier}/postgresql"
  retention_in_days = 30
  kms_key_id        = var.logs_kms_key_arn
  tags              = var.tags
}

resource "aws_db_instance" "this" {
  identifier = local.identifier

  engine                      = "postgres"
  engine_version              = var.auto_minor_version_upgrade ? "18" : var.engine_version
  auto_minor_version_upgrade  = var.auto_minor_version_upgrade
  allow_major_version_upgrade = false
  instance_class              = var.instance_class
  parameter_group_name        = aws_db_parameter_group.this.name

  # db_name stays unset: the bootstrap makes the database with its owner and locale.
  # RDS makes the master password and changes it by itself; Terraform and its state never see it.
  # No read replica is possible while RDS manages it: switch that off before the later Hyderabad replica.
  username                      = local.master_username
  manage_master_user_password   = true
  master_user_secret_kms_key_id = var.master_secret_kms_key_arn

  storage_type          = "gp3"
  allocated_storage     = var.allocated_storage_gib
  max_allocated_storage = var.max_allocated_storage_gib
  storage_encrypted     = true
  kms_key_id            = var.kms_key_arn

  port                   = 5432
  publicly_accessible    = false
  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [var.security_group_ids.database]
  multi_az               = var.multi_az

  # 35 days is also how long an erased person can remain in a copy (PADR-058 C).
  backup_retention_period  = 35
  backup_window            = var.backup_window
  maintenance_window       = var.maintenance_window
  copy_tags_to_snapshot    = true
  delete_automated_backups = false

  # The final snapshot has no end date: whoever removes a database deletes it by hand within 35 days.
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${var.name_prefix}-postgres-final"

  enabled_cloudwatch_logs_exports = ["postgresql"]

  # Off: it keeps the text of statements, values included.
  performance_insights_enabled = false

  apply_immediately = false
  tags              = var.tags

  depends_on = [aws_cloudwatch_log_group.postgresql]

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = var.environment != "production" || var.multi_az || var.single_zone_accepted
      error_message = "Production needs its second zone from the start: multi_az must be true (or the owner's recorded exception, single_zone_accepted)."
    }
  }
}
