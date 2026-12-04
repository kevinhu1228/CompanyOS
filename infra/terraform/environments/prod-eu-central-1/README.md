# Frankfurt stacks (eu-central-1): prod, staging, dev

Kortix moves every store of customer data into the EU. London (eu-west-2) is
in the UK, not the EU. Dev runs in Ohio (us-east-2). The target region is
Frankfurt (eu-central-1). This file is the runbook for the three Frankfurt
roots. It covers the AWS side only. The Supabase move, Vercel (`fra1`) and the
mobile build are separate steps of the same move.

| Root | `local.name` | Origin hostnames (new) | VPC | State key |
|---|---|---|---|---|
| `prod-eu-central-1` | `kortix-prod-euc1` | `api-euc1`, `gateway-euc1` | `10.30.0.0/16` | `prod-eu-central-1/ecs-api.tfstate` |
| `staging-eu-central-1` | `kortix-staging-euc1` | `staging-api-euc1`, `gateway-staging-euc1` | `10.34.0.0/16` | `staging-eu-central-1/ecs-api.tfstate` |
| `dev-eu-central-1` | `kortix-dev-euc1` | `dev-api-euc1`, `gateway-dev-euc1` | `10.36.0.0/16` | `dev-eu-central-1/ecs-api.tfstate` |

All three use the state bucket `kortix-terraform-state-eu-central-1-935064898258`
(`security-baseline/terraform-state-euc1.tf`).

## What an apply creates

Each root builds the same shape as the stack it replaces: VPC, NAT, ALBs, ECS
cluster and services (API, worker, gateway), the project snapshot bucket, the
audit archive (Object Lock 365 days: COMPLIANCE on prod, GOVERNANCE on staging
and dev), the Capture store (bucket, SQS queue and DLQ, device role), KMS keys,
log groups and the worker alarms. Sizes match the London prod root, the London
staging root and the Ohio dev root.

Before the switch (commit "build idle Frankfurt stacks"), an apply changes
nothing users reach:

- `api_task_count` and `gateway_task_count` default to `0`.
- `manage_dns` defaults to `false`. No root writes a Cloudflare record.

The cutover commit sets the live floors (prod 3 / 3, staging 2 / 1, dev 2 / 2)
and `manage_dns = true` (the `*-euc1` origin records only). In both states:
- The certificate is `*.kortix.com` with `manage_validation_records = false`.
  It validates against the CNAME that is already in the zone.
- Images come from Docker Hub (`kortix/kortix-api`, `kortix/kortix-gateway`).
  No ECR repository or replication is needed.

`../prod` (London) stays as it is. `deploy-prod.yml` applies it on every
release, so its `aws_region` must never change in place: Terraform would
destroy London.

## Plan without the prerequisites

The roots read the env blob and the alert topic by name. Before they exist in
eu-central-1, plan with placeholders and a local backend:

```sh
# in a scratch copy, never in the checkout
printf 'terraform {\n  backend "local" {}\n}\n' > zz_override.tf
AWS_PROFILE=kortix terraform init
AWS_PROFILE=kortix terraform plan -lock=false \
  -var env_secret_arn=arn:aws:secretsmanager:eu-central-1:935064898258:secret:kortix-prod-env-PLAN00 \
  -var alarm_topic_arn=arn:aws:sns:eu-central-1:935064898258:kortix-compliance-alerts
```

Measured on 2026-12-02: prod 124, staging 122, dev 129 resources to add, 0
Cloudflare resources, every ECS service at desired 0.

## Steps

Each step names who runs it. A step that writes to AWS or Cloudflare needs a
person's approval.

1. **State bucket and CI grants.** Apply `security-baseline`
   (`terraform-apply-global.yml`). It creates the eu-central-1 state bucket and
   its KMS alias, lets the plan role decrypt it, and lets the ECS deploy roles
   pass the `kortix-*-euc1-*` task roles. Plan: 8 to add, 5 to change.
2. **Env blobs in Frankfurt.** Add an eu-central-1 replica of each blob:
   `aws secretsmanager replicate-secret-to-regions --secret-id kortix-<env>-env
   --region <primary region> --add-replica-regions Region=eu-central-1`.
   The replica keeps the name, so `ecs-deploy.sh <env>-euc1` and these roots
   find it. At the switch, promote it (`stop-replication-to-replica` in
   eu-central-1) and change its region-bound keys (list below).
3. **Alerts, WAF, flow logs.** Apply `compliance-monitoring`. It creates the
   eu-central-1 `kortix-compliance-alerts` topic, WAF, ALB and SQS alarms,
   flow logs and the default security group lockdown. A person confirms the
   SNS email subscription. Plan: 30 to add.
4. **Stacks.** Apply dev, then staging, then prod:
   `terraform -chdir=infra/terraform/environments/<root> apply`. Then apply
   `compliance-monitoring` again: it finds the new ALBs and VPCs by name.
   - A first apply fails on `CreateManagedPrefixList`: AWS takes at most 100
     entries per request, and `github-ipv4-ranges.json` holds more (129 on
     2026-12-02). Create the list with the CLI (`create-managed-prefix-list`
     with 100 entries, then `modify-managed-prefix-list --add-entries` with
     the rest, `--max-entries 150`), then `terraform import
     module.network.aws_ec2_managed_prefix_list.github <pl-id>` and apply again.
   - Every later plan shows `5 to change` on the route tables. GuardDuty adds
     two routes to each table (`169.254.170.248/29` and `fd00:ec2:6d00::/64`,
     target `GuardDuty`). An apply cannot remove them and exits 0. The diff is
     harmless. The fix is to manage routes as `aws_route` resources.
5. **Origin records.** Set `manage_dns = true` on each root and apply. This
   writes only the `*-euc1` CNAMEs. `api.kortix.com` and the other public
   hostnames are api-router Worker routes and do not move here.
