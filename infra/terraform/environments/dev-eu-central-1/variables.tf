variable "aws_region" {
  description = "AWS region for dev's API/gateway stack in the EU (Frankfurt). Colocated with the dev Supabase database (see database_region)."
  type        = string
  default     = "eu-central-1"
}

variable "database_region" {
  description = <<-EOT
    AWS region of the dev DATABASE_URL secret (the Frankfurt Supabase project
    dev's API talks to after the move). Declared explicitly, independent of
    aws_region, so infra/terraform/scripts/test_region_colocation.py can
    assert the two agree with no AWS credentials.
  EOT
  type        = string
  default     = "eu-central-1"

  validation {
    condition     = var.database_region == var.aws_region
    error_message = "dev-eu-central-1 exists to colocate the API with the database. database_region must equal aws_region here."
  }
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID for kortix.com. Supply via TF_VAR_cloudflare_zone_id."
  type        = string
  default     = "af378d3df4e4dd5052a1fcbf263b685d"
}

variable "cloudflare_api_token" {
  description = "Cloudflare scoped API token (= CLOUDFLARE_API_TOKEN secret). Supply via TF_VAR_cloudflare_api_token."
  type        = string
  default     = ""
  sensitive   = true
}

variable "cloudflare_email" {
  description = "Cloudflare account email (for global-API-key auth, when no scoped token is used)."
  type        = string
  default     = ""
}

variable "cloudflare_api_key" {
  description = "Cloudflare global API key (alternative to a scoped token). Supply via TF_VAR_cloudflare_api_key."
  type        = string
  default     = ""
  sensitive   = true
}

variable "api_image" {
  description = "Container image for the API. deploy-dev.yml supplies the freshly built kortix/kortix-api:dev-<sha8> tag at apply time."
  type        = string
  default     = "kortix/kortix-api:dev-latest"
}

variable "gateway_image" {
  description = "Container image for the gateway (LLM proxy)."
  type        = string
  default     = "kortix/kortix-gateway:dev-latest"
}

variable "gateway_environment" {
  description = "Non-secret env vars for the gateway container."
  type        = map(string)
  default     = {}
}

variable "container_port" {
  description = "Port the API container listens on. Matches ../dev's 8008 so the same image/task-def shape works unchanged."
  type        = number
  default     = 8008
}

variable "api_environment" {
  description = "Non-secret env vars for the API container."
  type        = map(string)
  default     = {}
}

variable "api_secrets" {
  description = <<-EOT
    Secret env vars: name -> Secrets Manager ARN. Left empty on purpose.

    modules/ecs-api reads var.secrets only when secrets_blob_arn is unset, and
    main.tf always passes secrets_blob_arn. ecs-deploy.sh wires every key from
    the kortix-dev-env blob at deploy time. A literal name -> ARN map here
    would be inert and would go stale the next time a key is added to the
    secret, so this root relies entirely on secrets_blob_arn /
    data.aws_secretsmanager_secret.env.
  EOT
  type        = map(string)
  default     = {}
}

variable "enable_https" {
  description = "Compliance guard for the existing ACM module state address. Must remain true; ECS ALBs are HTTPS-only."
  type        = bool
  default     = true

  validation {
    condition     = var.enable_https
    error_message = "enable_https must remain true; ECS ALBs are HTTPS-only."
  }
}

variable "manage_dns" {
  description = <<-EOT
    Manage this stack's origin records (dev-api-euc1 / gateway-dev-euc1),
    which point at this root's ALBs. New hostnames only: dev-api.kortix.com
    moves at the switch through the api-router Worker, never through this
    root. false = leave DNS untouched.
  EOT
  type        = bool
  default     = true
}

variable "api_task_count" {
  description = <<-EOT
    API task floor (desired_count and min_capacity). 0 while the stack is
    built and verified; 2 (the Ohio value) at the switch. Autoscaling adds
    tasks up to 6.
  EOT
  type        = number
  default     = 2
}

variable "env_secret_arn" {
  description = <<-EOT
    ARN of the eu-central-1 copy of kortix-dev-env. Empty = look it up by name.
    Pass a value only to plan before the copy exists.
  EOT
  type        = string
  default     = ""
}

variable "alarm_topic_arn" {
  description = <<-EOT
    ARN of the eu-central-1 kortix-compliance-alerts topic. Empty = look it up
    by name (compliance-monitoring/euc1-security.tf creates it).
  EOT
  type        = string
  default     = ""
}

variable "ses_send_region" {
  description = <<-EOT
    Region the task role may send SES email from. Must equal AWS_SES_REGION in
    the env blob. eu-central-1 since the EU move: the kortix.com and kortix.ai
    identities are verified there and the account has production access.
  EOT
  type        = string
  default     = "eu-central-1"
}

variable "gateway_task_count" {
  description = <<-EOT
    Gateway task floor (desired_count and min_capacity). 0 while the stack
    is built and verified; set the environment's live value at the switch.
  EOT
  type        = number
  default     = 2
}
