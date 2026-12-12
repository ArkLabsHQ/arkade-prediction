# Operations runbook

Use test funds. The [earlier Mutinynet walkthrough](evidence/mutinynet-funded.txt) and
[preflight](evidence/mutinynet-preflight.txt) are historical. The current v3 runbook has local regtest evidence.

## Components

| Process | Image command | Volume | Port | Secrets |
|---|---|---|---|---|
| `app`: UI, API, SSE, single-writer keeper/importer/resolver | `node dist/server/main.js` | `apm-data:/data` (`/data/apm.sqlite`, `/data/backups/`) | 37400 public, 37401 private admin | optional issuer and LP mnemonics |
| `oracle`: attestor | `node dist/oracle/main.js` | `apm-oracle:/data` (`attestations.jsonl`) | 37410 (internal) | attestor key |
| `executor`: persistent contract delegation | upstream Executor | Postgres | 7080 public API, 7081 admin API | cosigner and sealing keys |

The app and attestor share an image. Independent attestors need separate infrastructure and operators.

## Local regtest (one command)

Requires Docker, Node >= 22.13 and pnpm 10.

```sh
git submodule update --init regtest
pnpm install
node scripts/regtest.mjs stack   # start arkd with its integrated signer, Esplora and Executor
node scripts/regtest.mjs up      # start the stack, app and attestor
node scripts/regtest.mjs demo    # start the services and run the funded demo
node scripts/regtest.mjs test    # typecheck, unit tests, fill-planner check, regtest e2e suite
node scripts/regtest.mjs down    # stops containers; volumes are kept
```

`stack` and `up` generate `.env.regtest` with regtest-only secrets on first run. Keep that file for restarts so the test wallets and Executor keys stay the same. If an earlier regtest setup already created it in this checkout, save the old file separately and generate a fresh one before switching to this stack. The new Compose project uses separate volumes.

| Service | Host URL |
|---|---|
| Prediction markets | http://127.0.0.1:41900 |
| Operator console | http://127.0.0.1:41901 |
| Arkade operator | http://127.0.0.1:41070 |
| Esplora API | http://127.0.0.1:41000/api |
| Executor API | http://127.0.0.1:41782 |
| Executor admin API | http://127.0.0.1:41783 |

Executor v0.0.8 uses arkd's integrated signer. The local Compose overlay starts Executor with restart enabled
and stores its delegation state in the isolated stack's Postgres. It binds the unauthenticated admin API to
loopback. Set `EXECUTOR_URL` and `EXECUTOR_ADMIN_URL` together for a shared deployment. Keep the admin API private
and give the app access to register templates and watches. Monitor the reported registrations and upcoming
VTXO expiries.

`up` funds the operator and liquidity wallets when the local demo faucet is enabled. Startup counts spendable test sats without assets that have over 15 minutes until batch expiry. If that balance falls below 250,000 sats, it tops up to 600,000 sats and checks the indexer again. The test-sat top-up is limited to startup.

Use `pnpm exec vitest run --config vitest.e2e.config.ts <file>` for opt-in suites. Set `LIVE_POLYMARKET=1`
for Polymarket metadata and Polygon reads, or `LIVE_SOURCES=1` for Kalshi, Manifold, Limitless and Opinion
replays. Those tests settle and redeem only on local regtest. Public APIs and RPCs are external dependencies.
Set `DOCKER_E2E=1` to test app recreation, backup and restore in a separate Compose project and volume.
Never run the stack's `clean --prune` on a shared Docker host.

The stack mines blocks only on demand. Until blocks advance the median time past a batch's expiry, arkd's sweeper
cannot reclaim the batch and its liquidity stays locked; after enough batches, new ones (renewals, note
redemptions) stall with `not enough liquidity` in the arkd log. The e2e suite mines 12 blocks before it starts;
on a long-lived stack run `node regtest/regtest.mjs mine 12 --env infra/regtest/stack.env` now and then.

## Build

```sh
docker build -t arkade-prediction:local .
pnpm run contracts:check
```

The build copies only `package.json`, the lockfile, `tsconfig.json`, Vite config, `index.html`,
`contracts/artifacts`, `contracts/legacy`, `packages` and `src`; `.dockerignore` keeps `.env*` and local data out of the context.
Pass secrets at runtime through the environment or `*_FILE`.

## Mutinynet preflight (read-only)

```sh
node --env-file=.env.mutinynet.example --import tsx scripts/preflight.ts
```

Checks the live operator identity and any explicitly configured legacy covenant signer, the exit delay, fees,
transaction limits, template sizes, Esplora, two Polygon `finalized` providers and the Polymarket Gamma API.
The command reports fees for review. A passing preflight confirms read-only checks and does not prove a funded
v3 spend on that network. Verify the advertised fee policy and the signer before activation.

## Deploy on Dokploy

