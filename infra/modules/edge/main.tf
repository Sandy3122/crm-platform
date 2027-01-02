# The one way in from the internet (M15-D6, PADR-055): an Application Load Balancer that speaks HTTPS only, its certificate and
# the firewall (WAF). Which path goes where is the table of TASKS-M15 D6.
#
# No log line with a query string: the query of /oauth/google/callback carries a one-time code. So
#  * load balancer access logs stay off: their "request" field holds the whole address, and it cannot be cut;
#  * WAF logging is not set up, and sampled requests are off: a sample shows the address of a real request;
#  * WAF data protection replaces the query string in everything WAF ever puts out, should someone switch logging on by hand.
# What the program logs itself has no query (src/platform/log, tools/images/nginx.conf).

locals {
  # The paths of the API. Everything else is the staff app (web), which answers 404 for these paths if one ever reached it.
  # /ops-hooks/*: the payment providers' callbacks (Razorpay, Stripe; 05f §51 point 7), on the public address like the webhooks
  api_paths = ["/v1/*", "/webhooks/*", "/ops-hooks/*"]

  target_groups = {
    api = { port = 3000, health_path = "/readyz" }
    web = { port = 8080, health_path = "/index.html" }
  }

  managed_rule_groups = {
    AWSManagedRulesAmazonIpReputationList = 10
    AWSManagedRulesKnownBadInputsRuleSet  = 20
    AWSManagedRulesCommonRuleSet          = 30
  }
}

resource "aws_acm_certificate" "this" {
  domain_name       = var.domain_name
  validation_method = "DNS"
  tags              = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

# Waits until AWS has seen the DNS record. The owner's DNS is not in this account, so a person puts the record there first.
resource "aws_acm_certificate_validation" "this" {
  count = var.certificate_validated ? 1 : 0

  certificate_arn = aws_acm_certificate.this.arn
}

# Public on purpose: it is the only thing of this environment that is.
#trivy:ignore:AVD-AWS-0053
resource "aws_lb" "this" {
  name               = "${var.name_prefix}-alb"
  load_balancer_type = "application"
  internal           = false
  subnets            = var.public_subnet_ids
  security_groups    = [var.security_group_ids.alb]

  enable_deletion_protection = true
  drop_invalid_header_fields = true
  desync_mitigation_mode     = "defensive"
  # The program trusts exactly one hop (CRM_HTTP_TRUST_PROXY_HOPS=1): the entry this load balancer appends.
  xff_header_processing_mode = "append"
  # below the keep-alive time of the API (72 s, Fastify) and of nginx (65 s), so a target never closes first
  idle_timeout = 60

  tags = var.tags
}

resource "aws_lb_target_group" "this" {
  for_each = local.target_groups

  name        = "${var.name_prefix}-${each.key}"
  vpc_id      = var.vpc_id
  target_type = "ip"
  protocol    = "HTTP"
  port        = each.value.port
  # the API finishes its requests within 25 seconds
  deregistration_delay = 30

  # Asked of each copy directly, never through the listener. /readyz says 503 when the database or its schema is not usable.
  health_check {
    path                = each.value.health_path
    protocol            = "HTTP"
    port                = "traffic-port"
    matcher             = "200"
    interval            = 10
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = var.tags
}

# No listener on port 80, not even one that redirects: a request there would carry its query string unencrypted.
resource "aws_lb_listener" "https" {
  count = var.certificate_validated ? 1 : 0

  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09"
  certificate_arn   = aws_acm_certificate_validation.this[0].certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this["web"].arn
  }

  tags = var.tags
}

resource "aws_lb_listener_rule" "health_not_public" {
  count = var.certificate_validated ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 10

  condition {
    path_pattern {
      values = ["/livez", "/readyz"]
    }
  }

  action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }

  tags = var.tags
}

