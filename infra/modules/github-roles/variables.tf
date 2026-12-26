variable "name_prefix" {
  description = "Short prefix of every name, for example crm-np or crm-live."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix: 3 to 20 lowercase letters, digits and dashes."
  }
}

variable "environment" {
  description = "nonproduction or production."
  type        = string

  validation {
    condition     = contains(["nonproduction", "production"], var.environment)
    error_message = "environment is nonproduction or production."
  }
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}

variable "account_id" {
  description = "The account of this environment."
  type        = string
}

variable "github_subject_prefix" {
  description = "How GitHub names this repository in its tokens: repo:<owner>@<owner id>/<name>@<repository id>. Ask GitHub: gh api repos/<owner>/<name>/actions/oidc/customization/sub (sub_claim_prefix)."
  type        = string

  # the form with the numbers cannot be taken over by somebody who later registers a freed name
  validation {
    condition     = can(regex("^repo:[A-Za-z0-9-]+@[0-9]+/[A-Za-z0-9._-]+@[0-9]+$", var.github_subject_prefix))
    error_message = "github_subject_prefix is repo:<owner>@<owner id>/<name>@<repository id>, without a wildcard."
  }
}

variable "release_refs" {
  description = "The Git refs that may push images and deploy."
  type        = list(string)
  default     = ["refs/tags/release/*"]

  validation {
    condition     = length(var.release_refs) > 0 && alltrue([for r in var.release_refs : startswith(r, "refs/tags/") && r != "refs/tags/*"])
    error_message = "release_refs names tags only, and not every tag: a pull request or a branch never deploys."
  }
}

variable "state_bucket_name" {
  description = "The bucket of the Terraform state of this account (state.bucket_name)."
  type        = string
}

variable "state_kms_key_arn" {
  description = "The key of the Terraform state (state.kms_key_arn)."
  type        = string
}
