import { credentialExpiry } from './credential-retention.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomBytes, createHash } from 'crypto';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const TABLE = requireEnv('TABLE_NAME');

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

export function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

export interface Stored {
  pk: string;
  expires_at?: number;
  [key: string]: unknown;
}

export async function putItem(item: Stored, ttlSeconds?: number): Promise<void> {
  if (ttlSeconds) item.expires_at = Math.floor(Date.now() / 1000) + ttlSeconds;
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
}

export async function getItem<T extends Stored = Stored>(pk: string): Promise<T | null> {
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk }, ConsistentRead: true }));
  if (!Item) return null;
  if (typeof Item.expires_at === 'number' && Item.expires_at * 1000 < Date.now()) return null;
  return Item as T;
}

export async function deleteItem(pk: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk } }));
}

// Record types stored in the single table, keyed by pk = "<TYPE>#<id>".

export interface ClientRecord extends Stored {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  created_at: number;
}

export interface AuthStateRecord extends Stored {
  state: string;
  client_id: string;
  client_redirect_uri: string;
  code_challenge: string;
  code_challenge_method: 'S256';
  resource?: string;
  client_state?: string;
}

export interface RepoPickerSessionRecord extends Stored {
  picker_id: string;
  client_id: string;
  client_redirect_uri: string;
  code_challenge: string;
  code_challenge_method: 'S256';
  resource?: string;
  client_state?: string;
  github_token: string;
  github_credential_id?: string;
}

export interface AuthCodeRecord extends Stored {
  code: string;
  client_id: string;
  client_redirect_uri: string;
  code_challenge: string;
  code_challenge_method: 'S256';
  resource?: string;
  github_token: string;
  github_credential_id?: string;
  repo_owner: string;
  repo_name: string;
  repo_branch: string;
}

export interface SessionRecord extends Stored {
  access_token: string;
  client_id: string;
  github_token: string;
  github_credential_id?: string;
  repo_owner: string;
  repo_name: string;
  repo_branch: string;
  resource?: string;
}

export interface RefreshRecord extends Stored {
  refresh_token: string;
  client_id: string;
  github_token: string;
  github_credential_id?: string;
  repo_owner: string;
  repo_name: string;
  repo_branch: string;
  resource?: string;
}

// Compare-and-swap protects rotating upstream credentials across Lambda instances.
export async function compareCredential(item: Stored, version?: number): Promise<boolean> {
  try {
    await ddb.send(new PutCommand({
      TableName: TABLE, Item: item,
      ConditionExpression: version === undefined ? 'attribute_not_exists(pk)' : '#v = :v',
      ...(version === undefined ? {} : {
        ExpressionAttributeNames: { '#v': 'version' },
        ExpressionAttributeValues: { ':v': version },
      }),
    }));
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

export async function rotateMcpTokens(session: SessionRecord, refresh: RefreshRecord, consumedPk?: string): Promise<void> {
  session.expires_at = Math.floor(Date.now() / 1000) + 3600;
  refresh.expires_at = Math.floor(Date.now() / 1000) + 30 * 86400;
  // Extend retention in the same transaction as issuance. Version CAS prevents
  // overwriting a rotation; locked credentials are retried by the caller later.
  const credential = session.github_credential_id
    ? await getItem<Stored & { version: number; access_token: string; access_expires_at?: number; refresh_expires_at?: number }>(`GITHUB#${session.github_credential_id}`)
    : null;
  if (session.github_credential_id && (!credential || credential.locked_until || credential.denied)) {
    throw new Error('GitHub credential unavailable. Please retry.');
  }
  const retained = credential ? {
    ...credential, version: credential.version + 1,
    expires_at: Math.max(credential.expires_at ?? 0, credentialExpiry(credential, refresh.expires_at)),
  } : null;
  await ddb.send(new TransactWriteCommand({ TransactItems: [
    ...(retained && credential ? [{ Put: { TableName: TABLE, Item: retained,
      ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' },
      ExpressionAttributeValues: { ':v': credential.version } } }] : []),
    { Put: { TableName: TABLE, Item: session } },
    { Put: { TableName: TABLE, Item: refresh } },
    ...(consumedPk ? [{ Delete: { TableName: TABLE, Key: { pk: consumedPk },
      ConditionExpression: 'attribute_exists(pk)' } }] : []),
  ] }));
}
