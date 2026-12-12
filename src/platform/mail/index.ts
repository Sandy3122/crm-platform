// The one mail helper (PADR-071, 042): everything the platform sends by e-mail goes through a Mailer.
// A login mail holds a code and the product name only, never patient or tenant data. The SES sender
// (ap-south-1) is added with the first deployment; tests use an in-memory outbox with synthetic addresses.
export interface LoginCodeMail {
  to: string;
  code: string;
}

/** A staff invite holds the product name and a single-use link; the token is in the link's fragment. */
export interface InviteMail {
  to: string;
  link: string;
}

/**
 * M10-04 (PADR-091 point 4): a security notice that a second factor of the person's account changed. It holds the product
 * name and what changed only: never a secret, a code, a tenant or who did it.
 */
export interface SecondFactorChangedMail {
  to: string;
  change: 'enrolled' | 'removed' | 'reset_by_operator';
}

export interface Mailer {
  sendLoginCode(mail: LoginCodeMail): Promise<void>;
  sendInvite(mail: InviteMail): Promise<void>;
  /** The security notice for a changed second factor; a failed send is an event code, never an address. */
  sendSecondFactorChanged(mail: SecondFactorChangedMail): Promise<void>;
}

/** Used until a real sender is configured: failing loudly beats silently never sending a code. */
export const unconfiguredMailer: Mailer = {
  sendLoginCode: () => Promise.reject(new Error('no mail sender configured')),
  sendInvite: () => Promise.reject(new Error('no mail sender configured')),
  sendSecondFactorChanged: () => Promise.reject(new Error('no mail sender configured')),
};
