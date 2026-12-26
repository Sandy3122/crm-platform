variable "name_prefix" {
  description = "Start of every name, for example crm-np."
  type        = string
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
  description = "Tags for every resource of this module."
  type        = map(string)
  default     = {}
}

variable "vpc_cidr" {
  description = "Address range of the network, a /16. Give each environment its own, so that they can be joined later."
  type        = string
  default     = "10.20.0.0/16"

  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && endswith(var.vpc_cidr, "/16")
    error_message = "vpc_cidr must be a valid /16 range."
  }
}

variable "availability_zones" {
  description = "Exactly three zones of the region (PADR-055 A)."
  type        = list(string)
  default     = ["ap-south-1a", "ap-south-1b", "ap-south-1c"]

  validation {
    condition     = length(var.availability_zones) == 3 && length(distinct(var.availability_zones)) == 3
    error_message = "Give exactly three different zones."
  }
}

variable "nat_per_zone" {
  description = "false: one NAT gateway for all zones (cheaper; when its zone fails, outgoing calls stop). true: one per zone, three fixed addresses."
  type        = bool
  default     = false
}

variable "app_port" {
  description = "Port of the API container (CRM_HTTP_PORT)."
  type        = number
  default     = 3000
}

variable "web_port" {
  description = "Port of the web container (tools/images/nginx.conf)."
  type        = number
  default     = 8080
}

variable "smtp_port" {
  description = "Port of the mail server (CRM_SMTP_PORT)."
  type        = number
  default     = 587

  validation {
    condition     = contains([465, 587], var.smtp_port)
    error_message = "smtp_port must be 465 or 587."
  }
}
