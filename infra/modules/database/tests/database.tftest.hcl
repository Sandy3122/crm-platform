# Plan only, with a made-up provider: no account, no credentials, no call to AWS.
mock_provider "aws" {}

variables {
  name_prefix                = "crm-np"
  environment                = "nonproduction"
  database_subnet_ids        = ["subnet-a", "subnet-b", "subnet-c"]
  security_group_ids         = { database = "sg-database" }
  kms_key_arn                = "arn:aws:kms:ap-south-1:111111111111:key/made-up-database"
  master_secret_kms_key_arn  = "arn:aws:kms:ap-south-1:111111111111:key/made-up-secrets"
  logs_kms_key_arn           = "arn:aws:kms:ap-south-1:111111111111:key/made-up-logs"
  multi_az                   = false
  auto_minor_version_upgrade = false
}

run "private_encrypted_and_protected" {
  command = plan

  assert {
    condition     = !aws_db_instance.this.publicly_accessible && toset(aws_db_instance.this.vpc_security_group_ids) == toset(["sg-database"])
    error_message = "The database must not be public and uses the database group only."
  }

  assert {
    condition     = aws_db_instance.this.storage_encrypted && aws_db_instance.this.kms_key_id == var.kms_key_arn
    error_message = "Storage must be encrypted with our own key."
  }

  assert {
    condition     = aws_db_instance.this.deletion_protection && !aws_db_instance.this.skip_final_snapshot && !aws_db_instance.this.delete_automated_backups
    error_message = "Deletion protection, a final snapshot and kept backups are required."
  }

  assert {
    condition     = aws_db_instance.this.backup_retention_period == 35
    error_message = "Backups are kept 35 days."
  }

  assert {
    condition     = aws_db_instance.this.manage_master_user_password && aws_db_instance.this.password == null && aws_db_instance.this.master_user_secret_kms_key_id == var.master_secret_kms_key_arn
    error_message = "RDS makes the master password; Terraform never holds one."
  }

  assert {
    condition     = !aws_db_instance.this.performance_insights_enabled
    error_message = "Performance Insights keeps the text of statements."
  }

  assert {
    condition     = aws_db_instance.this.engine_version == "18.7" && !aws_db_instance.this.auto_minor_version_upgrade
    error_message = "Without automatic upgrades the exact version is used."
  }
}

run "tls_and_a_log_without_row_values" {
  command = plan

  assert {
    condition     = one([for p in aws_db_parameter_group.this.parameter : p.value if p.name == "rds.force_ssl"]) == "1"
    error_message = "A connection without TLS must be refused."
  }

  assert {
    condition = alltrue([
      for name, value in {
        log_min_messages                  = "log"
        log_error_verbosity               = "terse"
        log_min_error_statement           = "panic"
        log_statement                     = "none"
        log_min_duration_statement        = "-1"
        log_parameter_max_length          = "0"
        log_parameter_max_length_on_error = "0"
      } : one([for p in aws_db_parameter_group.this.parameter : p.value if p.name == name]) == value
    ])
    error_message = "The server log must not hold row values."
  }

  assert {
    condition     = aws_db_parameter_group.this.family == "postgres18"
    error_message = "PostgreSQL 18."
  }
}

run "log_in_cloudwatch_for_the_login_alarm" {
  command = plan

  assert {
    condition = (
      toset(aws_db_instance.this.enabled_cloudwatch_logs_exports) == toset(["postgresql"]) &&
      aws_cloudwatch_log_group.postgresql.name == "/aws/rds/instance/${aws_db_instance.this.identifier}/postgresql"
    )
    error_message = "RDS must write into the log group made here, not into one it makes itself."
  }

  assert {
    condition     = aws_cloudwatch_log_group.postgresql.retention_in_days == 30 && aws_cloudwatch_log_group.postgresql.kms_key_id == var.logs_kms_key_arn
    error_message = "The log ends after 30 days and is encrypted with our own key."
  }

  assert {
    condition     = one([for p in aws_db_parameter_group.this.parameter : p.value if p.name == "log_connections"]) == "authorization"
    error_message = "Without log_connections the login alarm never rings."
  }

  assert {
    condition     = output.master_username == aws_db_instance.this.username && output.log_group_name == aws_cloudwatch_log_group.postgresql.name
    error_message = "The alarm watches the real master user and the real log group."
  }
}

run "automatic_minor_upgrades" {
  command = plan

  variables {
    auto_minor_version_upgrade = true
  }

  assert {
    condition     = aws_db_instance.this.engine_version == "18" && aws_db_instance.this.auto_minor_version_upgrade
    error_message = "With automatic upgrades only the major version is fixed, or the next apply would try to go back."
  }
}

run "live_without_second_zone_is_refused" {
  command = plan

  variables {
    environment = "production"
  }

  expect_failures = [aws_db_instance.this]
}

run "live_with_second_zone" {
  command = plan

  variables {
    environment = "production"
    multi_az    = true
  }

  assert {
    condition     = aws_db_instance.this.multi_az
    error_message = "Production has a second zone."
  }
}

run "another_major_version_is_refused" {
  command = plan

  variables {
    engine_version = "17.12"
  }

  expect_failures = [var.engine_version]
}
