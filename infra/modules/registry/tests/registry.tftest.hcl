mock_provider "aws" {}

variables {
  name_prefix          = "crm-np"
  environment          = "nonproduction"
  account_id           = "111111111111"
  kms_key_arn          = "arn:aws:kms:ap-south-1:111111111111:key/main"
  recovery_kms_key_arn = "arn:aws:kms:ap-south-2:111111111111:key/recovery"
}

run "a_tag_is_written_once_and_images_are_ours" {
  command = plan

  assert {
    condition     = toset(keys(aws_ecr_repository.main)) == toset(["app", "web", "ops"]) && toset(keys(aws_ecr_repository.recovery)) == toset(["app", "web", "ops"])
    error_message = "Three images, in both regions."
  }
  assert {
    condition     = alltrue([for r in concat(values(aws_ecr_repository.main), values(aws_ecr_repository.recovery)) : r.image_tag_mutability == "IMMUTABLE"])
    error_message = "A tag can be pointed at another image after the approval."
  }
  assert {
    condition     = alltrue([for r in values(aws_ecr_repository.main) : one(r.encryption_configuration).kms_key == var.kms_key_arn])
    error_message = "An image is not encrypted with our key."
  }
  assert {
    condition     = alltrue([for r in values(aws_ecr_repository.recovery) : r.region == "ap-south-2" && one(r.encryption_configuration).kms_key == var.recovery_kms_key_arn])
    error_message = "A copy is not in Hyderabad with our key there."
  }
}

run "copies_stay_in_this_account" {
  command = plan

  assert {
    condition     = one(one(one(aws_ecr_replication_configuration.this.replication_configuration).rule).destination).registry_id == "111111111111"
    error_message = "Images are copied to another account."
  }
}
