terraform {
  required_version = "~> 1.17.3"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.75.0"
    }
  }

  # bucket, kms_key_id and allowed_account_ids come from backend.hcl (git-ignored): terraform init -backend-config=backend.hcl
  backend "s3" {
    key          = "starter/terraform.tfstate"
    region       = "ap-south-1"
    encrypt      = true
    use_lockfile = true
  }
}

# A wrong sign-in stops here: the provider refuses every account but this one.
provider "aws" {
  region              = "ap-south-1"
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = { project = "crm", part = "starter", managed-by = "terraform" }
  }
}
