<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## PostgreSQL foundation

The backend has a PostgreSQL/Drizzle schema and migration workflow. Configure
`POSTGRES_PASSWORD` and the matching `DATABASE_URL` in `.env`, then start the local
PostgreSQL container (container and database name: `PT`, app user: `pterp`):

```bash
docker compose up -d
npm run db:migrate
npm run db:check
```

The Compose setup binds PostgreSQL to localhost port `5433` (container port `5432`) to
avoid conflicts with a host-installed PostgreSQL service, and stores its data in the
persistent `pt-postgres-data` Docker volume. Use a unique local development password;
`.env` is git-ignored. Generate a migration with `npm run db:generate` after changing
the schema. Stop the container with `docker compose down`; the volume remains intact.

`npm run db:studio` opens Drizzle Studio for local development. The schema currently
establishes identity profiles, scoped role grants, unit memberships, associate
authorisations, officer delegations, login activity, and revocable sessions. Migrate
the current JSON authentication profiles after applying the schema migration:

```bash
npm run db:migrate
npm run db:migrate:auth-profiles
```

Generate a key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`
and set it as `PTERP_PAN_ENCRYPTION_KEY` before importing.

The importer requires `PTERP_PAN_ENCRYPTION_KEY`, a base64-encoded random 32-byte key,
to encrypt the legacy unit PANs referenced by memberships and authorisations. It
imports usernames/profile details and role/scope relationships, but **never imports
legacy plaintext passwords**. Existing profiles are `INVITED` and require credential
reset/provisioning before activation. Keep this key in a secret manager and back it
up securely; losing it makes the imported PAN ciphertext unrecoverable. The importer
is idempotent and reports counts only.

Production session validation uses hashed bearer tokens in `auth_sessions` and checks
the user's active role grant, unit membership, associate authorisations, and officer
delegations in PostgreSQL on each request. Sessions expire after 12 hours and
`POST /auth/logout` revokes the current persisted session. Production requires
`DATABASE_URL`, `PTERP_SESSION_SECRET` (at least 32 bytes), and the PAN encryption
key for profile import. Passwords are stored as Node `scrypt` hashes; invalid
passwords are recorded in PostgreSQL and cause a 15-minute lockout after five
failures. OTP challenges retain only the provider's opaque reference, expire within
ten minutes, are single-use, and stop accepting guesses after five failed attempts.

Production OTP delivery/verification is an injected `OtpProvider` boundary. The
default `UnconfiguredOtpProvider` fails closed; deployment must supply a real provider
adapter through the `AUTH_OTP_PROVIDER` Nest token before production logins can
complete. There is intentionally no environment-stored provider credential and no
local/fixed OTP fallback in production. Fixed `123456` OTPs are limited to explicitly
enabled non-production demo authentication.

Imported user accounts remain invited and passwordless until a trusted account
provisioning/password-reset process writes an encoded scrypt hash and activates the
account. The importer is not automatically run by the application or migration.

Authentication, employee/payroll, registration/certificate, PT rule-version, GIDC
master, audit, unit-ledger, and business workflow records are persisted in PostgreSQL.
Production services require these persistence providers and do not fall back to JSON.
`StorageService` remains for local development and tests.

### Account provisioning and activation

After a trusted administrator has verified an account and its role/scope, a
`SYSTEM_ADMIN` can request a one-time credential setup token with
`POST /auth/users/:userId/credential-setup`. The raw token is returned once to the
administrator for secure out-of-band delivery; it is never emailed by this service or
stored in the database. The invited user submits it to `POST /auth/activate-account`
with a new password. Tokens expire after one hour, are stored only as SHA-256 hashes,
and issuing a replacement invalidates earlier unused tokens. Successful activation
sets the account active, resets lockout state, and revokes existing sessions.

Passwords must be 12-128 characters and contain lower-case, upper-case, numeric, and
special characters. Do not send setup tokens in chat, logs, tickets, or URLs. A
production account workflow still needs a secure verified delivery process and
operator controls before use with real accounts.

To establish the first global administrator after migrations and any legacy imports,
run `npm run db:bootstrap-admin` with `DATABASE_URL` and temporary
`PTERP_BOOTSTRAP_ADMIN_USERNAME`, `PTERP_BOOTSTRAP_ADMIN_PASSWORD`,
`PTERP_BOOTSTRAP_ADMIN_FULL_NAME`, `PTERP_BOOTSTRAP_ADMIN_EMAIL`, and
`PTERP_BOOTSTRAP_ADMIN_MOBILE` settings. It activates a matching imported invited
System Admin only when the email and active global role grant match, or creates a new
administrator when that username does not exist. It refuses to run if an active global
administrator already exists. Supply these settings securely for the one-time command
and remove them immediately afterward.

### Employee and payroll PostgreSQL slice

Employee master and monthly payroll are stored in the relational `employee_records`,
`employee_history`, and `monthly_pays` tables. PAN values are encrypted with
AES-256-GCM; an HMAC fingerprint supports duplicate detection without storing plaintext
PAN. Configure and securely back up `PTERP_PAN_ENCRYPTION_KEY` before starting these
flows or importing legacy employee records.

After applying migrations, the explicit/idempotent employee backfill can be run with
`npm run db:migrate:employee-payroll`. It imports employee history and monthly payroll
from `data/pterp-db.json` in one PostgreSQL transaction, reports counts only, and never
imports user passwords. Do not delete the source JSON or change the encryption key
until the migrated data has been verified and backed up.

The importer remains an optional one-time backfill for deployments with legacy JSON
data; it is not used by production request handling.

### Registration and certificate PostgreSQL slice

Registration applications and certificates are stored in `registration_applications`
and `certificates`. PANs and bank-account values are encrypted with AES-256-GCM;
PAN duplicate checks use a keyed HMAC fingerprint. Apply migrations first, then run
`npm run db:migrate:registrations` to import the existing rows from
`data/pterp-db.json`. The importer is transactional and idempotent, sanitizes certificate
summaries, and never modifies or deletes the JSON source. Keep the existing encryption
key available for reads and securely back it up.

Registration applications and certificates use PostgreSQL at runtime. The importer
remains available to preserve existing JSON-backed records.

### Versioned PT rule workflow

Rule versions are stored in the `rule_versions` PostgreSQL table, including their
effective dates, approval metadata, and complete calculation configuration. Runtime
calculations and public active-rule lookup select approved versions from PostgreSQL
when the repository is registered. Rule proposals validate their effective date,
required change note, numeric ranges, and overlapping slabs. Approval uses a
transaction and row locks, enforces maker-checker, and closes effective-date ranges
without overlapping adjacent versions.

After applying migrations, import the current rules with
`npm run db:migrate:rules`. The importer is idempotent and preserves the JSON source.
Verify the version list and calculation results in PostgreSQL before removing any
legacy data.

### GIDC masters, audit chain, and PT credit ledger

The `gidc_estates`, `gidc_jurisdictions`, and `gidc_unit_masters` tables provide
PostgreSQL-backed master reads/writes for the migrated runtime paths. Unit PANs are
encrypted and duplicate detection uses a keyed fingerprint. The `audit_log_entries`
table stores the hash-chained audit trail; PostgreSQL blocks update, delete, and truncate
operations on these rows. The `unit_ledger_entries` table stores immutable credit,
debit, opening-balance, and adjustment entries with per-unit serialized posting,
idempotent references, and an overdraft check.

After applying migrations, run `npm run db:migrate:gidc-masters-audit` to perform the
idempotent legacy master, opening-balance, and audit-chain backfill. The importer
validates the source audit chain before inserting, encrypts PAN values, and reports
counts only. Verify the imported data and audit chain before retiring the legacy source.
Database integration tests cover encrypted master reads, chain verification, ledger
idempotency, and overdraft prevention when `TEST_DATABASE_URL` is configured.

These are foundational slices, not a complete finance or audit control system. The
ledger now supplies credit balances for return preparation, posts applied credit when a
return is filed, and receives carry-forward refund credits using idempotent claim
references. These domain workflow records and cross-domain transitions are not yet
persisted atomically with the ledger. Treasury reconciliation is not implemented.

### Remaining workflow record persistence

The `workflow_records` table now stores returns, challans, payment exceptions, demands,
scrutiny cases, refund claims, appeals, defaulters, document-vault metadata,
notifications, templates, workflow SLAs, and helpdesk tickets. Its entity, unit,
jurisdiction, and status columns support scoped indexed access; the complete typed
domain record is retained as JSONB. PAN fields nested in return employee breakdowns
and other workflow payloads are encrypted with the same stable
`PTERP_PAN_ENCRYPTION_KEY` before persistence and decrypted only by the repository.
Return filing, payment/demand processing, compliance, operations, reports, and
surrender preconditions use PostgreSQL when the repository is registered.

Apply migrations, then run `npm run db:migrate:workflows` to perform the transactional,
idempotent backfill from `data/pterp-db.json`. It preserves the JSON source and reports
only inserted record counts. Backfill does not merge later edits from JSON into an
already-imported record. Verify row counts and workflow behavior before archiving that
source. Document metadata is stored in PostgreSQL; PDF bytes are stored on the
configured private volume, scanned through ClamAV in production, and served through
unit/jurisdiction-authorized download endpoints.

`StorageService` remains wired for local development and tests; production services
require their PostgreSQL providers and do not fall back to it. The workflow envelope is
intentionally transitional: its payloads are JSONB rather than fully normalized child
tables, and multi-record business transitions are not yet uniformly atomic. Dedicated
database integration tests require a separate
`TEST_DATABASE_URL`; do not point them at a production database. Production OTP delivery,
e-sign, and treasury reconciliation still require external integrations. Simulated PT
payments are available only in test/development or explicitly enabled staging.

### Monthly PT employee statement upload

Units and authorized Accounts Officers can upload a monthly employee worksheet as a
UTF-8 CSV from the Payments workspace. Export the employee sheet (not the workbook's
title sheet) with at least `Name` (or `Employee Name`) and `PT` (or `PT Amount` /
`Professional Tax Amount`). Header matching ignores case, spacing, punctuation, and a
UTF-8 BOM. `Sr. No.`, `Designation`, `Payable days`, and `Wages` are optional; when
provided, wages are validated and totaled. PT is imported from the file and summed; it
is not recalculated from wages. The UI previews each employee and reports invalid rows
before confirmation. Confirmed employee/PT rows and statement totals are persisted.
`.xlsx` uploads are not supported. Uploads are limited to 5 MB and 5,000 employees.

The uploader must select an existing active registered unit, enter the unit name shown
in the source report, and select the PT month (`YYYY-MM`). The name must match the
registered unit. This workflow does not create or register units from employee files.
Each unit may have one statement per month; re-uploading the identical file is
idempotent, while a different file for that unit/month is rejected. After import, an
authorized unit or Accounts Officer can pay selected employees or all unpaid employees
using the simulated UPI, card, or net-banking gateway. Payment confirmation is
idempotent, and successful payments produce a unit-scoped sequential receipt number.
The receipt can be viewed, printed, or downloaded as a PDF. No money is transferred and
the receipt is not an official government payment receipt. The repository does not
include the referenced sample CSV or receipt PDF, so the parser accepts the documented
header aliases and the receipt uses the application's own print-ready layout.

Before deploying this feature, apply the database migrations with `npm run db:migrate`
so `PT_STATEMENT` workflow records and the per-unit/month uniqueness constraint exist.
No live database migration or sample employee data is run automatically.

### PostgreSQL operations baseline

Use separate migration-owner and application roles; never run the production service as
`postgres`. The migration role owns schema changes. The runtime role should have only
`CONNECT`, schema/type `USAGE`, and required DML on approved tables/sequences—do not
grant `SUPERUSER`, `CREATEDB`, `CREATEROLE`, or schema `CREATE` to the runtime role.
Store each credential in the deployment secret manager and use TLS when connecting to a
remote PostgreSQL server.

Before any real-data deployment, establish encrypted off-host backups, retention,
restore drills, connection/pool limits, migration approval/rollback procedures, health
monitoring, and an incident runbook. A backup is not verified until a restore has been
tested against a separate database. Example operator commands (run in the deployment
environment with credentials supplied by its secret manager):

```powershell
pg_dump --format=custom --no-owner --file=pterp-backup.dump "$env:DATABASE_URL"
pg_restore --list pterp-backup.dump
```

Production request handling is PostgreSQL-backed, but real external integrations and
operational controls remain deployment prerequisites. OTP has no real provider adapter;
production login fails closed until one is supplied. Payment and e-sign simulations are
restricted to test/development or explicitly enabled staging and are never enabled in
production. Real payment, e-sign, and treasury reconciliation are not implemented.
The document vault accepts validated PDF uploads up to 10 MB, scans them through the
configured ClamAV daemon, stores bytes on the configured private durable volume, and
authorizes downloads by unit/jurisdiction scope. Production uploads fail closed when
ClamAV is unconfigured or unavailable. Follow the root README deployment guide and
verify backups, restores, monitoring, retention, and account provisioning before using
real data.

### Local demo logins

Demo sign-in is disabled by default. For the existing local role-based accounts, set
`PTERP_DEMO_AUTH_ENABLED=true` in `.env`, restart the backend, and use password
`admin1234` with OTP `123456`:

| Role                 | Demo login            |
| -------------------- | --------------------- |
| Unit                 | `unit@admin.com`      |
| Associate            | `associate@admin.com` |
| PT officer           | `pto@admin.com`       |
| Appellate authority  | `appeal@admin.com`    |
| GIDC admin officer   | `gidc@admin.com`      |
| Accounts officer     | `accounts@admin.com`  |
| Leadership auditor   | `auditor@admin.com`   |
| System administrator | `sysadmin@admin.com`  |
| Helpdesk             | `helpdesk@admin.com`  |

These are shared demo credentials, not real user accounts. Keep them out of a
deployment where `PTERP_DEPLOYMENT_ENV=production`.

#### Yadav Construction local demo

The local demo onboarding page at `/register-unit` creates a synthetic tenant and its
first administrator in PostgreSQL. It is not GIDC verification and stores no employee
or payment demo data. For local setup, use a development database, apply migrations,
and set `PTERP_DEPLOYMENT_ENV=development`, `PTERP_DEMO_AUTH_ENABLED=true`,
`PTERP_SIMULATION_MODE=true`, and `PTERP_PAN_ENCRYPTION_KEY`. Set the frontend's
`NEXT_PUBLIC_SIMULATION_MODE=true` and `NEXT_PUBLIC_API_URL` to the backend origin,
then restart both services. Register `Yadav Construction` with code
`YADAV-CONSTRUCTION`, email `yadav@admin.com`, and password `Yadav1234`; its local
simulated OTP is `123456`. The fixed OTP is never accepted in production.

To seed the same synthetic unit without using the page, set
`PTERP_DEMO_UNIT_PASSWORD=Yadav1234` only for this one command, then run from the
backend directory:

```powershell
npm run db:migrate
$env:PTERP_DEMO_UNIT_PASSWORD = 'Yadav1234'
npm run db:seed-demo-unit
Remove-Item Env:PTERP_DEMO_UNIT_PASSWORD
```

The seed is transactional and idempotent. Do not run it against a production or
unknown database. For the seed command, the database must already be configured as a
dedicated local/demo PostgreSQL database and `PTERP_PAN_ENCRYPTION_KEY` must be set.
After the seed, use the same credentials and OTP to sign in through the frontend.

#### Client prototype on PostgreSQL

The same Render service can use the PostgreSQL-backed demo accounts while retaining
`NODE_ENV=production` (and its PostgreSQL persistence and production dependency
checks). This is only for a dedicated staging/demo deployment whose database contains
synthetic data and whose external actions are simulated. Configure:

```text
NODE_ENV=production
PTERP_DEPLOYMENT_ENV=staging
PTERP_DEMO_AUTH_ENABLED=true
PTERP_SIMULATION_MODE=true
```

Keep the staging database separate from any real-user database. Apply migrations,
build the backend, then run the idempotent demo seed script from the backend
directory. It refuses to run unless the staging/simulation flags are set and the
database has no non-demo users. Set `PTERP_DEMO_PASSWORD` only for this one command;
the script stores a scrypt hash, not the plaintext password. It also requires
`PTERP_PAN_ENCRYPTION_KEY` to encrypt its synthetic unit PAN.

```bash
npm run db:migrate
npm run build
export PTERP_DEMO_DATA_CONFIRMATION=SYNTHETIC_ONLY
export PTERP_DEMO_PASSWORD='admin1234'
npm run db:seed-demo-accounts
unset PTERP_DEMO_PASSWORD
unset PTERP_DEMO_DATA_CONFIRMATION
```

The staging OTP is the fixed prototype code `123456`; it is accepted only when demo
auth and staging simulation are both enabled. In the Vercel project, set
`NEXT_PUBLIC_API_URL` to the Render API origin and `NEXT_PUBLIC_SIMULATION_MODE=true`
for the demo build. Set the Render service's `CORS_ORIGIN` to the exact Vercel origin.
These shared accounts are public test identities with broad role permissions; do
not use this mode with real data, real OTP delivery, or live payment/e-sign providers.
When finished, set `PTERP_DEPLOYMENT_ENV=production`, turn off demo auth and
simulation, and remove the seeded demo accounts/database before accepting real users.

#### Yadav Construction staging unit

To create only the Yadav Construction unit and its signatory account, use a separate
staging database with the staging flags above. This provisioner creates no employee,
payroll, return, or payment records. It requires an existing estate and jurisdiction
pair; use their IDs from `gidc_estates` and `gidc_jurisdictions`. If the configured
GIDC Unit ID already exists, its legal name, PAN, estate, jurisdiction, and active
status must match or provisioning stops without changing data.

Set the following values in the staging service's secure environment. Do not commit
the PAN, password, OTP, database URL, or encryption key to source control:

```text
PTERP_YADAV_DEMO_CONFIRMATION=STAGING_ONLY
PTERP_YADAV_DEMO_PASSWORD=<staging-only password, 8-128 characters>
PTERP_YADAV_DEMO_OTP=<staging-only six-digit OTP>
PTERP_YADAV_GIDC_UNIT_ID=<actual GIDC unit identifier>
PTERP_YADAV_PAN=<actual unit PAN>
PTERP_YADAV_ESTATE_ID=<existing estate ID>
PTERP_YADAV_JURISDICTION_ID=<matching jurisdiction ID>
PTERP_YADAV_PLOT_NO=<actual plot number>
PTERP_YADAV_ADDRESS=<actual registered address>
PTERP_YADAV_CONSTITUTION=<PRIVATE_LIMITED|LLP|PARTNERSHIP|PROPRIETORSHIP|PUBLIC_LIMITED>
PTERP_YADAV_REGISTERED_HEADCOUNT=<non-negative integer>
PTERP_YADAV_BANK_ACCOUNT_MASKED=<masked account ending in its final four digits>
PTERP_YADAV_IFSC=<actual IFSC>
PTERP_YADAV_SIGNATORY_NAME=<authorised signatory name>
PTERP_YADAV_MOBILE=<authorised signatory mobile>
```

The service must also have `DATABASE_URL` and `PTERP_PAN_ENCRYPTION_KEY` configured.
After applying migrations and building the backend, run this once from the backend
directory against the staging database:

```bash
npm run db:migrate
npm run build
npm run db:seed-yadav-demo-unit
```

The script requires `NODE_ENV=production`, `PTERP_DEPLOYMENT_ENV=staging`,
`PTERP_DEMO_AUTH_ENABLED=true`, and `PTERP_SIMULATION_MODE=true`. It hashes the
password, encrypts and fingerprints the PAN, uses a dedicated unit-scoped signatory
account, and runs its database writes transactionally. The account is
`yadav@admin.com`; its configured six-digit OTP is restricted to that account in
staging. Disable demo authentication and simulation and remove the staging data
before accepting real users.

For DB-backed integration tests, configure `TEST_DATABASE_URL` to a dedicated
PostgreSQL test database, apply migrations to it with `DATABASE_URL` set to the same
URL, and run:

```bash
npm test
```

Database integration tests skip only when `TEST_DATABASE_URL` is unset. If configured
but unavailable or unmigrated, they fail; each test cleans up only rows it creates.

### PT calculation access

`POST /engine/calculate` requires an authenticated session and accepts a period plus
an optional unit ID; payroll and employee inputs are loaded from the selected unit’s
stored records rather than accepted from the caller. Unit signatory/payroll users
are restricted to their own unit, Associates need an active `RETURN_PREPARATION`
authorisation for the unit, and PT Officers need an assigned or delegated jurisdiction.
Other roles cannot access employee-level calculations. The verification test pack is
restricted to rule-table viewers/managers and accepts approved rule versions only.

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

To add it to this project, run this and approve the code it prints at [observe.nestjs.com/link](https://observe.nestjs.com/link) - signing up for free if you have no account:

```bash
$ npx @nestjs/observe link
```

It installs `@nestjs/observe`, wires it into `AppModule` and `main.ts`, and writes the app key and secret into `.env`, which every `nest start` script (`start`, `start:dev`, `start:debug`) then loads. In production, set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment instead.

Or do it by hand:

```bash
$ npm install @nestjs/observe
```

Then follow the [setup guide](https://docs.nestjs.com/observability/sdk) - it takes a single import and an app key.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
