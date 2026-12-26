# The only file that differs between envs/nonproduction and envs/production; check.sh compares the others.

locals {
  environment = "production"
  name_prefix = "crm-live"

  # CRM_DEPLOYMENT_ID: the tag on every secret and the first part of every file name. NEVER CHANGE IT (runbook deploy-release).
  deployment_id = "crm-live-mumbai"
  database_name = "crm_live"

  vpc_cidr     = "10.30.0.0/16"
  nat_per_zone = false # one address for outgoing calls; when its zone fails, outgoing calls stop

  database_multi_az           = true
  database_auto_minor_upgrade = false
  database_copies             = true # to Hyderabad and to the backup account

  api_count = 2
  web_count = 2
}
