# The only file that differs between envs/nonproduction and envs/production; check.sh compares the others.

locals {
  environment = "nonproduction"
  name_prefix = "crm-np"

  # CRM_DEPLOYMENT_ID: the tag on every secret and the first part of every file name. NEVER CHANGE IT (runbook deploy-release).
  deployment_id = "crm-np-mumbai"
  database_name = "crm_np"

  vpc_cidr     = "10.20.0.0/16"
  nat_per_zone = false # one address for outgoing calls; when its zone fails, outgoing calls stop

  database_multi_az           = false
  database_auto_minor_upgrade = true
  database_copies             = false # to Hyderabad and to the backup account

  api_count = 2
  web_count = 2
}
