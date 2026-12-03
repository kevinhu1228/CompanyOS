# ── prod-eu-central-1 — prod's API/gateway in the EU (Frankfurt) ────────────
#
# Kortix moves every store of customer data from London (eu-west-2, UK) to
# Frankfurt (eu-central-1, EU). This root is prod's Frankfurt stack. It runs
# beside ../prod (London) until the switch, then replaces it. ../prod stays
# untouched: deploy-prod.yml applies it on every release, so its region must
# never change in place.
#
#   api-euc1.kortix.com     → Cloudflare (proxied) → ALB → API
#   gateway-euc1.kortix.com → Cloudflare (proxied) → ALB → gateway
#
# These are this stack's origin hostnames. The prod api-router Worker routes
# api.kortix.com and gateway.kortix.com to them once ACTIVE_BACKEND and
# GATEWAY_ACTIVE_BACKEND are "eu-central-1"
# (infra/cloudflare/workers/api-router). prod-eu-central-1/README.md has
# the steps for all three Frankfurt roots.
#
# Live since the EU move: api_task_count and gateway_task_count hold the live
# floors, and manage_dns writes this stack's own origin records.
#
# Naming: local.name is "kortix-prod-euc1". IAM role and S3 bucket names are
# account- or world-global, and the London stack owns the "kortix-prod" names.
#
# Sizes match ../prod: NAT per AZ, no Spot, worker 2 vCPU, gateway floor 3.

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
  name           = "kortix-prod-euc1"
  gateway_domain = "gateway-euc1.kortix.com"
  cloudflare_ip_ranges = [
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
    "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
    "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
    "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  ]
  tags = {
    Environment = "prod"
    Region      = "eu-central-1"
    Service     = "kortix-api"
    ManagedBy   = "terraform"
  }
}

# ── Network (VPC + public/private subnets + NAT) ──────────────────────────────
module "network" {
  source             = "../../modules/network"
  name               = local.name
  cidr               = "10.30.0.0/16" # distinct from the other roots: staging-euc1 10.34, dev-euc1 10.36, prod (London) 10.20
  az_count           = 2
  single_nat_gateway = false # prod: NAT per AZ for HA
  tags               = local.tags
}

# The env blob. The Frankfurt stack reads a Frankfurt copy of kortix-prod-env (same
# name, in eu-central-1), so no secret crosses regions at run time. Create it
# before the first apply (prod-eu-central-1/README.md, step 2).
# env_secret_arn overrides the lookup, for a plan before the copy exists.
data "aws_secretsmanager_secret" "env" {
  count = var.env_secret_arn == "" ? 1 : 0
  name  = "kortix-prod-env"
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
  source = "../../modules/project-snapshots-bucket"
  name   = "${local.name}-project-snapshots"
  tags   = local.tags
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
  # COMPLIANCE (the module default), like ../prod: nobody can delete an
  # archived week before its 365 days end.
  tags = local.tags
}

