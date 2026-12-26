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

variable "services_enabled" {
  description = "false: cluster, roles and task definitions only, so that the operator can fill the secrets and run the bootstrap and the migration. true: api, web and worker run."
  type        = bool
  default     = false
}

variable "image_digests" {
  description = "The images to run, each by its digest (sha256:...), never by a tag."
  type        = object({ app = string, web = string, ops = string })

  validation {
    condition     = alltrue([for d in values(var.image_digests) : can(regex("^sha256:[0-9a-f]{64}$", d))])
    error_message = "image_digests must be sha256: and 64 hexadecimal digits."
  }
}

variable "operator_image_digest" {
  description = "The ops image of the tasks a person starts (ops, bootstrap). Name it, so that a normal deployment (a new image_digests.ops, used by migrate) leaves those two alone; change it by hand before operator work on a new release. null: image_digests.ops."
  type        = string
  default     = null

  validation {
    condition     = var.operator_image_digest == null || can(regex("^sha256:[0-9a-f]{64}$", var.operator_image_digest))
    error_message = "operator_image_digest must be sha256: and 64 hexadecimal digits."
  }
}

variable "repository_urls" {
  description = "From the registry module: app, web, ops."
  type        = map(string)
}

variable "repository_arns" {
  description = "From the registry module: app, web, ops."
  type        = map(string)
}

variable "cpu_architecture" {
  type    = string
  default = "ARM64"

  validation {
    condition     = contains(["ARM64", "X86_64"], var.cpu_architecture)
    error_message = "cpu_architecture must be ARM64 or X86_64."
  }
}

variable "api_count" {
  description = "Copies of the API; the program divides its call limits by it (CRM_API_COPIES)."
  type        = number
  default     = 2

  validation {
    condition     = var.api_count >= (var.environment == "production" ? 2 : 1)
    error_message = "Production runs at least two copies of the API."
  }
}

variable "web_count" {
  type    = number
  default = 2

  validation {
    condition     = var.web_count >= (var.environment == "production" ? 2 : 1)
    error_message = "Production runs at least two copies of the web app."
  }
}

variable "secrets_revision" {
  description = "Change this text after a secret got a new value: tasks read secrets only when they start, so the services must start new ones."
  type        = string
  default     = "1"
}

# --- network, load balancer, logs ---

variable "private_subnet_ids" {
  type = list(string)

  validation {
    condition     = length(var.private_subnet_ids) >= (var.environment == "production" ? 2 : 1)
    error_message = "Production runs in at least two zones."
  }
}

variable "security_group_ids" {
  description = "From the network module."
  type        = object({ api = string, web = string, worker = string, ops = string })
}

variable "target_group_arns" {
  description = "From the edge module."
  type        = object({ api = string, web = string })
}

variable "log_group_names" {
  description = "From the observability module."
  type        = object({ api = string, web = string, worker = string, ops = string, migrate = string })
}

# --- what the program needs to know ---

variable "domain_name" {
  description = "The public host name of the staff app and the API, as in the edge module."
  type        = string
}

variable "deployment_id" {
  description = "CRM_DEPLOYMENT_ID: the tag on every secret and the first part of every file name. Choose once, never change; a recovery of production keeps it, a test copy gets its own."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9-]{0,62}$", var.deployment_id))
    error_message = "deployment_id must be letters, digits and dashes, at most 63."
  }
}

variable "operator_issuers" {
  description = "CRM_OPERATOR_ISSUERS: https addresses, comma-separated."
  type        = string

  validation {
    condition     = alltrue([for u in split(",", var.operator_issuers) : startswith(trimspace(u), "https://")])
    error_message = "operator_issuers must be https addresses."
  }
}

variable "service_token_key_id" {
  description = "CRM_SERVICE_TOKEN_SIGNING_KEY_KID: the name of the signing key (not the key)."
  type        = string
}

variable "signup_daily_cap" {
  description = "CRM_SIGNUP_DAILY_CAP. 0 keeps signup closed (runbook B10)."
  type        = number
  default     = 0
}

variable "extra_environment" {
  description = "Further settings for api, worker and ops that are no secret, for example CRM_META_APP_ID or CRM_GOOGLE_OAUTH_CLIENT_ID."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([for name in keys(var.extra_environment) :
      !can(regex("PASSWORD|SECRET$|_KEY$|VERIFY_TOKEN|KEY_PREVIOUS$|DATABASE_URL", name))
    ])
    error_message = "extra_environment names a secret. Secrets come from Secrets Manager (optional_secret_names)."
  }
}

# --- database ---

variable "database_address" {
  description = "The address AWS gave the database, not another name: its certificate is checked against it."
  type        = string
}

variable "database_port" {
  type    = number
  default = 5432
}

variable "database_name" {
  description = "CRM_DB_NAME. The bootstrap makes it."
  type        = string

  validation {
    condition     = can(regex("^[a-z_][a-z0-9_]{0,62}$", var.database_name))
    error_message = "database_name must be a-z, 0-9 and _."
  }
}

variable "master_secret_arn" {
  description = "From the database module: the secret RDS made for its master user. Only the bootstrap task reads it."
  type        = string
}

# --- secrets, keys, files, mail ---

variable "secret_arns" {
  description = "From the secrets module: the ARN of each entry, by the program's setting name. No value ever passes through here."
  type        = map(string)

  validation {
    condition     = alltrue([for a in values(var.secret_arns) : can(regex("^arn:aws[a-z-]*:secretsmanager:", a))])
    error_message = "secret_arns must hold ARNs of Secrets Manager, never a value."
  }
}

variable "optional_secret_names" {
  description = "Entries of secret_arns that are filled and wanted, for example CRM_META_APP_SECRET. A task does not start while one of its secrets is empty, so name one only after it has a value."
  type        = set(string)
  default     = []

  validation {
    condition = length(setsubtract(var.optional_secret_names, [
      "CRM_META_APP_SECRET", "CRM_META_VERIFY_TOKEN", "CRM_GOOGLE_OAUTH_CLIENT_SECRET", "CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS",
    ])) == 0
    error_message = "optional_secret_names holds a name that is not optional."
  }
}

variable "key_arns" {
  description = "From the keys module."
  type        = object({ secrets = string, files = string })
}

variable "bucket_name" {
  description = "From the files-bucket module."
  type        = string
}

variable "bucket_arn" {
  type = string
}

variable "smtp_secret_arn" {
  description = "From the mail module: JSON with username and password."
  type        = string
}

variable "smtp_host" {
  description = "From the mail module, or any other provider with TLS (PADR-094)."
  type        = string
}

variable "smtp_port" {
  type    = number
  default = 587

  validation {
    condition     = contains([465, 587], var.smtp_port)
    error_message = "smtp_port must be 587 (STARTTLS) or 465 (TLS from the start)."
  }
}

variable "sender_address" {
  description = "CRM_SMTP_FROM."
  type        = string
}
