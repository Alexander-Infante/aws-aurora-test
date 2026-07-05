# aws-aurora

A serverless REST API backed by Amazon Aurora PostgreSQL Serverless v2, built with AWS CDK (TypeScript). Includes a VPC, Bastion host for local DB access, Flyway-based schema migrations via a Java Lambda, and an API Key authorizer.

## Architecture

```
Internet
  │
  ▼
API Gateway  ──── x-api-key header ────▶  Authorizer Lambda (Node)
  │
  ├── POST /users   ──▶  WriteUser Lambda (Node)  ──▶  Aurora (private subnet)
  ├── GET  /users   ──▶  GetUsers Lambda  (Node)  ──▶  Aurora (private subnet)
  └── POST /migrate ──▶  Migrator Lambda  (Java)  ──▶  Aurora (private subnet)

VPC
├── Public subnets
│   ├── NAT Gateway
│   └── Bastion Host  ◀──  SSH (port 22, your IP only)
└── Private subnets
    ├── Lambda functions
    └── Aurora Serverless v2
```

All Lambda functions live in private subnets with no direct internet exposure. The Bastion host is the only entry point for direct DB access, and only from the whitelisted IP in the stack.

## Project Structure

```
aws-aurora/
├── bin/
│   └── aws-aurora.ts           # CDK app entrypoint
├── db/
│   └── migrations/             # Flyway SQL migration files
│       └── V1__create_users.sql
├── lib/
│   ├── aws-aurora-stack.ts     # Single CDK stack — all infrastructure
│   └── lambdas/
│       ├── authorizer/
│       │   └── index.ts        # API key authorizer (Node)
│       ├── writeUser/
│       │   └── index.ts        # POST /users handler (Node)
│       ├── getUsers/
│       │   └── index.ts        # GET /users handler (Node)
│       └── migrator/
│           ├── pom.xml         # Maven build config
│           └── src/main/java/migrator/
│               └── Handler.java  # Flyway migration runner (Java 21)
├── bastion-key.pub             # Public SSH key for bastion access (safe to commit)
├── .env                        # AWS credentials (never commit)
└── .gitignore
```

## Prerequisites

