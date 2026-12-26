output "alb_arn_suffix" {
  value = aws_lb.this.arn_suffix
}

output "alb_dns_name" {
  description = "The public name points here (CNAME, or ALIAS at the top of a domain)."
  value       = aws_lb.this.dns_name
}

# Waits for the listener and its rules: ECS refuses a service whose target group belongs to no load balancer yet.
output "target_group_arns" {
  value = {
    api = aws_lb_target_group.this["api"].arn
    web = aws_lb_target_group.this["web"].arn
  }

  depends_on = [
    aws_lb_listener.https,
    aws_lb_listener_rule.health_not_public,
    aws_lb_listener_rule.api,
    aws_lb_listener_rule.google_callback,
    aws_wafv2_web_acl_association.this,
  ]
}

output "target_group_arn_suffixes" {
  value = {
    api = aws_lb_target_group.this["api"].arn_suffix
    web = aws_lb_target_group.this["web"].arn_suffix
  }
}

output "certificate_validation_records" {
  description = "Put these into the DNS, then set certificate_validated = true."
  value = [for o in aws_acm_certificate.this.domain_validation_options : {
    type  = o.resource_record_type
    name  = o.resource_record_name
    value = o.resource_record_value
  }]
}

output "waf_acl_arn" {
  value = aws_wafv2_web_acl.this.arn
}