resource "aws_lb_listener_rule" "api" {
  count = var.certificate_validated ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 20

  condition {
    path_pattern {
      values = local.api_paths
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this["api"].arn
  }

  tags = var.tags
}

resource "aws_lb_listener_rule" "google_callback" {
  count = var.certificate_validated ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 30

  condition {
    path_pattern {
      values = ["/oauth/google/callback"]
    }
  }

  condition {
    http_request_method {
      values = ["GET"]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this["api"].arn
  }

  tags = var.tags
}

# --- the firewall ------------------------------------------------------------------------------------------------------------
# Webhooks (Meta, WhatsApp) are left out of every rule here: they come in bursts from few addresses, with bodies up to 1 MB,
# and a refused one is a lost lead or message. The API checks their signature or token and has its own limit for them.
resource "aws_wafv2_web_acl" "this" {
  name  = "${var.name_prefix}-edge"
  scope = "REGIONAL"

  default_action {
    allow {}
  }

  custom_response_body {
    key          = "too-many"
    content_type = "TEXT_PLAIN"
    content      = "Too many requests"
  }

  rule {
    name     = "rate-per-ip"
    priority = 0

    action {
      block {
        custom_response {
          response_code            = 429
          custom_response_body_key = "too-many"
        }
      }
    }

    statement {
      rate_based_statement {
        limit                 = var.rate_limit_per_ip
        evaluation_window_sec = 300
        # the address of the connection: nothing stands in front of this load balancer
        aggregate_key_type = "IP"

        scope_down_statement {
          not_statement {
            statement {
              byte_match_statement {
                positional_constraint = "STARTS_WITH"
                search_string         = "/webhooks/"
                field_to_match {
                  uri_path {}
                }
                text_transformation {
                  priority = 0
                  type     = "NONE"
                }
              }
            }
          }
        }
      }
    }

    visibility_config {
      metric_name                = "${var.name_prefix}-rate-per-ip"
      cloudwatch_metrics_enabled = true
      sampled_requests_enabled   = false
    }
  }

  dynamic "rule" {
    for_each = local.managed_rule_groups

    content {
      name     = rule.key
      priority = rule.value

      override_action {
        dynamic "count" {
          for_each = contains(var.waf_blocking_rule_groups, rule.key) ? [] : [1]
          content {}
        }
        dynamic "none" {
          for_each = contains(var.waf_blocking_rule_groups, rule.key) ? [1] : []
          content {}
        }
      }

      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.key

          # This rule refuses every body above 8 KB: forms, imports and message texts are larger. It only counts, also when the
          # group blocks; the API has its own size limit per route.
          dynamic "rule_action_override" {
            for_each = rule.key == "AWSManagedRulesCommonRuleSet" ? ["SizeRestrictions_BODY"] : []
            content {
              name = rule_action_override.value
              action_to_use {
                count {}
              }
            }
          }

          scope_down_statement {
            not_statement {
              statement {
                byte_match_statement {
                  positional_constraint = "STARTS_WITH"
                  search_string         = "/webhooks/"
                  field_to_match {
                    uri_path {}
                  }
                  text_transformation {
                    priority = 0
                    type     = "NONE"
                  }
                }
              }
            }
          }
        }
      }

      visibility_config {
        metric_name                = "${var.name_prefix}-${rule.key}"
        cloudwatch_metrics_enabled = true
        sampled_requests_enabled   = false
      }
    }
  }

  data_protection_config {
    data_protection {
      action = "SUBSTITUTION"
      field {
        field_type = "QUERY_STRING"
      }
    }
    data_protection {
      action = "SUBSTITUTION"
      field {
        field_type = "BODY"
      }
    }
  }

  visibility_config {
    metric_name                = "${var.name_prefix}-edge"
    cloudwatch_metrics_enabled = true
    sampled_requests_enabled   = false
  }

  tags = var.tags
}

resource "aws_wafv2_web_acl_association" "this" {
  resource_arn = aws_lb.this.arn
  web_acl_arn  = aws_wafv2_web_acl.this.arn
}
