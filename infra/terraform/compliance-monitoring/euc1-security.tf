# eu-central-1 (Frankfurt) runs the EU stacks after the move from London and
# Ohio: environments/prod-eu-central-1, staging-eu-central-1 and
# dev-eu-central-1. Keep its edge, alerting, and backup-failure controls
# equivalent to the eu-west-2 and us-east-2 controls (use2-security.tf is the
# template).
#
# Apply this before the first apply of a Frankfurt root: those roots read
# kortix-compliance-alerts (aws_sns_topic.euc1_alerts) by name. The VPC
# controls below find the VPCs by tag, so they apply to each root's VPC on the
# next apply after it exists.

data "aws_lbs" "euc1" {
  provider = aws.euc1
}

locals {
  euc1_albs = {
    for arn in data.aws_lbs.euc1.arns : arn => {
      name      = split("/", arn)[2]
      dimension = replace(arn, "/^.*:loadbalancer\\//", "")
    }
  }
  # A web ALB (*-web-alb) associates its own WAF (environments/dev-web-us-east-2
  # does so in us-east-2), so it is left out here.
  euc1_compliance_waf_albs = {
    for arn, alb in local.euc1_albs : arn => alb
    if !endswith(alb.name, "-web-alb")
  }
  # SQS queues monitored below: module capture_store of each Frankfurt root
  # (modules/capture-store/main.tf composes the names from the root's `name`).
  # Full queue names in the alarm names, because three environments share this
  # region (sqs-message-age.tf does the same for eu-west-2).
  euc1_sqs_queues = toset([
    "kortix-prod-euc1-capture-store-manifests",
    "kortix-prod-euc1-capture-store-manifests-dlq",
    "kortix-staging-euc1-capture-store-manifests",
    "kortix-staging-euc1-capture-store-manifests-dlq",
    "kortix-dev-euc1-capture-store-manifests",
    "kortix-dev-euc1-capture-store-manifests-dlq",
  ])
}

# ── Regional alert delivery ──────────────────────────────────────────────────

data "aws_iam_policy_document" "euc1_alerts_kms" {
  # checkov:skip=CKV_AWS_109:The account-root statement is the KMS key control plane. Service principals receive data-key operations only.
  # checkov:skip=CKV_AWS_111:The account root must administer this KMS key. Publishing services are restricted by SourceAccount; SNS delivery decrypt cannot be scoped because delivery calls present no caller context.
  # checkov:skip=CKV_AWS_356:KMS key policies require Resource "*" because the key ARN does not exist during policy evaluation.
  statement {
    sid       = "EnableAccountAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid = "AllowComplianceAlertServices"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]
    resources = ["*"]
    principals {
      type = "Service"
      identifiers = [
        "cloudwatch.amazonaws.com",
        "events.amazonaws.com",
      ]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }

  # SNS decrypts each message just before delivering it to a subscription,
  # so the encrypted topic cannot reach its Lambda or email subscribers
  # unless the key policy allows the SNS service principal (see "Allow
  # access for Key User (SNS Service Principal)" in the Amazon SNS KMS
  # documentation).
  statement {
    sid       = "AllowSNSDeliveryDecryption"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["sns.amazonaws.com"]
    }
  }
}

resource "aws_kms_key" "euc1_alerts" {
  provider                = aws.euc1
  description             = "Encrypts eu-central-1 compliance alert notifications"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.euc1_alerts_kms.json
  tags = {
    ManagedBy  = "terraform"
    Stack      = "compliance-monitoring"
    Compliance = "soc2"
  }
}

resource "aws_kms_alias" "euc1_alerts" {
  provider      = aws.euc1
  name          = "alias/kortix-compliance-alerts"
  target_key_id = aws_kms_key.euc1_alerts.key_id
}

resource "aws_sns_topic" "euc1_alerts" {
  provider          = aws.euc1
  name              = "kortix-compliance-alerts"
  kms_master_key_id = aws_kms_key.euc1_alerts.arn
  tags = {
    ManagedBy  = "terraform"
    Stack      = "compliance-monitoring"
    Compliance = "soc2"
  }
}