For a fresh deployment on Mutinynet, the app defaults to Arkade's published operator and Esplora endpoints.
The app reads the integrated signer key from the operator. Set `ARK_SERVER_URL` and `ESPLORA_URL` to override
the endpoints, or `ARK_SIGNER_PUBKEY` to pin the operator. Keep `EMULATOR_URL` and `EMULATOR_PUBKEY` for an
existing deployment using a separate signer. The first start records the deployment's keys in the volume and
refuses to start if they later change.

### App with a local attestor

The UI, API and keeper share one container. Setting `ORACLE_SECRET_KEY` starts a loopback-only 1-of-1 attestor
for enabled source profiles. Executor runs separately when configured.

1. **Generate only the secrets your deployment needs.** The app issuer, app LP and local attestor each
   have a separate key.
   ```sh
   node --input-type=module -e "import {generateMnemonic} from '@scure/bip39'; import {wordlist} from '@scure/bip39/wordlists/english.js'; console.log(generateMnemonic(wordlist))"   # one mnemonic per wallet
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"   # ORACLE_SECRET_KEY
   ```
2. **Create an Application** from the repository, build type Dockerfile, default command.
3. **Environment.** Set `APM_NETWORK=mutinynet` and configure only the roles and sources you want. Use
   `.env.mutinynet.example` for reference. Custom creation and trading use participant wallets, so the app
   can run those paths with neither mnemonic. Configure `OPERATOR_MNEMONIC` for platform imports or automatic
   price-market activation and `LP_MNEMONIC` for app-managed liquidity. Leave automatic market activation disabled
   if there is no issuer wallet. Use either an embedded attestor or external attestors for imported markets.
   Supply both Executor URLs if using remote v3 renewal and expiry returns.
4. **Volume:** Advanced → Mounts, a named volume at `/data` (database, backups, attestor log).
5. **Domains:** public domain on container port `37400`. The operator console and `/api/admin` are on port
   `37401` with no authentication: give it a separate domain behind your edge access control, or none.
6. **Check** `GET /api/health/ready` after deployment. Inspect each configured component, including the
   Executor and attestor details.
7. **Fund the issuer and LP wallets you enabled** from the addresses in the private operator overview.
   The issuer locks `MARKET_BASE_SATS` (default 330) plus one seed set and needs sats for issuance carriers.
   The LP locks `LP_BOOTSTRAP_SETS × MARKET_UNIT_SATS` plus carriers, and with `LP_BID_SETS` set,
   `LP_BID_SETS × bid price` plus a 330-sat reserve per outcome. With `LP_MAX_SETS_PER_MARKET` above
   `LP_BOOTSTRAP_SETS`, the keeper refills a sold-out ask until the LP has minted that many sets on the market.
   The amount committed to that minted inventory is `LP_MAX_SETS_PER_MARKET × MARKET_UNIT_SATS`.

The keeper can redeem eligible holdings of these wallets after resolution. The base that remains in a
fully redeemed vault has no automatic withdrawal. The current v3 setup has no documented Dokploy deployment.

### Separate attestors (Dokploy Applications)

For attestors outside the app container (needed for k-of-n), one Application per process, all built from the same repository and `Dockerfile`:

- **app**: default command. Environment tab takes plain values (no `${VAR}` indirection). Advanced → Mounts:
  a named volume at `/data`, and file mounts at `/run/secrets/<name>` for the `*_FILE` secrets. Domain on
  container port `37400`. One replica: a second one only waits for the writer lease.
- **attestor** (one Application per attestor key): command override `node dist/oracle/main.js`, its own volume
  at `/data`, `ORACLE_SECRET_KEY_FILE`, `ORACLE_PORT=37410`, `APM_NETWORK`,
  `POLYGON_RPC_URLS`, `POLYMARKET_RESOLVERS` (and `POLYMARKET_CREATORS` / `POLYMARKET_NEGRISK_ORACLES` only to
  override their built-in defaults). No public domain needed; set the app's `ORACLE_URLS` to the
  attestors' internal addresses, `ORACLE_PUBKEYS` to their keys and `ORACLE_THRESHOLD` (2 with three attestors).

Dokploy applies an Application's command field as the container command (split on spaces) and attaches
Applications to `dokploy-network` unless "detach" is set; services are named by their App Name, so the attestor
is reachable as `http://<attestor App Name>:37410` (Swarm service DNS; not yet exercised on a live Dokploy host).

## Health and monitoring

- `GET /api/health/live`: process up (container healthcheck; never restarts the writer for a slow dependency).
- `GET /api/health/ready` reports database, arkd, attestor, writer lease and any configured legacy signer or
  Executor. HTTP readiness depends on the database and arkd. Inspect component details for degraded
  attestation, writer lease or Executor watches.
- `GET /api/admin/overview`: process metrics, import lag, markets waiting for the oracle, failed / in-flight /
  pending workflows, open liquidity, nearest VTXO expiries, wallet balances.
- Logs are JSON lines on stdout; configuration is logged with secrets redacted.

