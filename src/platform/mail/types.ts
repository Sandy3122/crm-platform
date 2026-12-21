// The mail shapes of the one mail helper (PADR-071, 042, 094), apart from index.ts so a sender can implement them
// without importing the helper's index.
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
