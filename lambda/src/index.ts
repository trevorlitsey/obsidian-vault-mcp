import { githubAccess } from './github-credentials.js';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { callTool, TOOLS, type VaultContext } from './mcp-tools.js';
import { isGitHubAuthError, ReconnectRequired } from './github-oauth.js';
import {
  oauthProtectedResource,
  oauthAuthorizationServer,
  register,
  authorize,
  callback,
  selectRepo,
  token,
  loadSession,
  setSelfBaseUrl,
} from './oauth-handlers.js';

const SERVER_INFO = { name: 'obsidian-vault-mcp', version: '0.2.0' };

const SERVER_INSTRUCTIONS = `This server exposes a GitHub-backed Obsidian vault. Markdown notes \
live alongside images and other binary files in the same repo.

IMAGE HANDLING — this is important:

- Always save images as SEPARATE binary files in the vault. Never embed base64 image data inline \
  inside a markdown file.
- To attach a photo or screenshot to a note: (1) call write_file with the image bytes (encoding="base64", \
  path like "attachments/<descriptive-name>.<ext>"); (2) reference it from the markdown note using \
  Obsidian wikilink syntax: ![[<descriptive-name>.<ext>]] — or standard markdown ![alt](attachments/<file>) \
  if you prefer. The user's Obsidian app will render the image when they open the note.
- One write_file call per image; one more write_file call to create or update the markdown note that \
  references it. Pick a sensible attachments folder (default to "attachments/" unless the user has \
  a different convention visible in the vault).
- When reading files, image files come back as MCP image content automatically — you can view them \
  directly.

The request payload limit is ~10MB, so for very large originals (multi-MP phone photos), tell the \
user to share a smaller copy or downscale it yourself before encoding.

If a tool call to write_file with encoding="base64" fails with a size or payload error, the image is \
too large to upload — ask the user for a smaller version rather than retrying.`;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): APIGatewayProxyResultV2 {
  return {
    statusCode: status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders },
    body: JSON.stringify(body),
  };
}

function unauthorized(baseUrl: string): APIGatewayProxyResultV2 {
  const resourceMetadata = `${baseUrl}/.well-known/oauth-protected-resource`;
  return {
    statusCode: 401,
    headers: {
      'www-authenticate': `Bearer resource_metadata="${resourceMetadata}"`,
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
    body: JSON.stringify({ error: 'invalid_token' }),
  };
}

async function handleMcp(event: APIGatewayProxyEventV2, baseUrl: string): Promise<APIGatewayProxyResultV2> {
  const auth = event.headers?.authorization || event.headers?.Authorization;
  if (!auth || !auth.startsWith('Bearer ')) return unauthorized(baseUrl);
  const accessToken = auth.slice('Bearer '.length).trim();
  const session = await loadSession(accessToken);
  if (!session) return unauthorized(baseUrl);

  if (event.requestContext.http.method === 'GET') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  if (!event.body) return jsonResponse(400, { error: 'Missing body' });
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(event.body);
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON' });
  }

  const { id, method, params = {} } = req;
  const ctx: VaultContext = {
    token: session.github_token,
    owner: session.repo_owner,
    repo: session.repo_name,
    branch: session.repo_branch,
  };

  try {
    switch (method) {
      case 'initialize':
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS,
          },
        });
      case 'tools/list':
        return jsonResponse(200, { jsonrpc: '2.0', id, result: { tools: TOOLS } });
      case 'tools/call': {
        const toolName = params.name as string;
        const toolArgs = (params.arguments as Record<string, unknown>) || {};
        ctx.token = await githubAccess(session);
        const content = await callTool(toolName, toolArgs, ctx);
        return jsonResponse(200, { jsonrpc: '2.0', id, result: { content } });
      }
      case 'notifications/initialized':
        return { statusCode: 204, body: '' };
      default:
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
    }
  } catch (err) {
    if (err instanceof ReconnectRequired || isGitHubAuthError(err)) {
      return jsonResponse(200, {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32001,
          message: 'GitHub authorization for the selected vault repo is no longer valid. Please reconnect this MCP server.',
        },
      });
    }
    return jsonResponse(200, { jsonrpc: '2.0', id, error: { code: -32000, message: 'Vault request failed. Please retry.' } });
  }
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/\/+$/, '') || '/';
  const baseUrl = `https://${event.requestContext.domainName}`;
  setSelfBaseUrl(baseUrl);

  try {
    if (path === '/.well-known/oauth-protected-resource' && method === 'GET') {
      return oauthProtectedResource();
    }
    if (path === '/.well-known/oauth-authorization-server' && method === 'GET') {
      return oauthAuthorizationServer();
    }
    if (path === '/register' && method === 'POST') {
      return await register(event);
    }
    if (path === '/authorize' && method === 'GET') {
      return await authorize(event);
    }
    if (path === '/callback' && method === 'GET') {
      return await callback(event);
    }
    if (path === '/select-repo' && method === 'POST') {
      return await selectRepo(event);
    }
    if (path === '/token' && method === 'POST') {
      return await token(event);
    }
    if (path === '/mcp' || path === '/') {
      return await handleMcp(event, baseUrl);
    }
    return { statusCode: 404, body: 'Not Found' };
  } catch (err) {
    console.error('Unhandled request failure');
    return jsonResponse(500, { error: 'internal_error' });
  }
};
