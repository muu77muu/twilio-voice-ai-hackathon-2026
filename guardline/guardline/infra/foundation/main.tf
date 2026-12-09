# Stage 1 — foundation: stateful resources that outlive app deploys.
#   * One DynamoDB table (single-table design). PROVISIONED 10 RCU / 10 WCU by default
#     stays within the AWS always-free tier (25 RCU / 25 WCU per account).
# Secrets are NOT managed here (they'd end up in state). The pipeline's "secrets" stage
# writes them to SSM Parameter Store under the prefix output below.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  # Partial config: bucket/key/region are passed with -backend-config by the pipeline.
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = var.project, Environment = var.env, ManagedBy = "terraform", Stage = "foundation" }
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "project" {
  type    = string
  default = "guardline"
}

variable "env" {
  type    = string
  default = "dev"
}

variable "billing_mode" {
  description = "PROVISIONED (free tier) or PAY_PER_REQUEST."
  type        = string
  default     = "PROVISIONED"
  validation {
    condition     = contains(["PROVISIONED", "PAY_PER_REQUEST"], var.billing_mode)
    error_message = "billing_mode must be PROVISIONED or PAY_PER_REQUEST."
  }
}

variable "read_capacity" {
  type    = number
  default = 10
}

variable "write_capacity" {
  type    = number
  default = 10
}

variable "deletion_protection" {
  description = "Protects call history from accidental destroy. The destroy workflow turns it off first when asked to wipe everything."
  type        = bool
  default     = false
}

resource "aws_dynamodb_table" "main" {
  name           = "${var.project}-${var.env}"
  billing_mode   = var.billing_mode
  read_capacity  = var.billing_mode == "PROVISIONED" ? var.read_capacity : null
  write_capacity = var.billing_mode == "PROVISIONED" ? var.write_capacity : null
  hash_key       = "pk"
  range_key      = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption { enabled = true }
  deletion_protection_enabled = var.deletion_protection
}

output "table_name" {
  value = aws_dynamodb_table.main.name
}

output "table_arn" {
  value = aws_dynamodb_table.main.arn
}

output "ssm_prefix" {
  value = "/${var.project}/${var.env}"
}
