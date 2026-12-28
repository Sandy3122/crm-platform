// The console's client instance and its calls. One client: every screen goes through it.
import { createOpsClient } from '@ops/api/client';
import { stepUp } from '@ops/session/step-up';
import { type Me, session } from '@ops/session/store';

export const ops = createOpsClient({
  fetch: (input, init) => window.fetch(input, init),
  getCsrf: () => session.csrf(),
  setCsrf: (token) => session.setCsrf(token),
  onSessionEnded: () => {
    if (session.get()) session.clear('session_ended');
  },
  requestStepUp: () => stepUp.request(),
});

export type NextStep = 'totp_enrol' | 'totp';

export const auth = {
  start: () => ops.get<{ csrfToken: string }>('/auth/start'),
  requestCode: (email: string) => ops.post<Record<string, never>>('/auth/code-request', { email }),
  verifyCode: (email: string, code: string) =>
    ops.post<{ next: NextStep; csrfToken: string }>('/auth/code-verify', { email, code }),
  enrolStart: () => ops.post<{ otpauthUri: string; manualKey: string }>('/auth/totp/enrol/start'),
  enrolConfirm: (code: string) => ops.post<Me>('/auth/totp/enrol/confirm', { code }),
  verifyTotp: (code: string) => ops.post<Me>('/auth/totp/verify', { code }),
  stepUp: (code: string) => ops.post<{ stepUpValidUntil: string }>('/auth/step-up', { code }),
  signOut: () => ops.post<undefined>('/auth/sign-out'),
  me: () => ops.get<Me>('/me'),
};
