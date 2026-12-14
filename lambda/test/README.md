Run from the repository root after `npm ci --ignore-scripts` and
`npm ci --ignore-scripts --prefix lambda`:

```
node --test lambda/test/*.test.mjs
npm run build
./node_modules/.bin/tsc -p lambda/tsconfig.json --noEmit
```

Tests bundle the production modules with in-memory storage and GitHub replacements.
They never load AWS credentials or contact GitHub. Coverage includes shared credential
rotation across eight concurrent sessions, durable denial, transient failure/retry,
legacy/nonexpiring tokens, abandoned rotations, MCP refresh preservation after storage
and upstream failures, and client/vault/resource binding preservation.

New authorizations store one upstream credential referenced by picker, code, session,
and MCP refresh records. Strong reads and conditional version writes serialize upstream
rotation; MCP token pairs and consumption of their predecessor are transactional.
The existing table read/write grant covers these operations; no infrastructure changes
are needed. Legacy records have no recoverable upstream refresh token: they remain
usable while GitHub accepts them and require reconnect after denial.

GitHub and DynamoDB cannot participate in one transaction. A successful rotation's
persistence is retried with the same pair. If execution dies during rotation or cannot
persist it, an abandoned lock requires reconnect rather than risking reuse of a consumed
token. Network failures can also be ambiguous; MCP refresh remains available for retry,
but reconnect may ultimately be required if GitHub consumed the upstream token.

Credential retention starts at 40 minutes (picker plus authorization-code lifetime).
Successful MCP issuance atomically extends it to the new 30-day refresh deadline,
without shortening an older binding's retention. Known upstream refresh/access
lifetimes cap new extensions at the later expiry; nonexpiring access is bounded
by MCP retention. Rotation preserves retention and uses the same version CAS as
issuance. A concurrent rotation/issuance conflict returns a retryable response.
New binding records contain an empty legacy token field, keeping the actual token
pair solely in the shared credential record. DynamoDB TTL deletion is asynchronous;
application reads reject expired records immediately. Existing untouched records
without TTL require separate cleanup; this change does not scan or migrate data.
