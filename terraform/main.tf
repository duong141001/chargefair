terraform {
  required_version = ">= 1.9"
}

# Reuse the public upstream infrastructure module, not its local state.
# Pinned to the source revision reviewed for this deployment.
module "core" {
  source = "git::https://github.com/confluentinc/quickstart-streamhouse.git//terraform/core?ref=65ebf3db35200fda9b4bb12ca64eadd8c06879ae"
  resource_prefix = "chargefair"
  cloud_region = "us-east-1"
  confluent_cloud_api_key = var.confluent_cloud_api_key
  confluent_cloud_api_secret = var.confluent_cloud_api_secret
}

variable "confluent_cloud_api_key" {
  type = string
  sensitive = true
}
variable "confluent_cloud_api_secret" {
  type = string
  sensitive = true
}
output "infra" {
  value = module.core
  sensitive = true
}
