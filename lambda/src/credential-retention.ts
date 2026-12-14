import type { GitHubTokens } from './github-oauth.js';

// Cap retention only when both upstream lifetimes are known. A refresh token may
// expire before its still-valid access token; nonexpiring access must remain usable.
export function credentialExpiry(tokens: GitHubTokens, deadline: number): number {
  return tokens.access_expires_at && tokens.refresh_expires_at
    ? Math.min(deadline, Math.max(tokens.access_expires_at, tokens.refresh_expires_at))
    : deadline;
}