6. **Data copy, before the window.**
   - Audit archive (prod 51.0 GB, 388,062 objects; staging 2.2 GB; dev
     2.4 GB, 20,738 objects): copy object by object with the Object Lock mode,
     retain-until date and SHA-256 of each object, as in
     `../dev-us-east-2/README.md` (Phase 4, "Data"). A plain copy restarts the
     365 days at the copy date. Then prove it: each week's manifest SHA-256 in
     the new bucket equals `manifest_sha256` in `kortix.audit_archive_chunks`
     (dev 2026-12-02: 26 of 26 weeks match).
   - Project snapshots (prod 138.5 GB, 26,708 objects on 2026-12-02):
     `aws s3 sync`. The bucket also holds the config archives
     (`config-releases/`); both are caches, but a warm copy avoids a rebuild
     storm after the switch. Set `AWS_RETRY_MODE=adaptive` and re-run on
     failure: a long listing can end in "Connection was closed".
   - Capture store (prod 4 objects): `aws s3 sync`.
   Run a delta sync again inside the window. The audit copy skips objects
   that already match, so a second run is the delta.
7. **Roll the stacks.** `bash infra/scripts/ecs-deploy.sh <env>-euc1
   kortix/kortix-api:<version> --service worker|api` and `--service gateway`,
   with `api_task_count` / `gateway_task_count` set to the live values (prod
   3 / 3, staging 2 / 1, dev 2 / 2). Prod needs `--database-migrated`.
   Check `https://<api-origin>/v1/health` serves the version.
8. **Switch.** In the cutover change (branch `eu-frankfurt-cutover`), set `ACTIVE_BACKEND` and `GATEWAY_ACTIVE_BACKEND` to
   `eu-central-1` and deploy the Worker. Every deploy workflow then rolls the
   Frankfurt stack.
9. **London and Ohio.** Scale them to 0. Keep them 14 days for rollback, then
   destroy them in their own change.

Rollback before the database moves: set `ACTIVE_BACKEND` back to the old value
and deploy the Worker. After the database moves, the old stack must read the
new database first: change its blob's `DATABASE_URL` and Supabase keys.

## Region-bound values in the env blob

Change these in the Frankfurt copy at the switch:

- `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_*` keys: the Frankfurt Supabase
  project.
- `AWS_SES_REGION`: stays `us-east-2` until SES in eu-central-1 is out of
  the sandbox. Then set it with `ses_send_region` in the root, in the same
  change. See "Email (SES)" below.
- Every bucket, queue and region override in the deploy workflow's
  `KORTIX_ECS_ENV_OVERRIDES` (cutover commit).

## Email (SES)

State on 2026-12-02:

- `kortix.com` and `kortix.ai` exist in eu-central-1 with
  `DomainSigningAttributesOrigin=AWS_SES_US_EAST_2`. SES reuses the us-east-2
  DKIM keys, so the existing DNS records verify them. No DNS change.
- Configuration set `kortix-transactional` exists. The API sends every
  message through it, and the task role's `ses:SendEmail` grant names it.
- The account suppression list is per region. Copy it again at the switch
  (1,105 addresses on 2026-12-02): `list-suppressed-destinations` in
  us-east-2, `put-suppressed-destination` in eu-central-1.
- `kortix.com` sends with MAIL FROM `bounce-eu.kortix.com` (Cloudflare MX
  `feedback-smtp.eu-central-1.amazonses.com` and SPF TXT). `kortix.ai` uses
  the default MAIL FROM: the Cloudflare token cannot edit that zone. DMARC
  still passes on DKIM alignment.
- Production access: requested 2026-12-02, AWS review pending. Until AWS
  grants it, eu-central-1 sends 200 messages a day. Do not switch
  `AWS_SES_REGION` before `aws sesv2 get-account --region eu-central-1`
  returns `ProductionAccessEnabled: true`.

## Supabase Auth

A Supabase project cannot change region. The move creates a new project in
eu-central-1 and copies the data. These rules keep users signed in.

- **Signing key.** Import one ES256 key into the old and the new project
  (`POST /v1/projects/{ref}/config/auth/signing-keys` with `private_jwk`).
  The key keeps its `kid`. Order on the old project: import with `status:
  standby`, wait at least 10 minutes, then `PATCH` it to `in_use`. A standby
  key appears in `/auth/v1/.well-known/jwks.json` within 20 s, and the
  endpoint is edge-cached for 600 s. Rotate at least 1 hour before the
  switch: access tokens live 1 hour. The API checks no `iss`, so a token from
  the old project passes against the new project's JWKS. Supabase allows one
  key change about every 5 minutes. A standby key moves only to `in_use` or
  `previously_used`, and only a `revoked` key can be deleted. To back out an
  import: `previously_used`, then `revoked`, then `DELETE`. Moving the old
  key back to `in_use` after a rotation is not tested. Staging rehearsal on 2026-12-02: the old
  token, the new token and a refresh all returned `200` from staging-api.
  The keys are in Secrets Manager, eu-central-1:
  `kortix-eu-move/<env>-supabase-signing-jwk`.
- **OAuth callbacks.** Google and GitHub send and accept
  `https://supa.kortix.com/auth/v1/callback`. Move the custom domain with the
  project and the providers need no change. The Management API returns only
  hashes of the Google and GitHub secrets: a person creates a second client
  secret in each console and enters it on the new project. iOS signs in with
  Apple through a native ID token and needs no callback.
- **SMTP.** Auth email goes through `smtp.resend.com`. Sending-only Resend
  keys for the new projects are in Secrets Manager, eu-central-1:
  `kortix-eu-move/<env>-supabase-smtp-pass`.
