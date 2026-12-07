/**
 * "Passwort vergessen": Supabase e-mails a one-time recovery link. Verifying it yields a session whose
 * access token records an e-mail one-time code ("otp"; newer Auth versions may say "recovery").
 * Only such a fresh session may set a new password without knowing the current one.
 */
export const RECOVERY_WINDOW_SECONDS = 15 * 60;

type AuthenticationMethod = { method?: unknown; timestamp?: unknown };

function authenticationMethods(token: string): AuthenticationMethod[] {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return Array.isArray(claims?.amr) ? claims.amr : [];
  } catch {
    return [];
  }
}

/** Call only with a token the Auth server has already verified (the backend session check does this). */
export function recoveryWindowOpen(token: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  return authenticationMethods(token).some(entry =>
    (entry.method === 'otp' || entry.method === 'recovery') &&
    typeof entry.timestamp === 'number' &&
    entry.timestamp <= nowSeconds + 60 &&
    nowSeconds - entry.timestamp <= RECOVERY_WINDOW_SECONDS);
}

export function validNewPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128;
}
