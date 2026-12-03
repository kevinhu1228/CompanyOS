# ── dev-eu-central-1 — dev's API/gateway in the EU (Frankfurt) ──────────────
#
# Kortix moves every store of customer data to Frankfurt (eu-central-1, EU).
# Dev moves first (it is the rehearsal), from us-east-2. This root runs beside
# ../dev-us-east-2 until the switch, then replaces it.
#
#   dev-api-euc1.kortix.com     → Cloudflare (proxied, Full strict) → ALB → API
#   gateway-dev-euc1.kortix.com → Cloudflare (proxied, Full strict) → ALB → gateway
#
# These are this stack's origin hostnames. The dev-api Worker
# (infra/cloudflare/workers/api-router) routes dev-api.kortix.com to them once
# ACTIVE_BACKEND is "eu-central-1". ../prod-eu-central-1/README.md has the
# steps for all three Frankfurt roots.
#
# Live since the EU move: api_task_count and gateway_task_count hold the live
# floors, and manage_dns writes this stack's own origin records.
#
# Naming: local.name is "kortix-dev-euc1". IAM role and S3 bucket names are
# account- or world-global, and the Ohio stack owns the "kortix-dev-euc1"
# names while both run.

terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = ">= 4.0, < 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token != "" ? var.cloudflare_api_token : (var.cloudflare_api_key != "" ? null : "0000000000000000000000000000000000000000")
  email     = var.cloudflare_api_key != "" ? var.cloudflare_email : null
  api_key   = var.cloudflare_api_key != "" ? var.cloudflare_api_key : null
}

