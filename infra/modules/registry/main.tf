# The registry of the three images (M15-D4). A tag is written once: what was approved is what runs.
# The repositories in Hyderabad are made here and not by the replication: one that replication makes has AWS's own encryption and
# changeable tags (Amazon ECR User Guide, "Templates to control repositories created during ... replication").

locals {
  images = toset(["app", "web", "ops"])
  lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "images without a tag go after 14 days"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "the newest ${var.kept_images} stay"
        selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = var.kept_images }
        action       = { type = "expire" }
      },
    ]
  })
}

resource "aws_ecr_repository" "main" {
  for_each = local.images

  name                 = "${var.name_prefix}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  tags                 = var.tags

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn
  }
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "main" {
  for_each = local.images

  repository = aws_ecr_repository.main[each.key].name
  policy     = local.lifecycle_policy
}

resource "aws_ecr_repository" "recovery" {
  for_each = local.images

  region               = var.recovery_region
  name                 = "${var.name_prefix}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  tags                 = var.tags

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.recovery_kms_key_arn
  }
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "recovery" {
  for_each = local.images

  region     = var.recovery_region
  repository = aws_ecr_repository.recovery[each.key].name
  policy     = local.lifecycle_policy
}

# Only images pushed after this rule exists are copied.
resource "aws_ecr_replication_configuration" "this" {
  replication_configuration {
    rule {
      destination {
        region      = var.recovery_region
        registry_id = var.account_id
      }
      repository_filter {
        filter      = "${var.name_prefix}/"
        filter_type = "PREFIX_MATCH"
      }
    }
  }

  depends_on = [aws_ecr_repository.recovery]
}
