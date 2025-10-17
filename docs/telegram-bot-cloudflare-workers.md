# Telegram Bot Cloudflare Worker Deployment Guide

This repository includes a Cloudflare Worker that exposes a Telegram bot webhook for managing Turnstile solve requests. The Worker lives under [`cloudflare/telegram-worker`](../cloudflare/telegram-worker) and routes incoming Telegram updates to the existing solver API.

The bot supports:

- `/start` and `/help` for onboarding instructions
- `/solve <url> <sitekey> [action=<value>] [cdata=<value>] [cf_selector=<css>]` to create a Turnstile solve task
- `/status <task_id>` to retrieve the latest status or solution token for a task

## Prerequisites

1. A deployed instance of the Turnstile solver API with publicly reachable `/turnstile` and `/result` endpoints.
2. A Telegram bot created with [@BotFather](https://t.me/BotFather) and the associated bot token.
3. A Cloudflare account with Workers enabled and the [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) installed locally.
4. Node.js 16.13+ to run Wrangler (Cloudflare requirement).

## Configuration

1. Log in to Cloudflare with Wrangler:
   ```bash
   cd cloudflare/telegram-worker
   wrangler login
   ```

2. Update [`wrangler.toml`](../cloudflare/telegram-worker/wrangler.toml):
   - `name`: unique Worker name in your Cloudflare account.
   - `SOLVER_API_BASE_URL`: base URL of your solver API (for example, `https://solver.example.com`). The Worker automatically appends `/turnstile` and `/result` to this value when contacting the API.
   - `ALLOWED_CHAT_IDS`: optional comma-separated list of numeric chat IDs that are allowed to interact with the bot. Leave empty to allow any chat.

3. Store sensitive values as encrypted Worker secrets:
   ```bash
   wrangler secret put TELEGRAM_BOT_TOKEN
   wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```
   - `TELEGRAM_BOT_TOKEN`: token issued by BotFather.
   - `TELEGRAM_WEBHOOK_SECRET`: any random string up to 256 characters. Telegram will echo this string in the `X-Telegram-Bot-Api-Secret-Token` header, allowing the Worker to verify that requests come from Telegram.

4. (Optional) Configure additional secrets or bindings as needed. No extra bindings are required for the basic setup.

## Deployment

1. Deploy the Worker:
   ```bash
   wrangler deploy
   ```
   The command outputs the production URL in the form `https://<worker-name>.<account-id>.workers.dev` (or your custom domain if configured).

2. Register the webhook with Telegram using the Worker URL and the same secret token configured earlier. Replace placeholders before running:
   ```bash
   TELEGRAM_TOKEN="123456:ABCDEF"           # Bot token
   WORKER_URL="https://your-worker.workers.dev"  # Worker endpoint
   SECRET_TOKEN="your-secret-token"        # Matches TELEGRAM_WEBHOOK_SECRET

   curl -X POST "https://api.telegram.org/bot${TELEGRAM_TOKEN}/setWebhook" \
        -d "url=${WORKER_URL}" \
        -d "secret_token=${SECRET_TOKEN}"
   ```

3. Verify the webhook is active:
   ```bash
   curl "https://api.telegram.org/bot${TELEGRAM_TOKEN}/getWebhookInfo"
   ```
   Ensure `ok` is `true` and `pending_update_count` is `0`.

4. Send `/start` or `/help` to the bot from an allowed chat to confirm that responses are delivered.

## Usage Notes

- **Submitting solve requests**: Use `/solve https://example.com 0xSITEKEY action=login`. Optional parameters (`action`, `cdata`, `cf_selector`) are forwarded to the solver API when provided.
- **Checking results**: After receiving a task ID, run `/status <task_id>` to retrieve the token once available.
- **Webhook verification**: The Worker rejects any request where the `X-Telegram-Bot-Api-Secret-Token` header is missing or does not match `TELEGRAM_WEBHOOK_SECRET`.
- **Chat access control**: When `ALLOWED_CHAT_IDS` is populated, only listed chat IDs receive responses. This helps prevent unauthorized usage.
- **Logging**: Cloudflare Worker logs (accessible via `wrangler tail <worker-name>`) include command processing details and error messages to aid troubleshooting.

## Local Testing

You can run the Worker locally with:
```bash
wrangler dev --local
```
Provide the same secrets in your local environment (Wrangler will prompt for any missing secrets). Telegram cannot reach a local instance directly, but you can proxy webhooks through tools like `cloudflared tunnel`, `ngrok`, or `localhost.run` during testing.

## Cleanup

To remove the webhook if needed:
```bash
curl "https://api.telegram.org/bot${TELEGRAM_TOKEN}/deleteWebhook"
```
This stops Telegram from sending updates until a new webhook is configured.
