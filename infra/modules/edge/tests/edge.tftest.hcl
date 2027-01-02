mock_provider "aws" {}

override_resource {
  target          = aws_lb_target_group.this["api"]
  override_during = plan
  values          = { arn = "arn:aws:elasticloadbalancing:ap-south-1:111111111111:targetgroup/crm-test-api/1" }
}

override_resource {
  target          = aws_lb_target_group.this["web"]
  override_during = plan
  values          = { arn = "arn:aws:elasticloadbalancing:ap-south-1:111111111111:targetgroup/crm-test-web/2" }
}

variables {
  name_prefix           = "crm-test"
  environment           = "nonproduction"
  domain_name           = "app.example.com"
  certificate_validated = true
  vpc_id                = "vpc-1"
  public_subnet_ids     = ["subnet-1", "subnet-2", "subnet-3"]
  security_group_ids    = { alb = "sg-alb" }
}

run "https_only_and_locked" {
  command = plan

  assert {
    condition     = aws_lb_listener.https[0].protocol == "HTTPS" && aws_lb_listener.https[0].port == 443
    error_message = "The listener must be HTTPS on 443."
  }
  assert {
    condition     = startswith(aws_lb_listener.https[0].ssl_policy, "ELBSecurityPolicy-TLS13-1-2-Res")
    error_message = "TLS 1.2 is the lowest version, with strong ciphers only."
  }
  assert {
    condition     = aws_lb.this.enable_deletion_protection && aws_lb.this.drop_invalid_header_fields && aws_lb.this.xff_header_processing_mode == "append"
    error_message = "Deletion protection, header check and the appended client address must stay on."
  }
}

run "no_query_string_in_a_log" {
  command = plan

  assert {
    condition     = length(aws_lb.this.access_logs) == 0 && length(aws_lb.this.connection_logs) == 0
    error_message = "Access logs hold the whole address with its query: they stay off."
  }
  assert {
    condition = !anytrue(concat(
      [aws_wafv2_web_acl.this.visibility_config[0].sampled_requests_enabled],
      [for r in aws_wafv2_web_acl.this.rule : r.visibility_config[0].sampled_requests_enabled],
    ))
    error_message = "WAF samples show the address of real requests: they stay off."
  }
  assert {
    condition = anytrue([for p in aws_wafv2_web_acl.this.data_protection_config[0].data_protection :
    p.action == "SUBSTITUTION" && p.field[0].field_type == "QUERY_STRING"])
    error_message = "WAF must replace the query string in everything it puts out."
  }
}

run "paths_go_to_the_right_program" {
  command = plan

  assert {
    condition = (
      toset(one(aws_lb_listener_rule.api[0].condition).path_pattern[0].values) == toset(["/v1/*", "/webhooks/*", "/ops-hooks/*"]) &&
      aws_lb_listener_rule.api[0].action[0].target_group_arn == aws_lb_target_group.this["api"].arn
    )
    error_message = "/v1/*, /webhooks/* and /ops-hooks/* go to the API, and nothing else does by this rule."
  }
  assert {
    condition = (
      toset(flatten([for c in aws_lb_listener_rule.google_callback[0].condition : [for p in c.path_pattern : p.values]])) == toset(["/oauth/google/callback"]) &&
      toset(flatten([for c in aws_lb_listener_rule.google_callback[0].condition : [for m in c.http_request_method : m.values]])) == toset(["GET"]) &&
      aws_lb_listener_rule.google_callback[0].action[0].target_group_arn == aws_lb_target_group.this["api"].arn
    )
    error_message = "Exactly GET /oauth/google/callback goes to the API."
  }
  assert {
    condition = (
      aws_lb_listener.https[0].default_action[0].target_group_arn == aws_lb_target_group.this["web"].arn &&
      aws_lb_target_group.this["web"].arn != aws_lb_target_group.this["api"].arn
    )
    error_message = "Everything else goes to web."
  }
  assert {
    condition = (
      toset(one(aws_lb_listener_rule.health_not_public[0].condition).path_pattern[0].values) == toset(["/livez", "/readyz"]) &&
      aws_lb_listener_rule.health_not_public[0].action[0].type == "fixed-response" &&
      aws_lb_listener_rule.health_not_public[0].action[0].fixed_response[0].status_code == "404" &&
      aws_lb_listener_rule.health_not_public[0].priority < aws_lb_listener_rule.api[0].priority
    )
    error_message = "The health addresses are not reachable from the internet."
  }
  assert {
    condition     = aws_lb_target_group.this["api"].health_check[0].path == "/readyz" && aws_lb_target_group.this["api"].port == 3000 && aws_lb_target_group.this["web"].port == 8080
    error_message = "The load balancer asks /readyz of the API on 3000, and web on 8080."
  }
}

run "waf_counts_first_and_spares_webhooks" {
  command = plan

  assert {
    condition = alltrue([for r in aws_wafv2_web_acl.this.rule :
    length(r.override_action[0].count) == 1 && length(r.override_action[0].none) == 0 if r.name != "rate-per-ip"])
    error_message = "Managed rules only count at the start."
  }
  assert {
    condition = alltrue([for r in aws_wafv2_web_acl.this.rule : alltrue([for s in concat(
      [for x in r.statement[0].rate_based_statement : x.scope_down_statement[0]],
      [for x in r.statement[0].managed_rule_group_statement : x.scope_down_statement[0]],
    ) : s.not_statement[0].statement[0].byte_match_statement[0].search_string == "/webhooks/"])])
    error_message = "Every rule leaves the webhooks out."
  }
  assert {
    condition     = one([for r in aws_wafv2_web_acl.this.rule : r if r.name == "rate-per-ip"]).statement[0].rate_based_statement[0].aggregate_key_type == "IP"
    error_message = "The rate limit is per address."
  }
}

run "a_blocking_group_still_lets_large_forms_in" {
  command = plan

  variables {
    waf_blocking_rule_groups = ["AWSManagedRulesCommonRuleSet"]
  }

  assert {
    condition = alltrue([for r in aws_wafv2_web_acl.this.rule : (
      length(r.override_action[0].none) == 1 &&
      one(r.statement[0].managed_rule_group_statement[0].rule_action_override).name == "SizeRestrictions_BODY" &&
      length(one(r.statement[0].managed_rule_group_statement[0].rule_action_override).action_to_use[0].count) == 1
    ) if r.name == "AWSManagedRulesCommonRuleSet"])
    error_message = "The 8 KB body rule only counts."
  }
}

run "nothing_listens_before_the_certificate_is_there" {
  command = plan

  variables {
    certificate_validated = false
  }

  assert {
    condition     = length(aws_lb_listener.https) == 0 && length(aws_lb_listener_rule.api) == 0
    error_message = "Without a validated certificate there is no listener at all."
  }
}
