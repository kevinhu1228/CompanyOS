variable "aws_region" {
  description = "AWS region for prod's API/gateway stack in the EU (Frankfurt). Colocated with the prod Supabase database (see database_region)."
  type        = string
  default     = "eu-central-1"
}

variable "database_region" {
  description = <<-EOT
    AWS region of the prod DATABASE_URL secret (the Frankfurt Supabase
    project prod's API talks to after the move). Declared explicitly,
    independent of aws_region, so
    infra/terraform/scripts/test_region_colocation.py can assert the two
    agree with no AWS credentials.
  EOT
  type        = string
  default     = "eu-central-1"

  validation {
    condition     = var.database_region == var.aws_region
    error_message = "prod-eu-central-1 exists to colocate the API with the database. database_region must equal aws_region here."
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
  description = "Container image for the API."
  type        = string
  default     = "kortix/kortix-api:latest"
}

variable "gateway_image" {
  description = "Container image for the gateway (LLM proxy)."
  type        = string
  default     = "kortix/kortix-gateway:latest"
}

variable "gateway_environment" {
  description = "Non-secret env vars for the gateway container."
  type        = map(string)
  default     = {}
}

variable "container_port" {
  description = "Port the API container listens on. Matches ../prod's 8000."
  type        = number
  default     = 8000
}

variable "api_environment" {
  description = "Non-secret env vars for the API container."
  type        = map(string)
  default     = {}
}

variable "api_secrets" {
  description = "Secret env vars: name -> Secrets Manager ARN. Empty on purpose — see ../dev-us-east-2/variables.tf's api_secrets comment; this root relies entirely on secrets_blob_arn."
  type        = map(string)
  default     = {}
}

variable "enable_https" {
  description = "Compliance guard. Must remain true; ECS ALBs are HTTPS-only."
  type        = bool
  default     = true

  validation {
    condition     = var.enable_https
    error_message = "enable_https must remain true; ECS ALBs are HTTPS-only."
  }
}

variable "manage_dns" {
  description = <<-EOT
    Manage this stack's origin records (api-euc1 / gateway-euc1), which
    point at this root's ALBs. New hostnames only: api.kortix.com and
    gateway.kortix.com move at the switch through the api-router
    Worker (ACTIVE_BACKEND), never through this root.
  EOT
  type        = bool
  default     = true
}

variable "api_task_count" {
  description = <<-EOT
    API task floor (desired_count and min_capacity). 0 while the stack is
    built and verified; 3 (the London value, two AZs) at the switch.
    Autoscaling adds tasks up to 10. Each API task holds up to 9 database
    connections; size the Frankfurt database's pool for 10 tasks + worker.
  EOT
  type        = number
  default     = 3
}

variable "env_secret_arn" {
  description = <<-EOT
    ARN of the eu-central-1 copy of kortix-prod-env. Empty = look it up by name.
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
  default     = 3
}