data "aws_iam_policy_document" "euc1_alerts" {
  statement {
    sid       = "AllowDrataSubscriptionInspection"
    actions   = ["SNS:GetTopicAttributes", "SNS:ListSubscriptionsByTopic"]
    resources = [aws_sns_topic.euc1_alerts.arn]
    principals {
      type        = "AWS"
      identifiers = [local.drata_autopilot_role_arn]
    }
  }

  statement {
    sid = "TopicOwnerAdministration"
    actions = [
      "SNS:AddPermission",
      "SNS:DeleteTopic",
      "SNS:GetTopicAttributes",
      "SNS:ListSubscriptionsByTopic",
      "SNS:Publish",
      "SNS:RemovePermission",
      "SNS:SetTopicAttributes",
      "SNS:Subscribe",
    ]
    resources = [aws_sns_topic.euc1_alerts.arn]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid       = "AllowEventBridgeComplianceAlerts"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.euc1_alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:events:eu-central-1:${local.account_id}:rule/kortix-*failures"]
    }
  }

  statement {
    sid       = "AllowCloudWatchAlarmPublish"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.euc1_alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:cloudwatch:eu-central-1:${local.account_id}:alarm:*"]
    }
  }
}

resource "aws_sns_topic_policy" "euc1_alerts" {
  provider = aws.euc1
  arn      = aws_sns_topic.euc1_alerts.arn
  policy   = data.aws_iam_policy_document.euc1_alerts.json
}

# Drata DCF-86 also requires every ALB alarm action topic to hold at least one
# subscription, and eu-central-1's topic had none (the us-west-2 and eu-west-2
# topics carry confirmed email subscriptions managed outside Terraform). An
# email endpoint stays PendingConfirmation until a human confirms the SNS
# email, so confirmation remains a human step after apply.
resource "aws_sns_topic_subscription" "euc1_alerts_email" {
  provider  = aws.euc1
  topic_arn = aws_sns_topic.euc1_alerts.arn
  protocol  = "email"
  endpoint  = "marko@kortix.com"
}

# ── WAF and ALB monitoring ────────────────────────────────────────────────────

