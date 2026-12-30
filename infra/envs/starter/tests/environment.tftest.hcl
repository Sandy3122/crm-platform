mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "222222222222" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { insecure_value = "ami-00000000000000000", value = "ami-00000000000000000" }
  }
}

variables {
  account_id            = "222222222222"
  domain_name           = "crm.example.com"
  alarm_email_addresses = ["owner@example.com"]
  service_token_key_id  = "key-1"
  # set here, not left to the defaults: the test also reads a real terraform.tfvars in this folder
  services_enabled = false
}

run "first_apply_without_programs" {
  command = plan

  assert {
    condition     = length(aws_ecs_service.this) == 0
    error_message = "No program may run before the images and the database exist."
  }
  assert {
    condition     = aws_instance.server.metadata_options[0].http_tokens == "required" && aws_instance.server.metadata_options[0].http_put_response_hop_limit == 1
    error_message = "Containers must never reach the server's role: IMDSv2 only, one hop."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.server_from_internet) == 2 && alltrue([for r in aws_vpc_security_group_ingress_rule.server_from_internet : contains([80, 443], r.from_port)])
    error_message = "Only HTTP and HTTPS are open to the internet; no SSH, no database."
  }
}

run "programs_running" {
  command = plan
  variables {
    services_enabled = true
    image_digests = {
      app  = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
      web  = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
      ops  = "sha256:3333333333333333333333333333333333333333333333333333333333333333"
      edge = "sha256:4444444444444444444444444444444444444444444444444444444444444444"
    }
  }

  assert {
    condition     = length(aws_ecs_service.this) == 4
    error_message = "edge, api, worker and web run as services."
  }
  assert {
    condition     = !contains(keys(local.secrets.api), "CRM_DB_OWNER_PASSWORD") && !contains(keys(local.secrets.api), "CRM_DB_IDENTITY_REMOVER_PASSWORD")
    error_message = "The API never gets the owner's or the identity remover's password."
  }
  assert {
    condition     = !contains(keys(local.secrets.worker), "CRM_DB_OWNER_PASSWORD") && contains(keys(local.secrets.ops), "CRM_DB_IDENTITY_REMOVER_PASSWORD")
    error_message = "The worker never gets the owner's password."
  }
}

run "wrong_digest_refused" {
  command = plan
  variables {
    image_digests = { app = "latest", web = "latest", ops = "latest", edge = "latest" }
  }
  expect_failures = [var.image_digests]
}
