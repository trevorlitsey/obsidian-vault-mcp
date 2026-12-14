import { Octokit } from '@octokit/rest';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';

const ssm = new SSMClient({});

let cachedClientSecret: string | undefined;

export function clientId(): string {
  const v = process.env.GITHUB_OAUTH_CLIENT_ID;
  if (!v) throw new Error('Missing env var: GITHUB_OAUTH_CLIENT_ID');
  return v;
}

async function clientSecret(): Promise<string> {
  if (cachedClientSecret) return cachedClientSecret;
  const name = process.env.GITHUB_OAUTH_CLIENT_SECRET_PARAM;
  if (!name) throw new Error('Missing env var: GITHUB_OAUTH_CLIENT_SECRET_PARAM');
  const result = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  if (!result.Parameter?.Value) throw new Error(`SSM parameter ${name} has no value`);
  cachedClientSecret = result.Parameter.Value;
  return cachedClientSecret;
}

export function buildAuthorizeUrl(state: string, redirectUri: string, scope = 'repo'): string {
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', clientId());
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', state);
  return url.toString();
}

export interface GitHubTokens {
  access_token: string;
  refresh_token?: string;
  access_expires_at?: number;
  refresh_expires_at?: number;
}

export class ReconnectRequired extends Error {
  constructor() { super('GitHub authorization expired or was denied. Please reconnect this MCP server.'); }
}

async function requestTokens(params: Record<string, string>): Promise<GitHubTokens> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ client_id: clientId(), client_secret: await clientSecret(), ...params }),
  });
  const data = await res.json() as {
    access_token?: string; refresh_token?: string; expires_in?: number;
    refresh_token_expires_in?: number; error?: string;
  };
  if (['bad_refresh_token', 'invalid_grant', 'access_denied'].includes(data.error ?? '') && res.status < 500) {
    throw new ReconnectRequired();
  }
  if (!res.ok || data.error || !data.access_token ||
      (params.grant_type && !data.refresh_token)) {
    throw new Error('GitHub token service temporarily unavailable. Please retry.');
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: data.access_token, refresh_token: data.refresh_token,
    access_expires_at: data.expires_in ? now + data.expires_in : undefined,
    refresh_expires_at: data.refresh_token_expires_in ? now + data.refresh_token_expires_in : undefined,
  };
}

export function exchangeCodeForToken(code: string, redirectUri: string): Promise<GitHubTokens> {
  return requestTokens({ code, redirect_uri: redirectUri });
}

export function refreshGitHubToken(refresh_token: string): Promise<GitHubTokens> {
  return requestTokens({ grant_type: 'refresh_token', refresh_token });
}

export interface RepoChoice {
  full_name: string;
  owner: string;
  name: string;
  default_branch: string;
  private: boolean;
}

export async function listUserRepos(token: string): Promise<RepoChoice[]> {
  const octokit = new Octokit({ auth: token });
  const out: RepoChoice[] = [];

  const { data: instData } = await octokit.request('GET /user/installations', { per_page: 100 });
  for (const inst of instData.installations ?? []) {
    let page = 1;
    while (true) {
      const { data } = await octokit.request(
        'GET /user/installations/{installation_id}/repositories',
        { installation_id: inst.id, per_page: 100, page },
      );
      for (const r of data.repositories ?? []) {
        out.push({
          full_name: r.full_name,
          owner: r.owner.login,
          name: r.name,
          default_branch: r.default_branch ?? 'main',
          private: r.private,
        });
      }
      if ((data.repositories?.length ?? 0) < 100) break;
      page++;
    }
  }

  console.log(`listUserRepos: ${out.length} repos from ${instData.installations?.length ?? 0} installations`);
  return out;
}

export async function getRepoDefaultBranch(token: string, owner: string, name: string): Promise<string> {
  const octokit = new Octokit({ auth: token });
  const { data } = await octokit.repos.get({ owner, repo: name });
  return data.default_branch;
}

export async function verifyRepoAccess(token: string, owner: string, name: string): Promise<void> {
  const octokit = new Octokit({ auth: token });
  await octokit.repos.get({ owner, repo: name });
}

export function isGitHubAuthError(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  return status === 401 || (status === 403 && !(err as { response?: { headers?: Record<string, string> } }).response?.headers?.['retry-after'] && (err as { response?: { headers?: Record<string, string> } }).response?.headers?.['x-ratelimit-remaining'] !== '0');
}
