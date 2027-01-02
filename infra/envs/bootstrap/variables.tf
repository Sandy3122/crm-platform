variable "account_id" {
  description = "The account this run is for."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "name_prefix" {
  description = "crm-org (main account), crm-np, crm-live or crm-bak."
  type        = string

  validation {
    condition     = contains(["crm-org", "crm-np", "crm-live", "crm-bak", "crm-st"], var.name_prefix)
    error_message = "name_prefix is crm-org, crm-np, crm-live, crm-bak or crm-st (the starter, PADR-104)."
  }
}

variable "monthly_limit_usd" {
  description = "The monthly budget of this account in US dollars. In the main account: of all accounts together."
  type        = number
}

variable "budget_alert_emails" {
  description = "Who is told about the budget."
  type        = list(string)
}

variable "github_subject_prefix" {
  description = "Needed in crm-np and crm-live only: repo:<owner>@<owner id>/<name>@<repository id>."
  type        = string
  default     = null
}
