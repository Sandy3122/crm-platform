variable "name_prefix" {
  description = "Short prefix of every name, for example crm-live."
  type        = string
}

variable "account_id" {
  description = "The backup account. No other account may use this key."
  type        = string
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}