resource "aws_wafv2_web_acl" "euc1" {
  provider    = aws.euc1
  name        = "kortix-alb-waf"
  description = "Regional WAF for Kortix production ALBs"
  scope       = "REGIONAL"

  default_action {
    allow {}
  }

  rule {
    name     = "AWS-Common"
    priority = 1
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"

        dynamic "rule_action_override" {
          for_each = toset([
            "CrossSiteScripting_BODY",
            "EC2MetaDataSSRF_BODY",
            "GenericLFI_BODY",
            "GenericRFI_BODY",
            "SizeRestrictions_BODY",
            # Setup-link tokens (/v1/setup-links/{secret,connectors}/ksl_…) are
            # encrypted envelopes that grow with the requested fields and pass
            # 1024 bytes of path; Block returned a CORS-less 403 to the intake
            # page. The ALB still caps the request line.
            "SizeRestrictions_URIPATH",
          ])
          content {
            name = rule_action_override.value
            action_to_use {
              count {}
            }
          }
        }

        # OAuth 2.0 public clients use loopback redirect URIs. Exclude only this
        # protocol-defined query value from the common managed rule group. The
        # API still validates the complete registered redirect URI.
        scope_down_statement {
          not_statement {
            statement {
              and_statement {
                statement {
                  byte_match_statement {
                    field_to_match {
                      method {}
                    }
                    positional_constraint = "EXACTLY"
                    search_string         = "GET"
                    text_transformation {
                      priority = 0
                      type     = "NONE"
                    }
                  }
                }

                statement {
                  byte_match_statement {
                    field_to_match {
                      uri_path {}
                    }
                    positional_constraint = "EXACTLY"
                    search_string         = "/v1/oauth/authorize"
                    text_transformation {
                      priority = 0
                      type     = "NONE"
                    }
                  }
                }

                statement {
                  regex_match_statement {
                    field_to_match {
                      single_query_argument {
                        name = "redirect_uri"
                      }
                    }
                    regex_string = "^http://(localhost|127\\.0\\.0\\.1)"
                    text_transformation {
                      priority = 0
                      type     = "URL_DECODE"
                    }
                    text_transformation {
                      priority = 1
                      type     = "LOWERCASE"
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "common"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWS-KnownBadInputs"
    priority = 2
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
        vendor_name = "AWS"

        dynamic "rule_action_override" {
          for_each = toset([
            "JavaDeserializationRCE_BODY",
            "Log4JRCE_BODY",
            "ReactJSRCE_BODY",
          ])
          content {
            name = rule_action_override.value
            action_to_use {
              count {}
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "badinputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWS-IpReputation"
    priority = 3
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAmazonIpReputationList"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "iprep"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "kortix-alb-waf"
    sampled_requests_enabled   = true
  }

  tags = local.tags
}

resource "aws_wafv2_web_acl_association" "euc1" {
  provider     = aws.euc1
  for_each     = local.euc1_compliance_waf_albs
  resource_arn = each.key
  web_acl_arn  = aws_wafv2_web_acl.euc1.arn
}

data "aws_iam_policy_document" "euc1_logs_kms" {
  # checkov:skip=CKV_AWS_109:The account-root statement is the KMS key control plane. CloudWatch Logs receives cryptographic operations only.
  # checkov:skip=CKV_AWS_111:The account root must administer this KMS key. Log access is restricted by encryption context.
  # checkov:skip=CKV_AWS_356:KMS key policies require Resource "*" because the key ARN does not exist during policy evaluation.
  statement {
    sid       = "EnableAccountAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid = "AllowCloudWatchLogs"
    actions = [
      "kms:Decrypt",
      "kms:Encrypt",
      "kms:GenerateDataKey",
      "kms:ReEncryptFrom",
      "kms:ReEncryptTo",
    ]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["logs.eu-central-1.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "kms:EncryptionContext:aws:logs:arn"
      values   = ["arn:aws:logs:eu-central-1:${local.account_id}:log-group:*"]
    }
  }
}

resource "aws_kms_key" "euc1_logs" {
  provider                = aws.euc1
  description             = "Encrypts eu-central-1 compliance logs"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.euc1_logs_kms.json
  tags = {
    ManagedBy  = "terraform"
    Stack      = "compliance-monitoring"
    Compliance = "soc2"
  }
}

resource "aws_kms_alias" "euc1_logs" {
  provider      = aws.euc1
  name          = "alias/kortix-compliance-logs"
  target_key_id = aws_kms_key.euc1_logs.key_id
}

resource "aws_cloudwatch_log_group" "euc1_waf" {
  provider          = aws.euc1
  name              = "aws-waf-logs-kortix-alb-waf"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.euc1_logs.arn
  tags              = local.tags
}

resource "aws_wafv2_web_acl_logging_configuration" "euc1" {
  provider                = aws.euc1
  resource_arn            = aws_wafv2_web_acl.euc1.arn
  log_destination_configs = [aws_cloudwatch_log_group.euc1_waf.arn]
}

# DCF-406: every VPC carries a flow log. Drata test 233 (CIS 5.4): every
# default security group allows no traffic. The Frankfurt VPCs are found by
# their Name tag (modules/network: "<name>-vpc"), so this root plans cleanly
# before any of them exists and covers each one on the next apply after it does.
data "aws_vpcs" "euc1" {
  provider = aws.euc1
  filter {
    name   = "tag:Name"
    values = ["kortix-prod-euc1-vpc", "kortix-staging-euc1-vpc", "kortix-dev-euc1-vpc"]
  }
}

data "aws_vpc" "euc1" {
  provider = aws.euc1
  for_each = toset(data.aws_vpcs.euc1.ids)
  id       = each.value
}

resource "aws_cloudwatch_log_group" "euc1_flow_logs" {
  provider          = aws.euc1
  name              = "/vpc/flowlogs"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.euc1_logs.arn
  tags              = local.tags
}

resource "aws_flow_log" "euc1" {
  provider             = aws.euc1
  for_each             = data.aws_vpc.euc1
  iam_role_arn         = data.aws_iam_role.flow_logs.arn
  log_destination      = aws_cloudwatch_log_group.euc1_flow_logs.arn
  log_destination_type = "cloud-watch-logs"
  traffic_type         = "ALL"
  vpc_id               = each.key
  tags                 = merge(local.tags, { Name = "${each.value.tags["Name"]}-flow-log" })
}

# Nothing attaches a default security group; every ECS service carries its own.
resource "aws_default_security_group" "euc1" {
  provider = aws.euc1
  for_each = data.aws_vpc.euc1
  vpc_id   = each.key

  ingress = []
  egress  = []

  tags = {
    ManagedBy  = "terraform"
    Stack      = "compliance-monitoring"
    Compliance = "soc2"
    Name       = "${trimsuffix(each.value.tags["Name"], "-vpc")}-default"
  }
}

resource "aws_cloudwatch_metric_alarm" "euc1_target_response_time" {
  provider            = aws.euc1
  for_each            = local.euc1_albs
  alarm_name          = "kortix-alb-${each.value.name}-target-response-time"
  alarm_description   = "SOC2 DCF-86: ALB target response time is elevated"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = { LoadBalancer = each.value.dimension }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 30
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_alerts.arn]
  tags                = local.alarm_tags
}

resource "aws_cloudwatch_metric_alarm" "euc1_elb_5xx" {
  provider            = aws.euc1
  for_each            = local.euc1_albs
  alarm_name          = "kortix-alb-${each.value.name}-elb-5xx"
  alarm_description   = "SOC2 DCF-86: ALB server errors detected"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  dimensions          = { LoadBalancer = each.value.dimension }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_alerts.arn]
  tags                = local.alarm_tags
}

resource "aws_cloudwatch_metric_alarm" "euc1_unhealthy_hosts" {
  provider            = aws.euc1
  for_each            = local.euc1_albs
  alarm_name          = "kortix-alb-${each.value.name}-unhealthy-hosts"
  alarm_description   = "SOC2 DCF-86: ALB has unhealthy targets"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  dimensions          = { LoadBalancer = each.value.dimension }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_alerts.arn]
  tags                = local.alarm_tags

  # The alb_alarm_reconciler Lambda (functions/alb_alarm_reconciler.py) owns the
  # dimensions of this alarm: it writes {TargetGroup, LoadBalancer}, because
  # UnHealthyHostCount has no LoadBalancer-only series. Terraform manages the
  # alarm but must not reset the dimensions to the LoadBalancer-only set, which
  # reads no data and so never fires (treat_missing_data = notBreaching).
  lifecycle {
    ignore_changes = [dimensions]
  }
}

# ── SQS manifest queue monitoring (Drata test 115) ───────────────────────────
# Drata test 115 (DCF-86): every SQS queue needs an ApproximateAgeOfOldestMessage
# alarm that notifies a subscribed SNS topic. Same thresholds as the eu-central-1
# and eu-west-2 alarms.
resource "aws_cloudwatch_metric_alarm" "euc1_sqs_oldest_message_age" {
  provider            = aws.euc1
  for_each            = local.euc1_sqs_queues
  alarm_name          = "${each.key}-oldest-message-age"
  alarm_description   = "SOC2 DCF-86: SQS manifest queue message age is elevated"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = each.key }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 900
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.euc1_alerts.arn]
  tags                = local.alarm_tags

}

# ── Backup failure monitoring ─────────────────────────────────────────────────

resource "aws_cloudwatch_event_rule" "euc1_backup_failures" {
  provider      = aws.euc1
  name          = "kortix-backup-job-failures"
  description   = "Alert on failed, aborted, or expired AWS Backup jobs"
  event_pattern = local.backup_failure_pattern
  tags          = merge(local.tags, { Control = "DCF-99" })
}

resource "aws_cloudwatch_event_rule" "euc1_snapshot_failures" {
  provider      = aws.euc1
  name          = "kortix-ebs-snapshot-failures"
  description   = "Alert on failed EBS snapshot operations"
  event_pattern = local.snapshot_failure_pattern
  tags          = merge(local.tags, { Control = "DCF-99" })
}

resource "aws_cloudwatch_event_target" "euc1_backup_failures" {
  provider  = aws.euc1
  rule      = aws_cloudwatch_event_rule.euc1_backup_failures.name
  target_id = "compliance-sns"
  arn       = aws_sns_topic.euc1_alerts.arn
}

resource "aws_cloudwatch_event_target" "euc1_snapshot_failures" {
  provider  = aws.euc1
  rule      = aws_cloudwatch_event_rule.euc1_snapshot_failures.name
  target_id = "compliance-sns"
  arn       = aws_sns_topic.euc1_alerts.arn
}

# ── DCF-86 ALB alarm reconciler and alert logger (same as us-east-2) ─────────
# alb-alarm-reconciler.tf and compliance-alerts-logger.tf hold the shared
# archive, role and policy. These are the eu-central-1 copies of their
# regional resources.

#trivy:ignore:AVD-AWS-0017 Non-secret operational metadata; CloudWatch's AWS-managed encryption is sufficient (same rationale as the CKV_AWS_158 skip).
resource "aws_cloudwatch_log_group" "euc1_alb_alarm_reconciler" {
  # checkov:skip=CKV_AWS_158: Logs contain only ALB names and reconciliation counts; CloudWatch's AWS-managed encryption is sufficient for this non-secret operational metadata.
  provider          = aws.euc1
  name              = "/aws/lambda/${local.alb_alarm_reconciler_name}"
  retention_in_days = 365
  tags              = local.tags
}

resource "aws_lambda_function" "euc1_alb_alarm_reconciler" {
  # checkov:skip=CKV_AWS_117: This regional AWS control-plane function needs public AWS API endpoints only; a VPC would add NAT dependency and reduce repair reliability.
  # checkov:skip=CKV_AWS_116: EventBridge retries failed delivery and the five-minute schedule is the durable retry path.
  # checkov:skip=CKV_AWS_173: The sole environment value is a public SNS ARN, not a secret; Lambda still encrypts it with the AWS-managed key.
  # checkov:skip=CKV_AWS_272: Terraform verifies the immutable archive hash and deploys this repository-owned source directly; no external artifact is accepted.
  provider                       = aws.euc1
  function_name                  = local.alb_alarm_reconciler_name
  description                    = "Reconciles DCF-86 alarms for every application load balancer"
  filename                       = data.archive_file.alb_alarm_reconciler.output_path
  source_code_hash               = data.archive_file.alb_alarm_reconciler.output_base64sha256
  role                           = aws_iam_role.ec2_cpu_reconciler.arn
  handler                        = "alb_alarm_reconciler.lambda_handler"
  runtime                        = "python3.13"
  timeout                        = 30
  reserved_concurrent_executions = 1
  environment {
    variables = { ALERT_TOPIC_ARN = aws_sns_topic.euc1_alerts.arn }
  }
  tracing_config {
    mode = "Active"
  }
  tags = merge(local.tags, local.alarm_tags)
  depends_on = [
    aws_cloudwatch_log_group.euc1_alb_alarm_reconciler,
    aws_iam_role_policy.ec2_cpu_reconciler,
  ]
}

resource "aws_cloudwatch_event_rule" "euc1_alb_alarm_reconcile_schedule" {
  provider            = aws.euc1
  name                = "kortix-alb-alarm-reconcile-schedule"
  description         = "Repair missing or drifted DCF-86 ALB alarms"
  schedule_expression = "rate(5 minutes)"
  tags                = local.tags
}

resource "aws_cloudwatch_event_target" "euc1_alb_alarm_reconcile_schedule" {
  provider = aws.euc1
  rule     = aws_cloudwatch_event_rule.euc1_alb_alarm_reconcile_schedule.name
  arn      = aws_lambda_function.euc1_alb_alarm_reconciler.arn
}

resource "aws_lambda_permission" "euc1_alb_alarm_reconcile_schedule" {
  provider      = aws.euc1
  statement_id  = "AllowScheduledAlbReconciliation"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.euc1_alb_alarm_reconciler.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.euc1_alb_alarm_reconcile_schedule.arn
}

#trivy:ignore:AVD-AWS-0017 Non-secret operational metadata; CloudWatch's AWS-managed encryption is sufficient (same rationale as the CKV_AWS_158 skip).
resource "aws_cloudwatch_log_group" "euc1_compliance_alerts_logger" {
  # checkov:skip=CKV_AWS_158: Logs contain only the SNS compliance alert payloads that also reach the human email channel; CloudWatch's AWS-managed encryption is sufficient for this non-secret operational metadata.
  provider          = aws.euc1
  name              = "/aws/lambda/${local.compliance_alerts_logger_name}"
  retention_in_days = 365
  tags              = local.tags
}

resource "aws_lambda_function" "euc1_compliance_alerts_logger" {
  # checkov:skip=CKV_AWS_117: This regional AWS control-plane function needs public AWS API endpoints only; a VPC would add NAT dependency and reduce alert delivery reliability.
  # checkov:skip=CKV_AWS_116: SNS retries failed asynchronous invocations with backoff, and the human email subscription remains the primary alert channel; CloudWatch Logs is the secondary durable record.
  # checkov:skip=CKV_AWS_272: Terraform verifies the immutable archive hash and deploys this repository-owned source directly; no external artifact is accepted.
  provider                       = aws.euc1
  function_name                  = local.compliance_alerts_logger_name
  description                    = "Logs DCF-86 compliance alerts to durable CloudWatch Logs"
  filename                       = data.archive_file.compliance_alerts_logger.output_path
  source_code_hash               = data.archive_file.compliance_alerts_logger.output_base64sha256
  role                           = aws_iam_role.compliance_alerts_logger.arn
  handler                        = "compliance_alerts_logger.lambda_handler"
  runtime                        = "python3.13"
  timeout                        = 30
  reserved_concurrent_executions = 1
  tracing_config {
    mode = "Active"
  }
  tags = merge(local.tags, local.alarm_tags)
  depends_on = [
    aws_cloudwatch_log_group.euc1_compliance_alerts_logger,
    aws_iam_role_policy.compliance_alerts_logger,
  ]
}

resource "aws_lambda_permission" "euc1_compliance_alerts" {
  provider      = aws.euc1
  statement_id  = "AllowComplianceAlertDelivery"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.euc1_compliance_alerts_logger.function_name
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.euc1_alerts.arn
}

resource "aws_sns_topic_subscription" "euc1_alerts_lambda" {
  provider  = aws.euc1
  topic_arn = aws_sns_topic.euc1_alerts.arn
  protocol  = "lambda"
  endpoint  = aws_lambda_function.euc1_compliance_alerts_logger.arn
}