# ── TLS cert (ACM, DNS-validated via Cloudflare) ───────────────────────────────
# One *.kortix.com cert covers both origin hostnames. The wildcard's validation
# CNAME is already in the zone (environments/dev-us-east-2 validates against
# it), and ACM uses the same validation record in every region, so this root
# writes nothing to Cloudflare for the cert (manage_validation_records = false).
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

  image             = var.api_image
  container_port    = var.container_port
  certificate_arn   = one(module.certificate[*].certificate_arn)
  health_check_path = "/health/ready"
  environment = merge(var.api_environment, {
    LLM_GATEWAY_PROXY_TARGET = "https://${local.gateway_domain}"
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

  alb_ingress_cidrs = local.cloudflare_ip_ranges
  # API task → API task: a socket-mode phone call's audio (aws_security_group.api_peers).
  extra_security_group_ids = [aws_security_group.api_peers.id]

  # ../prod's API sizing: no Spot, HA floor 3 across two AZs at the switch
  # (api_task_count), CPU/memory/request target tracking up to 10 tasks.
  task_cpu                   = 1024
  task_memory                = 4096
  desired_count              = var.api_task_count
  min_capacity               = var.api_task_count
  max_capacity               = 10
  use_fargate_spot           = false
  cpu_target                 = 55
  memory_target              = 65
  requests_per_target_target = 600
  tags                       = local.tags

  # Scheduled jobs run on kortix-prod-euc1-worker, not on the API tasks
  # (modules/ecs-api var.worker), sized like ../prod's worker. ecs-deploy.sh
  # --service worker rolls it before the API.
  worker = {
    task_cpu           = 2048
    task_memory        = 4096
    metric_environment = "prod"
    alarm_topic_arn    = local.alarm_topic_arn
  }
}

# ── API task → API task inside the VPC ────────────────────────────────────────
# A socket-mode phone call's Telnyx stream and the client of its audio_url can
# land on different API tasks; the task the client reached proxies it to the
# task that holds the stream, at the private address that task wrote to the
# call row (apps/api/src/channels/phone/media.ts). Inline rules on the module's
# task security group are authoritative, so this extra group carries the rule.
resource "aws_security_group" "api_peers" {
  #checkov:skip=CKV2_AWS_5:Attached to the ECS service through module.api extra_security_group_ids.
  name        = "${local.name}-api-peers"
  description = "API tasks: phone call audio between API tasks inside the VPC"
  vpc_id      = module.network.vpc_id
  # Drata 8028 cannot resolve local.tags; keep inventory keys literal.
  tags = {
    ManagedBy   = "terraform"
    Environment = "prod"
    Region      = "eu-central-1"
    Service     = "kortix-api"
    Name        = "${local.name}-api-peers"
  }
}

resource "aws_vpc_security_group_ingress_rule" "api_from_api" {
  security_group_id            = aws_security_group.api_peers.id
  referenced_security_group_id = aws_security_group.api_peers.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  description                  = "Phone call audio between API tasks"
}

resource "aws_vpc_security_group_egress_rule" "api_to_api" {
  security_group_id            = aws_security_group.api_peers.id
  referenced_security_group_id = aws_security_group.api_peers.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  description                  = "Phone call audio between API tasks"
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
  environment       = merge(var.gateway_environment, { KORTIX_API_URL = "https://api.kortix.com" })
  secrets           = var.api_secrets
  secrets_blob_arn  = local.env_secret_arn

  alb_ingress_cidrs = local.cloudflare_ip_ranges

  # ../prod's gateway: on-demand (the LLM path), floor 3 at the switch
  # (gateway_task_count). deregistration_delay + stop_timeout let a draining
  # task finish its in-flight streams.
  task_cpu                   = 1024
  task_memory                = 2048
  desired_count              = var.gateway_task_count
  min_capacity               = var.gateway_task_count
  max_capacity               = 20
  use_fargate_spot           = false
  deregistration_delay       = 300
  stop_timeout               = 120
  requests_per_target_target = 120
  tags                       = local.tags
}

# ── DNS: this stack's origin hostnames ────────────────────────────────────────
# The prod api-router Worker decides which origin serves api.kortix.com and
# gateway.kortix.com, so these records never change at the switch-over.
module "dns" {
  source  = "../../modules/cloudflare-dns"
  count   = var.manage_dns ? 1 : 0
  zone_id = var.cloudflare_zone_id

  records = {
    api-euc1 = {
      name    = "api-euc1"
      type    = "CNAME"
      value   = module.api.alb_dns_name
      proxied = true
      ttl     = 1
    }
    gateway-euc1 = {
      name    = "gateway-euc1"
      type    = "CNAME"
      value   = module.gateway.alb_dns_name
      proxied = true
      ttl     = 1
    }
  }
}

# The EU move created these two origin records through the Cloudflare API on
# 2026-12-03, before manage_dns was true. Import adopts them; an apply never
# deletes and recreates the live origin.
import {
  to = module.dns[0].cloudflare_record.this["api-euc1"]
  id = "af378d3df4e4dd5052a1fcbf263b685d/13b6b2e6e341b9596b0de7e7c8aad444"
}

import {
  to = module.dns[0].cloudflare_record.this["gateway-euc1"]
  id = "af378d3df4e4dd5052a1fcbf263b685d/7333e877ba234268569ea987dd7b41bc"
}
