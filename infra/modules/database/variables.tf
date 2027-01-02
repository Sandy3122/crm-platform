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

variable "database_subnet_ids" {
  description = "network: database_subnet_ids."
  type        = list(string)
}

variable "security_group_ids" {
  description = "network: security_group_ids. Only `database` is used."
  type        = object({ database = string })
}

variable "kms_key_arn" {
  description = "keys: key_arns.database, for storage and backups. It cannot be changed on an existing database."
  type        = string
  nullable    = false
}

variable "master_secret_kms_key_arn" {
  description = "keys: key_arns.secrets, for the master password RDS makes."
  type        = string
  nullable    = false
}

variable "logs_kms_key_arn" {
  description = "keys: key_arns.logs, for the server log in CloudWatch."
  type        = string
  nullable    = false
}

variable "multi_az" {
  description = "A standby in a second zone. Always true in production unless single_zone_accepted (the starter, PADR-104); in nonproduction only for the drill."
  type        = bool
}

variable "engine_version" {
  description = "Exact PostgreSQL 18 version. Newest on RDS on 2026-12-26: 18.7."
  type        = string
  default     = "18.7"

  validation {
    condition     = can(regex("^18\\.[0-9]+$", var.engine_version))
    error_message = "engine_version must be an exact version of PostgreSQL 18, for example 18.7."
  }
}

variable "auto_minor_version_upgrade" {
  description = "true: RDS picks and installs minor versions in the maintenance window, and engine_version is not used. false: we change engine_version ourselves."
  type        = bool
}

variable "instance_class" {
  description = "Launch size (PADR-055)."
  type        = string
  default     = "db.t4g.medium"
}

variable "allocated_storage_gib" {
  description = "Storage at the start. It can grow, never shrink."
  type        = number
  default     = 50
}

variable "max_allocated_storage_gib" {
  description = "RDS grows the storage by itself up to here."
  type        = number
  default     = 200
}

variable "backup_window" {
  description = "Daily backup, UTC. 20:30 is 02:00 in India. Must not overlap the job of modules/backup."
  type        = string
  default     = "20:30-21:00"
}

variable "maintenance_window" {
  description = "Weekly maintenance, UTC. Saturday 21:15 is Sunday 02:45 in India."
  type        = string
  default     = "sat:21:15-sat:22:15"
}

variable "single_zone_accepted" {
  description = "Production in one zone, on the owner's recorded decision only (PADR-104: the starter for one business). Default false."
  type        = bool
  default     = false
}
