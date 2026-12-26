# The mail sender (M15-D8, PADR-094): the domain in Amazon SES and an SMTP user that can only send, only as our one sender.
#
# The SMTP password is made from an access key. Terraform would keep that key in its state, so it makes none: it makes the user
# and an EMPTY secret. The operator makes the key, turns it into the SMTP password (AWS page "Obtaining Amazon SES SMTP
# credentials"), stores {"username":"<access key id>","password":"<smtp password>"} in the secret and forgets the key.
# To change it: a second key, the new value in the secret, new tasks (services: secrets_revision), then delete the old key.

data "aws_region" "current" {}

resource "aws_sesv2_configuration_set" "this" {
  configuration_set_name = "${var.name_prefix}-mail"

  delivery_options {
    # no TLS at the other side: not delivered. Sign-in codes never travel in the clear.
    tls_policy = "REQUIRE"
  }

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }

  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }

  tags = var.tags
}

# The configuration set is the domain's default, so mail over SMTP uses it without a header.
resource "aws_sesv2_email_identity" "this" {
  email_identity         = var.mail_domain
  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }

  tags = var.tags
}

resource "aws_sesv2_email_identity_mail_from_attributes" "this" {
  email_identity         = aws_sesv2_email_identity.this.email_identity
  mail_from_domain       = "bounce.${var.mail_domain}"
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_iam_group" "smtp" {
  name = "${var.name_prefix}-smtp"
}

resource "aws_iam_group_policy" "smtp" {
  name  = "send-as-our-sender"
  group = aws_iam_group.smtp.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "ses:SendRawEmail"
      Resource  = [aws_sesv2_email_identity.this.arn, aws_sesv2_configuration_set.this.arn]
      Condition = { StringEquals = { "ses:FromAddress" = var.sender_address } }
    }]
  })
}

resource "aws_iam_user" "smtp" {
  name = "${var.name_prefix}-smtp"
  tags = var.tags
}

resource "aws_iam_user_group_membership" "smtp" {
  user   = aws_iam_user.smtp.name
  groups = [aws_iam_group.smtp.name]
}

resource "aws_secretsmanager_secret" "smtp" {
  name                    = "${var.name_prefix}/smtp"
  description             = "SMTP user of the mail sender: JSON with username and password. Filled by the operator."
  kms_key_id              = var.key_arns.secrets
  recovery_window_in_days = 30
  tags                    = var.tags

  lifecycle {
    prevent_destroy = true
  }
}
