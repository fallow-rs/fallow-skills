# Fallow Cloud

Production runtime coverage, error groups, CPU profiles, branch usage, runtime dependencies, and deployment verification through the hosted [Fallow Cloud](https://fallow.cloud) MCP server (`https://api.fallow.cloud/mcp`).

## Authentication

Connect a Fallow Cloud API key under the app's **Accounts** tab:

- Use a read-only API key (`fallow_read_k1_...`) created at [Fallow Cloud API keys](https://fallow.cloud/settings#api-keys) with the **Read-only (coding agents)** scope.
- A live key (`fallow_live_k1_...`) also works, but can write through the REST API.
- Ingest-only keys (`fallow_pub_k1_...`) are refused.

Credentials are sent only as `Authorization: Bearer <token>` to `api.fallow.cloud`. You can link multiple keys for different Fallow Cloud organizations.

## Tools and skills

- Calls `https://api.fallow.cloud/mcp` for read-only production evidence (`list_repos`, `get_file_context`, `get_cloud_runtime_context`, `get_cloud_review_packet`, `get_cloud_deployment_changes`, `verify_deployment`, `list_errors`, `get_branch_usage`, `get_runtime_dependencies`, `get_deployments`, `get_repo_activation`).
- Loads the `fallow-cloud-setup` skill from `fallow-rs/fallow-skills` for setting up new repositories.

For zero-account open-source Fallow skills and public docs MCP, install `@fallow/fallow`.
