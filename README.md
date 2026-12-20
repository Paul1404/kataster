# Kataster FinOps

> Production runs on Vertex RKE2 via Fleet, with separate app and worker, PostgreSQL and Redis on Longhorn. The source image is published to GHCR after main CI and security scanning. Railway-specific configuration is historical.

![Quality](https://github.com/Paul1404/kataster/actions/workflows/quality.yml/badge.svg)
[![License: MIT](https://img.shields.io/badge/license-MIT-38b2ac)](LICENSE)

Kataster connects an infrastructure inventory with customer ownership, provider
costs, contracts, and billing. It is built for a small hosting operation: domains,
DNS, mail, hosts, containers, cloud projects, and certificates in one register.

Connectors discover and enrich resources. The operator can see who owns them,
what they cost, when their data was synchronized, and whether a customer is ready to
be invoiced. The interface is German. The name comes from the German land
register; `LFIO_` environment variables retain the former product's compatibility
prefix.

[MIT licensed](LICENSE). Public source, private deployments. This repository
contains no production inventory, customer database, or provider credentials.
See [the publication boundary](docs/publication.md).

## From infrastructure to an invoice

Vertex inventory reports describe a logical Kubernetes cluster, its Contabo
nodes and the workload controllers in each namespace. Container definitions
belong to controller templates. They provide no information about pod placement
or resource consumption. The Vertex page also shows Stalwart mailbox totals and
the B2 backup estimate.

Customer assignments apply to domains, mailboxes and SES tenants. Technical
inventory stays available for inspection without generating assignment tasks.
AWS costs can follow the services they support. Contabo and B2 remain shared
overhead unless an operator assigns an explicit share to a customer service.
Contract positions determine customer charges. Invoices preserve the lines and
recipient details as they were at creation.

The background worker synchronizes inventory and provider costs. The German operator
interface keeps inventory, source freshness, costs, and billing connected.
MCP offers scoped access to the same register, with read-only tokens by default.

## Local verification

A reproducible isolated demo uses fictional customers, example domains and
synthetic costs. See [the demo instructions](docs/demo.md). Never publish a
production inventory or real customer data in documentation captures.

## Stack

TanStack Start (Vite) + Router + Query + Form, Tailwind v4 + shadcn/ui, oRPC, better-auth, Drizzle ORM + PostgreSQL, BullMQ + Redis, Bun. Biome + Vitest. Deployed on Vertex RKE2 through Fleet.

## How it works

- **Active sources** are AWS and the managed inventory feed. Legacy connector code remains available for historical data.
- **Connections** hold encrypted credentials (AES-256-GCM). Configure an API key once, reference it from many assets.
- **Resources** are Configuration Items with lifecycle status, an audit trail and optional ownership. Retired objects retain their history.
- **Customers** are CRM records with contacts, billing fields, and contract positions. Cost is attributed per resource and compared with what each customer pays.
- A **worker** process runs scheduled checks via BullMQ and writes results to Postgres.

## Run locally

Requires Bun, a PostgreSQL database, and Redis.

```sh
bun install
cp .env.example .env        # fill in DATABASE_URL, REDIS_URL, secrets
bun run icons               # generate the favicon set
bun run db:migrate:prod     # apply the committed migrations
bun run dev                 # web app on http://localhost:3000
bun run worker              # background check worker (separate terminal)
```

Public registration is disabled. Provision a trusted operator from a terminal
using the same `DATABASE_URL`, with a password of 12 to 128 characters supplied
on stdin:

```sh
bash -c 'read -rsp "Operator password: " taskPassword; printf "%s" "$taskPassword"' \
  | bun run user:create --email=operator@example.com --name='Operator'
```

The command creates a new account transactionally and refuses to overwrite an
existing account. It never prints the password. Every provisioned operator can
access the entire register: this is a single-organization tool, not a customer
portal with tenant isolation. Provision accounts only for trusted operators.

## Environment

See `.env.example`. `LFIO_ENCRYPTION_KEY` must be a stable 32-byte base64 key. AWS and other API credentials are never set via env. They are configured in the app and stored encrypted.

## MCP endpoint

`POST /api/mcp` is a stateless MCP (Model Context Protocol) server for inventory, customers, margin, billing readiness, and incidents. Tokens are read-only by default. Write-scoped tokens can assign resource owners and change pricing or provider costs, with every write attempt recorded in the MCP audit log.

Generate a token in the app under **Settings → MCP access tokens** (shown once), then connect:

```sh
claude mcp add kataster --transport http https://<your-app>/api/mcp \
  --header "Authorization: Bearer <token>"
```

`LFIO_MCP_TOKEN` still works as an optional read-only env fallback. Set `LFIO_MCP_ENV_ACCESS=write` only when that token requires mutation tools. Tools: `overview`, `list_customers`, `list_resources`, `margin_summary`, `billing_readiness`, `customer_statements`, `list_contract_positions`, `list_incidents`, `assign_resource_owner`, `apply_owner_suggestions`, `upsert_contract_position`, `set_customer_price` (one-off adjustment), `upsert_provider_cost`.

## Deploy

Kataster runs on Vertex RKE2 through Fleet. Main-branch CI and security scanning
precede publication of the Docker image to GHCR; a verified digest is promoted
to the private Fleet configuration. The app and BullMQ worker run the same
image as separate workloads with their own start commands. PostgreSQL and Redis
use Longhorn-backed volumes.

The app runs `bun run server.ts`, with `bun run db:migrate:prod` in an init
container before startup. The worker runs `bun run src/worker/index.ts`.
`/api/health` checks application readiness. Runtime credentials are provisioned
outside Git; preserve existing database volumes and the encryption key during
upgrades. Railway configuration is historical and is not the production path.

## Tests

```sh
bun run test
```

For a complete source check, build first to generate the route tree, then run
`bun run lint`, `bun run typecheck`, `bun run test`, and `bunx drizzle-kit check`.
CI also builds the production Docker image and scans Git history for secrets.

## FinOps sources

The current host exporter reconciles Stalwart mailboxes, rootless GitOps
containers, Contabo costs and the B2 backup inventory. See
[host inventory](docs/host-inventory.md). Maps, uptime views, patch alerts and
monitoring notifications are retired. Historical records remain recoverable.

## AWS billing

Enable Cost Explorer and grant the connector `ce:GetCostAndUsage` for daily
spend. The optional [CloudFormation template](infrastructure/aws-registrar-billing.json)
grants an existing IAM user only `route53domains:ViewBilling`. Supply its user
name as `ConnectorUser`. Registry inventory provides domain expiry dates.

The Costs page shows provisional AWS expenditure, a full-month operating
estimate for margins, and a cash forecast. All use the configured USD to EUR
rate. The forecast needs three completed UTC days. It projects usage while
keeping booked registrar fees, credits and upfront charges in the cash total.
The operating estimate spreads registrations, transfers and renewals over
inferred coverage months. AWS billing records omit the purchased term, so
coverage is marked as estimated. Tax is estimated at the observed account
rate and remains shared overhead. DNS charges are divided across hosted
zones. Private and unmatched shares stay with the account, as do health
checks and KMS. Changing a cost estimate never changes contract prices or
issued invoices.

Enable inventory-based forecasting only when Route 53 checks use external
endpoint rates and all billed us-east-1 keys serve DNSSEC. The daily import
needs `route53:ListHealthChecks`, `route53:ListHostedZones` and
`route53:GetDNSSEC`. It counts each referenced KMS key once, so a detached
key that remains billable is outside this estimate. A failed inventory read
falls back to metered usage. The separate one-key estimate has no effect on
margins. After retiring SSM jobs, set the consumption start date to the first
full UTC day under the new schedule. Until three full days are available,
only reported SSM activity since the change enters the operating estimate.
