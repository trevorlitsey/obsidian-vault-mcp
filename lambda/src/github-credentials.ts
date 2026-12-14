import { credentialExpiry } from './credential-retention.js';
import { compareCredential, getItem, randomToken, type Stored } from './storage.js';
import { refreshGitHubToken, ReconnectRequired, type GitHubTokens } from './github-oauth.js';

interface Credential extends Stored, GitHubTokens {
  version: number;
  locked_until?: number;
  denied?: boolean;
}

export async function saveCredential(tokens: GitHubTokens): Promise<string> {
  const id = randomToken();
  if (!await compareCredential({ pk: `GITHUB#${id}`, version: 0, ...tokens,
    expires_at: credentialExpiry(tokens, Math.floor(Date.now() / 1000) + 40 * 60) })) {
    throw new Error('Unable to save GitHub credential. Please retry.');
  }
  return id;
}

export async function githubAccess(binding: { github_token: string; github_credential_id?: string }): Promise<string> {
  // Legacy non-expiring OAuth tokens remain usable; denied legacy tokens require reconnect.
  if (!binding.github_credential_id) return binding.github_token;
  const pk = `GITHUB#${binding.github_credential_id}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const record = await getItem<Credential>(pk);
    if (!record || record.denied) throw new ReconnectRequired();
    const now = Math.floor(Date.now() / 1000);
    if (!record.access_expires_at || record.access_expires_at > now + 60) return record.access_token;
    if (!record.refresh_token || (record.refresh_expires_at && record.refresh_expires_at <= now)) {
      if (record.access_expires_at && record.access_expires_at > now) return record.access_token;
      throw new ReconnectRequired();
    }
    // Never take over an abandoned rotation: GitHub may already have consumed its token.
    if (record.locked_until && record.locked_until <= now) throw new ReconnectRequired();
    if (record.locked_until) {
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    const locked = { ...record, version: record.version + 1, locked_until: now + 60 };
    if (!await compareCredential(locked, record.version)) continue;
    let tokens: GitHubTokens;
    try {
      tokens = await refreshGitHubToken(record.refresh_token);
    } catch (err) {
      await compareCredential({ ...record, version: locked.version + 1,
        ...(err instanceof ReconnectRequired ? { denied: true } : {}) }, locked.version);
      throw err;
    }
    // Retry persistence with the same token pair, never rotate again after a successful response.
    const rotated = { pk, version: locked.version + 1, ...tokens, expires_at: record.expires_at ?? credentialExpiry(tokens, now + 30 * 86400) };
    for (let write = 0; ; write++) {
      try {
        if (!await compareCredential(rotated, locked.version)) {
          const current = await getItem<Credential>(pk);
          if (current && current.version === rotated.version) return current.access_token;
          throw new Error('GitHub credential changed. Please retry.');
        }
        return tokens.access_token;
      } catch (err) {
        if (write >= 2) throw new Error('Unable to save GitHub credential. Please retry.');
      }
    }
  }
  throw new Error('GitHub credential refresh in progress. Please retry.');
}