Investigate failed workflows, failed Executor watches, expiries within `RENEW_THRESHOLD_SECONDS` without confirmed
renewal and markets past close without a certificate. Executor can continue registered work during an app outage.
The keeper still registers new watches and expiry returns, handles matching and certificates, and triggers claims.

Each payout spends a single deposit. The same address accepts later purchases without a second registration.
Each pass checks the active addresses and up to 48 previously paid addresses in rotation. After a restart,
the writer reconciles interrupted payouts before recording them as complete. A temporary gap in the index
leaves the deposit eligible for retry.

A pending workflow fails after 8 attempts or a permanent error. Workflows the keeper plans from current state
(resolve, timeout, activate, renew, settle, match, cancel, auto-claim) are re-armed automatically after a cooldown that grows
from 2 minutes to an hour, keeping their recorded progress. LP liquidity workflows are not re-planned:
retry them with `POST /api/admin/workflows/<id>/retry`.

A market whose source resolves before its close shows `halted`: the app stops trading it, the keeper cancels the
LP's offers, and other makers see a notice to cancel theirs. LP offers always expire at the market's close.

## Backup and restore

```sh
curl -X POST https://<admin host>/api/admin/backup   # -> {"path":"/data/backups/apm-<time>.sqlite"}
```

`VACUUM INTO` writes a consistent snapshot while the server runs. Copy it off the host (`docker cp`) or use
Dokploy volume backups (named volumes only). Restore:

```sh
docker compose stop app
docker run --rm -v <project>_apm-data:/data --entrypoint sh arkade-prediction:local \
  -c "cp /data/backups/<file>.sqlite /data/apm.sqlite && rm -f /data/apm.sqlite-wal /data/apm.sqlite-shm"
docker compose start app
```

After restart the keeper re-reads offers and vaults from the indexer, so fills and vault balances that happened
after the backup are reconciled (tested: `docker-redeploy.test.ts`). Anything first recorded after the backup is
not rediscovered:

- Custom markets, offers and claim boxes registered after the backup: their creators or makers must register them
  again through the API (`POST /api/markets`, `/api/offers`, `/api/boxes`).
- The app cannot rediscover an imported market activated after the backup. It may import the source again
  with new asset IDs. Check the original vault's indexed expiry and Executor watch before resuming imports.

Back up Executor's database and service keys separately. An app backup does not restore Executor state.

Restore is therefore for database corruption, not a routine rollback. Take a backup after activations and before
upgrades, and restore the newest one.

## Upgrades

Deploy a new image on the same volume. Migrations run forward at startup; downgrades are not supported
(restore a backup instead). `stop_grace_period: 30s` lets the keeper finish its tick and release the writer
lease; a second instance on the same volume waits for the lease instead of writing. The holder renews the lease
every 5 s on its own timer, so a long keeper tick does not let a second instance take over.

Keep the app database, Executor database and Executor keys together when replacing services. Preserve the signer
configuration of funded markets. The 330-sat default applies to new v3 vaults. Earlier funded markets keep their
bound terms. The recovery path can identify older v1/v2 activations funded with the historical 1,000-sat base.
Moving from a separate covenant signer to the integrated signer changes the key committed by new contracts.
Keep the existing deployment and signer available until its live positions settle and withdrawals finish.

## Changing network, signer or attestor

Covenant scripts commit to signer and attestor identities. Legacy scripts also commit to their separate
covenant signer. The server refuses to start when the volume's recorded network or signer identity differs.

1. Set `POLYMARKET_ENABLED=false` and stop admitting custom markets.
2. Let open markets resolve or time out, and let holders redeem; makers cancel offers.
3. Start a new deployment (`APM_DEPLOYMENT_ID`, new volume) against the new endpoints.

Attestors: `ORACLE_PUBKEYS` (1 to 3 keys) and `ORACLE_THRESHOLD` are committed into each imported market at
activation; `ORACLE_URLS` (plus `ORACLE_URL`) lists where the resolver asks for certificates. Run each attestor on
separate infrastructure; `compose.attestors.yaml` adds two local ones for testing. Key rotation for live markets is
not implemented: each market keeps the set current at its activation, so keep those attestors reachable until it
resolves.

## Limits

| Limit | Value | Where |
|---|---|---|
| Writers | one process per volume (lease) | `src/server/lease.ts` |
| Store | SQLite on a local volume | `src/server/db.ts` |
| Per-market write rate | ~1.7 tx/s on the test host | `docs/performance.md` |
| Covenant VTXOs per local renewal workflow | 32 | `src/server/keeper.ts` |
| Imported markets | `IMPORT_MAX_ACTIVE` | `src/server/importer.ts` |
| Collateral per market | `MARKET_CAP_SETS` complete sets (enforced on-contract) | `contracts/src/market_vault.ark` |

Migration path beyond one host: Postgres store with leader election for the writer; API-only replicas
(`WORKERS=none`); per-market sharding of the keeper.
