variable "name_prefix" {
  description = "Start of every name, for example crm-np."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix must be 3 to 20 lowercase letters, digits and dashes."
  }
}

variable "environment" {
  description = "nonproduction or production."
  type        = string

  validation {
    condition     = contains(["nonproduction", "production"], var.environment)
    error_message = "environment must be nonproduction or production."
  }
}

variable "tags" {
  description = "Tags on every resource."
  type        = map(string)
  default     = {}
}

variable "domain_name" {
  description = "The one public host name of this environment, for example app.example.com. The staff app and the API share it."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.domain_name))
    error_message = "domain_name must be a plain host name in lowercase."
  }
}

variable "certificate_validated" {
  description = "false: only the certificate request and its DNS record are made. true, after the record is in the DNS: the HTTPS listener and the path rules too."
  type        = bool
  default     = false
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)

  validation {
    condition     = length(var.public_subnet_ids) >= 2
    error_message = "The load balancer needs subnets in at least two zones."
  }
}

variable "security_group_ids" {
  description = "From the network module; only alb is used here."
  type        = object({ alb = string })
}

variable "rate_limit_per_ip" {
  description = "Requests of one address in five minutes before it is refused with 429. A whole branch office can share one address, so keep it high; the program has its own tighter limits per person and per client."
  type        = number
  default     = 10000

  validation {
    condition     = var.rate_limit_per_ip >= 1000
    error_message = "Below 1000 in five minutes a branch office behind one address is locked out."
  }
}

variable "waf_blocking_rule_groups" {
  description = "Managed rule groups that block. Empty at the start: every group only counts. Move one here after its count metrics showed no real request."
  type        = set(string)
  default     = []

  validation {
    condition = length(setsubtract(var.waf_blocking_rule_groups, [
      "AWSManagedRulesAmazonIpReputationList", "AWSManagedRulesKnownBadInputsRuleSet", "AWSManagedRulesCommonRuleSet",
    ])) == 0
    error_message = "waf_blocking_rule_groups names a rule group this module does not use."
  }
}
