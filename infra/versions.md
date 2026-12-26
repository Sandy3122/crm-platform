# Fixed versions

One place says which versions we use; `check.sh` and every `versions.tf` repeat them. Change all of them in one pull request.

| What | Version | Where it was looked up (2026-12-26) |
|---|---|---|
| Terraform | 1.17.3 | checkpoint-api.hashicorp.com (`current_version`); image `hashicorp/terraform:1.17.3`, digest in `check.sh`, from Docker Hub |
| AWS provider | 6.75.0 (2026-12-03) | registry.terraform.io/providers/hashicorp/aws |
| Policy scan (Trivy) | 0.77.0 (2026-12-01) | github.com/aquasecurity/trivy/releases; image digest in `check.sh`, from Docker Hub |

In every module and environment:

```hcl
terraform {
  required_version = "~> 1.17.3"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75" # environments: "= 6.75.0"
    }
  }
}
```

- The environments name the exact provider and keep their `.terraform.lock.hcl` in Git (checksums for linux arm64, linux amd64 and
  darwin arm64). Modules have no lock file. After a version change: `sh infra/lock.sh`, then `sh infra/check.sh`.
- No other provider and no third-party module without a reason written here.
- A resource in Hyderabad: `region = var.recovery_region` on the resource (AWS provider 6), or a provider alias passed by the environment.