- [Node.js](https://nodejs.org/) 20+
- [AWS CDK](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) (`npm install -g aws-cdk`)
- [Docker](https://www.docker.com/) — required for building the Java Lambda
- An AWS account with credentials configured

## First-Time Setup

### 1. Clone and install dependencies

```bash
git clone https://github.com/Alexander-Infante/aws-aurora-test.git
cd aws-aurora-test
npm install
```

### 2. Configure AWS credentials

Create a `.env` file in the project root:

```bash
AWS_ACCESS_KEY_ID=your-access-key
AWS_SECRET_ACCESS_KEY=your-secret-key
AWS_ACCOUNT_ID=your-account-id
```

### 3. Generate the Bastion SSH key pair

Run this once — the private key stays on your machine, the public key gets committed:

```bash
ssh-keygen -t rsa -b 4096 -f bastion-key -N ""
```

This creates:
- `bastion-key` — private key, **never commit this**
- `bastion-key.pub` — public key, safe to commit

### 4. Create secrets in AWS Secrets Manager

Before deploying, create two secrets manually in the [AWS Secrets Manager console](https://console.aws.amazon.com/secretsmanager):

**DB Credentials**
- Name: `appdb/credentials/dev`
- Type: Other type of secret
- Value (JSON):
```json
{
  "username": "postgres",
  "password": "your-secure-password"
}
```

**API Key**
- Name: `appdb/api-key/dev`
- Type: Plaintext
- Value: any string you want API callers to send as `x-api-key`

### 5. Bootstrap CDK (first time only)

```bash
npm run deploy -- --bootstrap
```

Or manually:

```bash
export $(grep -v '^#' .env | xargs) && cdk bootstrap aws://$AWS_ACCOUNT_ID/us-east-1
```

### 6. Deploy

```bash
npm run deploy
```

On first deploy CDK will:
- Build the Java Migrator Lambda inside a Docker container (no local Java/Maven needed)
- Provision the VPC, subnets, NAT Gateway, Bastion, Aurora cluster, and all Lambda functions
- Output the API URL, Bastion IP, and Aurora endpoint

## Deployment Scripts

| Command | Description |
|---|---|
| `npm run deploy` | Deploy the stack to AWS |
| `npm run diff` | Preview infrastructure changes before deploying |
| `npm run synth` | Synthesize the CloudFormation template |

## Connecting to the Database (DataGrip)

The Aurora cluster is in a private subnet — connect through the Bastion host via SSH tunnel.

In DataGrip, create a new PostgreSQL data source:

**SSH/SSL tab:**

| Field | Value |
|---|---|
| Use SSH tunnel | ✅ checked |
| Proxy host | Bastion public IP (from CloudFormation outputs) |
| Proxy port | `22` |
| Proxy user | `ec2-user` |
| Auth type | Key pair |
| Private key file | path to `bastion-key` on your machine |

**General tab:**

| Field | Value |
|---|---|
| Host | Aurora endpoint (from CloudFormation outputs) |
| Port | `5432` |
| Database | `appdb` |
| User | `postgres` |
| Password | from `appdb/credentials/dev` in Secrets Manager |

Get the outputs anytime with:

```bash
aws cloudformation describe-stacks \
  --stack-name AwsAuroraStack \
  --query "Stacks[0].Outputs" \
  --output table
```

## Running Migrations

Migrations are managed by [Flyway](https://flywaydb.org/) and run via a Java Lambda inside the VPC. Flyway tracks applied migrations in a `flyway_schema_history` table — re-running is always safe, already-applied migrations are skipped.

### Adding a migration

Add a new SQL file to `db/migrations/` following Flyway's naming convention:

```
V{version}__{description}.sql

V1__create_users.sql
V2__add_phone_to_users.sql
V3__create_orders_table.sql
```

The double underscore between version and description is required.

### Running migrations

After deploying (`npm run deploy` bundles the latest migrations into the Lambda):

```bash
curl -X POST https://<api-url>/prod/migrate \
  -H "x-api-key: your-api-key"
```

A successful response:

```json
{
  "migrationsExecuted": 1,
  "schemaVersion": "1"
}
```

If already up to date:

```json
{
  "migrationsExecuted": 0,
  "schemaVersion": "up to date"
}
```

## API Reference

All endpoints require the `x-api-key` header.

### POST /users

Create a new user.

**Request:**
```bash
curl -X POST https://<api-url>/prod/users \
  -H "x-api-key: your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"name": "Alice", "email": "alice@example.com"}'
```

**Response `201`:**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Alice",
  "email": "alice@example.com",
  "created_at": "2026-06-04T20:00:00.000Z"
}
```

### GET /users

Retrieve all users.

**Request:**
```bash
curl https://<api-url>/prod/users \
  -H "x-api-key: your-api-key"
```

**Response `200`:**
```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "Alice",
    "email": "alice@example.com",
    "created_at": "2026-06-04T20:00:00.000Z"
  }
]
```

### POST /migrate

Run pending Flyway migrations. Safe to call repeatedly — already-applied migrations are skipped.

**Request:**
```bash
curl -X POST https://<api-url>/prod/migrate \
  -H "x-api-key: your-api-key"
```

**Response `200`:**
```json
{
  "migrationsExecuted": 1,
  "schemaVersion": "1"
}
```

## CI/CD with GitHub Actions

Store the following as GitHub Actions secrets in your repository settings:

| Secret | Value |
|---|---|
| `API_URL` | API Gateway base URL from CloudFormation outputs (without trailing slash) |
| `API_KEY` | Value of your `appdb/api-key/dev` secret |
| `AWS_ACCESS_KEY_ID` | AWS access key |
| `AWS_SECRET_ACCESS_KEY` | AWS secret key |
| `AWS_ACCOUNT_ID` | AWS account ID |

### Example workflow

```yaml
# .github/workflows/deploy.yml
name: Deploy

on:
  push:
    branches: [master]

jobs:
  deploy:
    runs-on: ubuntu-latest

    steps:
      - uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install dependencies
        run: npm ci

      - name: Configure AWS credentials
        uses: aws-actions/configure-aws-credentials@v4
        with:
          aws-access-key-id: ${{ secrets.AWS_ACCESS_KEY_ID }}
          aws-secret-access-key: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
          aws-region: us-east-1

      - name: Deploy infrastructure
        run: npx cdk deploy --require-approval never
        env:
          AWS_ACCOUNT_ID: ${{ secrets.AWS_ACCOUNT_ID }}

      - name: Run database migrations
        run: |
          curl --fail -X POST ${{ secrets.API_URL }}/prod/migrate \
            -H "x-api-key: ${{ secrets.API_KEY }}"
```

The `--fail` flag on curl causes the step to fail if the response is a non-2xx status code, so a failed migration will fail the deployment pipeline.

## Environment Stages

The stack accepts a `stage` prop (`dev` by default). To deploy a separate production environment:

```bash
STAGE=prod npm run deploy
```

This will look for secrets named `appdb/credentials/prod` and `appdb/api-key/prod`, and set Aurora's removal policy to `RETAIN` so the database is never accidentally destroyed.

## Security Notes

- `bastion-key` (private key) must never be committed — it's in `.gitignore`
- `.env` must never be committed — it's in `.gitignore`
- The Bastion security group only allows SSH from the IP hardcoded in the stack — update it when your IP changes and redeploy
- For production, consider replacing the Bastion with AWS Client VPN and rotating the API key via Secrets Manager rotation