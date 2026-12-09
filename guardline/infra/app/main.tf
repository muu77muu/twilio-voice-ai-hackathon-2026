# Stage 2 — app: Lambdas + API Gateway (WebSocket for ConversationRelay, HTTP for webhooks).
# Depends on stage 1 (foundation) via remote state.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = var.project, Environment = var.env, ManagedBy = "terraform", Stage = "app" }
  }
}

data "terraform_remote_state" "foundation" {
  backend = "s3"
  config = {
    bucket = var.state_bucket
    key    = "${var.project}/${var.env}/foundation.tfstate"
    region = var.region
  }
}

data "aws_caller_identity" "current" {}

locals {
  name       = "${var.project}-${var.env}"
  table_name = data.terraform_remote_state.foundation.outputs.table_name
  table_arn  = data.terraform_remote_state.foundation.outputs.table_arn
  ssm_prefix = data.terraform_remote_state.foundation.outputs.ssm_prefix

  ws_url          = "${aws_apigatewayv2_api.ws.api_endpoint}/${var.env}"
  ws_callback_url = "https://${aws_apigatewayv2_api.ws.id}.execute-api.${var.region}.amazonaws.com/${var.env}"
  http_base_url   = aws_apigatewayv2_api.http.api_endpoint

  common_env = {
    APP_NAME             = var.app_name
    TABLE_NAME           = local.table_name
    SSM_PREFIX           = local.ssm_prefix
    WS_URL               = local.ws_url
    WS_CALLBACK_URL      = local.ws_callback_url
    HTTP_BASE_URL        = local.http_base_url
    LLM_PROVIDER         = var.llm_provider
    LLM_MODEL            = var.llm_model
    DEMO_MODE            = tostring(var.demo_mode)
    DEFAULT_MEMBER_ID    = var.default_member_id
    OFFICIAL_HOTLINE     = var.official_hotline
    THRESHOLD_CONNECT    = tostring(var.threshold_connect)
    THRESHOLD_HIGH       = tostring(var.threshold_high)
    COMMUNITY_AUTOREJECT = tostring(var.community_autoreject)
    ALERT_LEVEL          = var.alert_level
    ENABLE_LOOKUP        = tostring(var.enable_lookup)
    LANGUAGE             = var.language
    SUPPORTED_LANGUAGES  = join(",", var.supported_languages)
    TTS_PROVIDER         = var.tts_provider
    TTS_VOICE            = var.tts_voice
    TURN_DETECTION       = tostring(var.turn_detection)
    RATE_LIMITS          = jsonencode(var.rate_limits)
    MAX_CALLER_TURNS     = tostring(var.max_caller_turns)
    MAX_ADVISOR_TURNS    = tostring(var.max_advisor_turns)
    NODE_OPTIONS         = "--enable-source-maps"
  }
}

# ---------- IAM: one execution role for all app functions ----------
data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "app" {
  name               = "${local.name}-app"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

resource "aws_iam_role_policy_attachment" "basic" {
  role       = aws_iam_role.app.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

data "aws_iam_policy_document" "app" {
  statement {
    sid       = "Table"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [local.table_arn]
  }
  statement {
    sid       = "Secrets"
    actions   = ["ssm:GetParametersByPath", "ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${local.ssm_prefix}", "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${local.ssm_prefix}/*"]
  }
  statement {
    sid       = "PostToRelay"
    actions   = ["execute-api:ManageConnections"]
    resources = ["${aws_apigatewayv2_api.ws.execution_arn}/${var.env}/POST/@connections/*"]
  }
  dynamic "statement" {
    for_each = var.llm_provider == "bedrock" ? [1] : []
    content {
      sid       = "Bedrock"
      actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
      resources = ["*"]
    }
  }
}

resource "aws_iam_role_policy" "app" {
  name   = "${local.name}-app"
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.app.json
}

# ---------- Lambda functions ----------
locals {
  functions = {
    voice        = { memory = 256, timeout = 10 }
    relayAction  = { memory = 256, timeout = 15 }
    smsIncoming  = { memory = 256, timeout = 10 }
    dashboard    = { memory = 256, timeout = 10 }
    verifyCall   = { memory = 256, timeout = 15 }
    wsConnect    = { memory = 256, timeout = 10 }
    wsDisconnect = { memory = 256, timeout = 15 }
    # Streams Claude and waits for the closing line to play before ending the session.
    wsMessage = { memory = 512, timeout = 60 }
  }
}

module "fn" {
  source   = "../modules/lambda"
  for_each = local.functions

  name        = "${local.name}-${each.key}"
  source_dir  = "${var.dist_dir}/${each.key}"
  role_arn    = aws_iam_role.app.arn
  environment = local.common_env
  memory_mb   = each.value.memory
  timeout_s   = each.value.timeout
}

# ---------- WebSocket API (ConversationRelay) ----------
resource "aws_apigatewayv2_api" "ws" {
  name                       = "${local.name}-relay"
  protocol_type              = "WEBSOCKET"
  route_selection_expression = "$request.body.type"
}

resource "aws_apigatewayv2_stage" "ws" {
  api_id      = aws_apigatewayv2_api.ws.id
  name        = var.env
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 100
    throttling_rate_limit  = 50
  }
}

locals {
  ws_routes = {
    "$connect"    = "wsConnect"
    "$disconnect" = "wsDisconnect"
    "$default"    = "wsMessage"
  }
}

resource "aws_apigatewayv2_integration" "ws" {
  for_each           = local.ws_routes
  api_id             = aws_apigatewayv2_api.ws.id
  integration_type   = "AWS_PROXY"
  integration_uri    = module.fn[each.value].invoke_arn
  integration_method = "POST"
}

resource "aws_apigatewayv2_route" "ws" {
  for_each  = local.ws_routes
  api_id    = aws_apigatewayv2_api.ws.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.ws[each.key].id}"
}

resource "aws_lambda_permission" "ws" {
  for_each      = toset(values(local.ws_routes))
  statement_id  = "AllowApiGatewayWs"
  action        = "lambda:InvokeFunction"
  function_name = module.fn[each.value].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.ws.execution_arn}/*"
}

# ---------- HTTP API (Twilio webhooks + dashboard) ----------
resource "aws_apigatewayv2_api" "http" {
  name          = "${local.name}-http"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_stage" "http" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 50
    throttling_rate_limit  = 20
  }
}

locals {
  http_routes = {
    "POST /twilio/voice"        = "voice"
    "POST /twilio/relay-action" = "relayAction"
    "POST /twilio/sms"          = "smsIncoming"
    "POST /twilio/verify"       = "verifyCall"
    "GET /dashboard"            = "dashboard"
    "GET /dashboard/data"       = "dashboard"
  }
  http_functions = toset(values(local.http_routes))
}

resource "aws_apigatewayv2_integration" "http" {
  for_each               = local.http_functions
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = module.fn[each.value].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "http" {
  for_each  = local.http_routes
  api_id    = aws_apigatewayv2_api.http.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.http[each.value].id}"
}

resource "aws_lambda_permission" "http" {
  for_each      = local.http_functions
  statement_id  = "AllowApiGatewayHttp"
  action        = "lambda:InvokeFunction"
  function_name = module.fn[each.value].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*"
}

# ---------- Outputs (consumed by the twilio + smoke stages) ----------
output "ws_url" { value = local.ws_url }
output "http_base_url" { value = local.http_base_url }
output "voice_webhook_url" { value = "${local.http_base_url}/twilio/voice" }
output "sms_webhook_url" { value = "${local.http_base_url}/twilio/sms" }
output "dashboard_url" { value = "${local.http_base_url}/dashboard" }
