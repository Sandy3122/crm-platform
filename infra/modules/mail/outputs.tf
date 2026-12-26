output "dns_records" {
  description = "For the DNS of mail_domain."
  value = concat(
    [for i in range(3) : {
      type  = "CNAME"
      name  = "${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[i]}._domainkey.${var.mail_domain}"
      value = "${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[i]}.dkim.amazonses.com"
    }],
    [
      {
        type  = "MX"
        name  = "bounce.${var.mail_domain}"
        value = "10 feedback-smtp.${data.aws_region.current.region}.amazonses.com"
      },
      {
        type  = "TXT"
        name  = "bounce.${var.mail_domain}"
        value = "v=spf1 include:amazonses.com ~all"
      },
      {
        type  = "TXT"
        name  = "_dmarc.${var.mail_domain}"
        value = "v=DMARC1; p=${var.dmarc_policy};"
      },
    ],
  )
}

output "configuration_set_name" {
  value = aws_sesv2_configuration_set.this.configuration_set_name
}

output "smtp_secret_arn" {
  description = "Empty until the operator fills it: JSON with username and password."
  value       = aws_secretsmanager_secret.smtp.arn
}

output "smtp_host" {
  value = "email-smtp.${data.aws_region.current.region}.amazonaws.com"
}

output "smtp_user_name" {
  description = "The IAM user the operator makes the access key for."
  value       = aws_iam_user.smtp.name
}
