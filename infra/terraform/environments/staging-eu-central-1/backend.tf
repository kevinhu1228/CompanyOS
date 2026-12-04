# State lives in the bucket of the region this root's resources live in
# (security-baseline/terraform-state-euc1.tf). S3 native locking
# (use_lockfile) replaces the DynamoDB lock table; objects are encrypted with
# the bucket's CMK.
terraform {
  backend "s3" {
    bucket       = "kortix-terraform-state-eu-central-1-935064898258"
    key          = "staging-eu-central-1/ecs-api.tfstate"
    region       = "eu-central-1"
    encrypt      = true
    kms_key_id   = "alias/kortix-terraform-state-eu-central-1"
    use_lockfile = true
  }
}
