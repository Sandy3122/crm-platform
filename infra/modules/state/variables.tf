variable "name_prefix" {
  description = "Short prefix of every name in this account, for example crm-np, crm-live, crm-org or crm-bak."
  type        = string
}

variable "account_id" {
  description = "The account whose Terraform state this is. It is part of the bucket's name, because bucket names are shared by all AWS customers."
  type        = string
}

variable "tags" {
  description = "Tags of every resource."
  type        = map(string)
  default     = {}
}
