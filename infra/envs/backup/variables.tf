variable "account_id" {
  description = "The backup account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "An account number has 12 digits."
  }
}

variable "production_account_id" {
  description = "The account whose copies the vault takes."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.production_account_id))
    error_message = "An account number has 12 digits."
  }
}