locals {
  name = "kortix-dev-euc1"
  cloudflare_ip_ranges = [
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
    "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
    "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
    "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  ]
  tags = {
    Environment = "dev"
    Region      = "eu-central-1"
    Service     = "kortix-api"
    ManagedBy   = "terraform"
  }
}

# ── Network (VPC + public/private subnets + NAT) ──────────────────────────────
module "network" {
  source             = "../../modules/network"
  name               = local.name
  cidr               = "10.36.0.0/16" # distinct from the other roots: prod-euc1 10.30, staging-euc1 10.34, dev-use2 10.14
  az_count           = 2
  single_nat_gateway = true # dev: one NAT to save cost
  tags               = local.tags
}

# ── TLS cert (ACM, DNS-validated via Cloudflare) ───────────────────────────────
# The *.kortix.com validation CNAME is already in the zone, and ACM uses the
# same validation record in every region, so this request validates against
# it without this root creating one (manage_validation_records = false). Covers both the
# primary API hostname and the gateway hostname with one cert, so no separate
# gateway_certificate_arn plumbing is needed.
module "certificate" {
  count                     = var.enable_https ? 1 : 0
  source                    = "../../modules/acm-cloudflare"
  domain_name               = "*.kortix.com"
  subject_alternative_names = ["kortix.com"]
  manage_validation_records = false
  zone_id                   = var.cloudflare_zone_id
  tags                      = merge(local.tags, { Service = "certificate" })
  providers = {
    aws        = aws
    cloudflare = cloudflare
  }
}

# ── ECS Fargate API service (autoscaled) ──────────────────────────────────────
# The env blob. The Frankfurt stack reads a Frankfurt copy of kortix-dev-env (same
# name, in eu-central-1), so no secret crosses regions at run time. Create it
# before the first apply (prod-eu-central-1/README.md, step 2).
# env_secret_arn overrides the lookup, for a plan before the copy exists.
data "aws_secretsmanager_secret" "env" {
  count = var.env_secret_arn == "" ? 1 : 0
  name  = "kortix-dev-env"
}

# The regional alert topic. infra/terraform/compliance-monitoring owns it
# (euc1-security.tf, aws_sns_topic.euc1_alerts). The worker alarms of
# module.api publish to it. alarm_topic_arn overrides the lookup, for a plan
# before compliance-monitoring created the topic.
data "aws_sns_topic" "alerts" {
  count = var.alarm_topic_arn == "" ? 1 : 0
  name  = "kortix-compliance-alerts"
}

locals {
  env_secret_arn  = var.env_secret_arn != "" ? var.env_secret_arn : data.aws_secretsmanager_secret.env[0].arn
  alarm_topic_arn = var.alarm_topic_arn != "" ? var.alarm_topic_arn : data.aws_sns_topic.alerts[0].arn
}

# ── Project snapshot object store (S3 config provider) ────────────────────────
# Snapshots are derived data (rebuilt from Git), so this bucket starts empty.
module "project_snapshots" {
  source                = "../../modules/project-snapshots-bucket"
  name                  = "${local.name}-project-snapshots"
  tags                  = local.tags
  transfer_acceleration = true # sandboxes run in Platinum EU (Amsterdam), not in this region
}

# ── Audit-event archive (WORM) ────────────────────────────────────────────────
# Weekly kortix.audit_events partitions older than the 14-day hot window (HOT_DAYS),
# exported by the API as gzip JSONL with Object Lock retention (365 days). The
# task names it through AUDIT_ARCHIVE_BUCKET / AUDIT_ARCHIVE_REGION in the
# deploy workflow. Applying this creates the bucket, its KMS key, and the
# task-role grant only.
module "audit_archive" {
  source = "../../modules/audit-archive-bucket"
  name   = "${local.name}-audit-archive"
  # Disposable environment: GOVERNANCE lets an operator with s3:BypassGovernanceRetention
  # clear test data. Prod uses COMPLIANCE (the module default).
  object_lock_mode = "GOVERNANCE"
  tags             = local.tags
}

# ── Kortix Capture store ──────────────────────────────────────────────────────
# Private bucket the Kortix Capture desktop app writes the capture format to
# (orgs/<account_id>/<device_id>/…), the SQS queue of its `*.manifest.json`
# events, and the device role the API assumes with a per-device session policy.
# The task names them through the non-secret KORTIX_CAPTURE_S3_BUCKET /
# _S3_REGION / _SQS_QUEUE_URL / _STS_ROLE_ARN overrides in the deploy workflow.
# Nothing records until an account turns Capture on.
module "capture_store" {
  source            = "../../modules/capture-store"
  name              = "${local.name}-capture-store"
  api_task_role_arn = module.api.task_role_arn
  tags              = local.tags
}

module "api" {
  source     = "../../modules/ecs-api"
  name       = local.name
  aws_region = var.aws_region

  vpc_id = module.network.vpc_id
  public_subnet_ids = [
    module.network.public_subnet_ids[0],
    module.network.public_subnet_ids[1],
  ]
  # Egress subnets: the internet without NAT processing, GitHub still from
  # the NAT EIPs that the GitHub App publishes (modules/network).
  private_subnet_ids = module.network.egress_subnet_ids
  assign_public_ip   = true

  image           = var.api_image
  container_port  = var.container_port
  certificate_arn = one(module.certificate[*].certificate_arn)
  environment = merge(var.api_environment, {
    LLM_GATEWAY_PROXY_TARGET = "https://gateway-dev-euc1.kortix.com"
  })
  secrets                     = var.api_secrets
  secrets_blob_arn            = local.env_secret_arn
  ses_send_region             = var.ses_send_region
  ses_send_identity_names     = ["kortix.com", "kortix.ai"]
  project_snapshots_enabled   = true
  project_snapshot_bucket_arn = module.project_snapshots.bucket_arn
  audit_archive_enabled       = true
  audit_archive_bucket_arn    = module.audit_archive.bucket_arn
  audit_archive_kms_key_arn   = module.audit_archive.kms_key_arn
  capture_enabled             = true
  capture_bucket_arn          = module.capture_store.bucket_arn
  capture_queue_arn           = module.capture_store.queue_arn
  capture_device_role_arn     = module.capture_store.device_role_arn

  # api.kortix-dev-euc1.internal → task IPs, for the gateway (below).
  service_discovery        = { namespace_id = aws_service_discovery_private_dns_namespace.internal.id }
  extra_security_group_ids = [aws_security_group.api_internal.id]

  alb_ingress_cidrs = local.cloudflare_ip_ranges

  # ../dev-us-east-2's sizing. 0 tasks until the switch (api_task_count).
  task_cpu                   = 1024
  task_memory                = 4096
  desired_count              = var.api_task_count
  min_capacity               = var.api_task_count
  max_capacity               = 6
  use_fargate_spot           = true
  requests_per_target_target = 600
  tags                       = local.tags

  # Scheduled jobs run on kortix-dev-euc1-worker, not on the API tasks
  # (modules/ecs-api var.worker). On-demand, unlike the Spot API tasks: a
  # reclaim would stop the only process that runs jobs.
  # ecs-deploy.sh --service worker rolls it before the API, and the API gets
  # KORTIX_PROCESS_ROLE=web only while that worker is healthy on its image.
  worker = {
    task_cpu           = 1024
    task_memory        = 4096
    metric_environment = "dev"
    alarm_topic_arn    = local.alarm_topic_arn
  }
}

# ── Gateway (LLM proxy) as its own ECS Fargate service ────────────────────────
module "gateway" {
  source     = "../../modules/ecs-api"
  name       = "${local.name}-gateway"
  aws_region = var.aws_region

  vpc_id             = module.network.vpc_id
  public_subnet_ids  = module.network.public_subnet_ids
  private_subnet_ids = module.network.private_subnet_ids

  image             = var.gateway_image
  container_name    = "gateway"
  container_port    = 8090
  health_check_path = "/health/live"
  certificate_arn   = one(module.certificate[*].certificate_arn)
  environment       = merge(var.gateway_environment, { KORTIX_API_URL = "https://dev-api.kortix.com" })
  secrets           = var.api_secrets
  secrets_blob_arn  = local.env_secret_arn

  alb_ingress_cidrs        = local.cloudflare_ip_ranges
  extra_security_group_ids = [aws_security_group.gateway_internal.id]

  task_cpu                   = 512
  task_memory                = 2048
  desired_count              = var.gateway_task_count
  min_capacity               = var.gateway_task_count
  max_capacity               = 8
  use_fargate_spot           = true
  deregistration_delay       = 300
  stop_timeout               = 120
  requests_per_target_target = 120
  tags                       = local.tags
}

# ── Gateway → API inside the VPC ──────────────────────────────────────────────
# The gateway's control-plane calls (/internal/gateway/*) went gateway → NAT →
# Cloudflare → api-router Worker → ALB → API: 15 ms min, 27 ms p50, 54 ms p90
# per call (gateway /health checks.api.latency_ms, 40 samples, 2026-10-20).
# The gateway now calls http://api.kortix-dev-euc1.internal:8008 directly
# (KORTIX_API_INTERNAL_URL in deploy-dev.yml) and falls back to the public URL
# on a connection error. Plaintext HTTP: the hop never leaves the VPC, only
# the gateway's security group may open it, and the bearer token plus the edge
# key are still checked by the API on every /internal call.
resource "aws_service_discovery_private_dns_namespace" "internal" {
  name = "${local.name}.internal"
  vpc  = module.network.vpc_id
  tags = local.tags
}

# Inline rules on the module's task security groups are authoritative, so a
# standalone rule against them would be removed on the next apply. These two
# extra groups carry only the gateway → API rule.
resource "aws_security_group" "api_internal" {
  #checkov:skip=CKV2_AWS_5:Attached to the ECS service through module.api extra_security_group_ids.
  name        = "${local.name}-api-internal"
  description = "API tasks: ingress from the gateway tasks inside the VPC"
  vpc_id      = module.network.vpc_id
  # Drata 8028 cannot resolve local.tags; keep inventory keys literal.
  tags = {
    ManagedBy   = "terraform"
    Environment = "dev"
    Region      = "eu-central-1"
    Service     = "kortix-api"
    Name        = "${local.name}-api-internal"
  }
}

resource "aws_security_group" "gateway_internal" {
  #checkov:skip=CKV2_AWS_5:Attached to the ECS service through module.gateway extra_security_group_ids.
  name        = "${local.name}-gateway-internal"
  description = "Gateway tasks: egress to the API tasks inside the VPC"
  vpc_id      = module.network.vpc_id
  # Drata 8028 cannot resolve local.tags; keep inventory keys literal.
  tags = {
    ManagedBy   = "terraform"
    Environment = "dev"
    Region      = "eu-central-1"
    Service     = "kortix-api"
    Name        = "${local.name}-gateway-internal"
  }
}

resource "aws_vpc_security_group_ingress_rule" "api_from_gateway" {
  security_group_id            = aws_security_group.api_internal.id
  referenced_security_group_id = aws_security_group.gateway_internal.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  description                  = "Gateway control-plane calls"
}

resource "aws_vpc_security_group_egress_rule" "gateway_to_api" {
  security_group_id            = aws_security_group.gateway_internal.id
  referenced_security_group_id = aws_security_group.api_internal.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  description                  = "Gateway control-plane calls"
}

# API task → API task on the container port. A socket-mode phone call's Telnyx
# stream and the client of its audio_url can land on different tasks; the task
# the client reached proxies it to the task that holds the stream, at the
# private address that task wrote to the call row (apps/api/src/channels/phone/media.ts).
resource "aws_vpc_security_group_ingress_rule" "api_from_api" {
  security_group_id            = aws_security_group.api_internal.id
  referenced_security_group_id = aws_security_group.api_internal.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  description                  = "Phone call audio between API tasks"
}

resource "aws_vpc_security_group_egress_rule" "api_to_api" {
  security_group_id            = aws_security_group.api_internal.id
  referenced_security_group_id = aws_security_group.api_internal.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  description                  = "Phone call audio between API tasks"
}

# ── DNS: this stack's origin hostnames ────────────────────────────────────────
# dev-api-euc1 / gateway-dev-euc1 → this root's ALBs. The dev-api Worker decides
# which origin serves dev-api.kortix.com, so these records never change at the
# switch-over.
module "dns" {
  source  = "../../modules/cloudflare-dns"
  count   = var.manage_dns ? 1 : 0
  zone_id = var.cloudflare_zone_id

  records = {
    dev-api-euc1 = {
      name    = "dev-api-euc1"
      type    = "CNAME"
      value   = module.api.alb_dns_name
      proxied = true
      ttl     = 1
    }
    gateway-dev-euc1 = {
      name    = "gateway-dev-euc1"
      type    = "CNAME"
      value   = module.gateway.alb_dns_name
      proxied = true
      ttl     = 1
    }
  }
}
