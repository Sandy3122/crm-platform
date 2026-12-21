# Runbook: the mail sender (SMTP, PADR-094)

Every sign-in code, staff invite and second-factor notice is e-mailed through one SMTP account, set for the whole
deployment (not per tenant). Without a working sender nobody can sign in: the sign-in code never arrives. The API in
production refuses to start without the settings, and so does `npm run ops:reset-second-factor`.

## 1. Set up the sender (go-live, and when the provider changes)

Settings, in the API's environment (the password from the secret store once it exists, never in a file in git):

| Setting | What it holds |
|---|---|
| `CRM_SMTP_HOST` | the provider's SMTP host, for example `email-smtp.ap-south-1.amazonaws.com` for SES |
| `CRM_SMTP_PORT` | optional; default 587 |
| `CRM_SMTP_TLS` | optional; `starttls` (default, except on port 465) or `implicit` |
| `CRM_SMTP_USER` | the SMTP user name the provider gives you |
| `CRM_SMTP_PASSWORD` | the SMTP password (a secret) |
| `CRM_SMTP_FROM` | the sender address, one plain address such as `no-reply@mail.yourdomain.example` |

- The four without a default (HOST, USER, PASSWORD, FROM) are set together or not at all. A half-set group stops the
  start in every environment; the message names the settings, never a value.
- TLS is always required and the certificate is checked. Port 587 uses STARTTLS (the default). For TLS from the first
  byte use port 465, or SES's 2465 with `CRM_SMTP_TLS=implicit`. Port 25 is refused. A server that does not offer TLS
  is never used in plain text: every send fails instead.
- The From address must be one the provider lets you send from (verified in SES, an allowed sender elsewhere), or the
  provider refuses every mail.
- Gmail and Google Workspace accounts need an app password (with 2-Step Verification on); the normal account password
  is refused.
- In the provider's settings, turn OFF open tracking and click tracking. Click tracking rewrites links through the
  provider's own address, which would pass the invite link, token included, through a third party.

## 2. The sending domain: SPF, DKIM, DMARC

Before the first real clinic signs in, publish on the domain of `CRM_SMTP_FROM`:
- SPF: a TXT record that includes the provider (its documentation gives the exact value).
- DKIM: the keys the provider gives you (CNAME or TXT records), then turn DKIM signing on in the provider.
- DMARC: a TXT record at `_dmarc.<domain>`, starting with `p=none` and a report address, then tighten.

Without these the codes land in spam or are refused, and staff cannot sign in. Check with a test sign-in to an address
at a large mail provider and look at the message headers (`spf=pass`, `dkim=pass`, `dmarc=pass`).

## 3. Rotate the password

1. Create a new SMTP credential at the provider (keep the old one working).
2. Put the new password in the secret store and do a rolling restart of the API (and use it for ops tools).
3. Ask for a sign-in code once to check delivery.
4. Revoke the old credential at the provider.

The password is never logged and never in an error message; if it may have leaked anyway, rotate at once and revoke the
old one first (sign-in is down until the restart finishes).

## 4. Mail outage: codes do not arrive

Symptoms: staff report that the sign-in code never comes; the API log shows `identity.mail_failed` (sign-in codes) or
`second_factor.mail_failed` (second-factor notices) events, with an event code only (no address). Invite sends get
their own event code when invites are wired (M10-13a).

1. Check the rate of `identity.mail_failed` in the logs. A few are normal (a typo'd address at a real domain); many in a
   short time means the sender is down.
2. Check the provider's status page and your account (suspended, quota reached, credential revoked or expired).
3. If the password was changed or revoked, follow section 3.
4. If the provider is down for long, switch to another SMTP account: set the new `CRM_SMTP_*` values and do a rolling
   restart. Its From address must be allowed there and the domain's SPF/DKIM must include it (section 2).
5. Tell affected clinics that sign-in is delayed. A code is valid for 10 minutes; staff ask for a new one once mail
   works again. Sends are not retried or queued: nothing is sent later on its own.

Staff who are already signed in keep working during an outage; only new sign-ins and invites are blocked.
