interface Env {
  TELEGRAM_BOT_TOKEN: string
  TELEGRAM_WEBHOOK_SECRET: string
  SOLVER_API_BASE_URL: string
  ALLOWED_CHAT_IDS?: string
}

type TelegramChat = {
  id: number | string
  type?: string
  title?: string
  username?: string
}

type TelegramMessage = {
  message_id?: number
  chat?: TelegramChat
  text?: string
  caption?: string
  date?: number
}

type TelegramCallbackQuery = {
  id: string
  from?: { id: number | string; username?: string }
  data?: string
  message?: TelegramMessage
}

type TelegramUpdate = {
  update_id?: number
  message?: TelegramMessage
  edited_message?: TelegramMessage
  channel_post?: TelegramMessage
  callback_query?: TelegramCallbackQuery
  my_chat_member?: { chat?: TelegramChat }
}

const HELP_MESSAGE = [
  "🤖 Turnstile Solver Bot",
  "",
  "Available commands:",
  "/start - display the welcome message",
  "/help - show this help message",
  "/solve <url> <sitekey> [action=<value>] [cdata=<value>] [cf_selector=<css>] - queue a Turnstile solve task",
  "/status <task_id> - check the result for a task",
  "",
  "Example:",
  "/solve https://example.com 0x4AAAAAA action=login",
].join("\n")

const SOLVE_USAGE =
  "Usage: /solve <url> <sitekey> [action=<value>] [cdata=<value>] [cf_selector=<css selector>]"

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "POST") {
      if (!env.TELEGRAM_WEBHOOK_SECRET) {
        console.error("Missing TELEGRAM_WEBHOOK_SECRET environment variable")
        return new Response("Misconfigured", { status: 500 })
      }

      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token")
      if (!secret || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        console.warn("Rejected request with invalid webhook secret")
        return new Response("Unauthorized", { status: 401 })
      }

      let update: TelegramUpdate
      try {
        update = (await request.json()) as TelegramUpdate
      } catch (error) {
        console.error("Failed to parse Telegram update", error)
        return new Response("Bad Request", { status: 400 })
      }

      console.log("Received Telegram update", JSON.stringify({
        update_id: update.update_id,
        has_message: Boolean(update.message),
        has_callback_query: Boolean(update.callback_query),
      }))

      ctx.waitUntil(processUpdate(update, env))
      return new Response("OK")
    }

    if (request.method === "GET") {
      return new Response("Turnstile Telegram bot worker is running", {
        headers: { "content-type": "text/plain; charset=UTF-8" },
      })
    }

    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, POST" },
    })
  },
}

async function processUpdate(update: TelegramUpdate, env: Env): Promise<void> {
  try {
    if (update.message || update.edited_message || update.channel_post) {
      const message = update.message ?? update.edited_message ?? update.channel_post
      await handleMessage(message, env)
      return
    }

    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, env)
      return
    }

    console.log("Ignored unsupported update", JSON.stringify(update))
  } catch (error) {
    console.error("Failed to process Telegram update", error)
  }
}

async function handleMessage(message: TelegramMessage | undefined, env: Env): Promise<void> {
  if (!message || !message.chat) {
    console.warn("Received message without chat context")
    return
  }

  const chatId = String(message.chat.id)

  if (!isChatAllowed(chatId, env)) {
    console.warn(`Unauthorized chat ${chatId} attempted to interact with the bot`)
    if (env.ALLOWED_CHAT_IDS) {
      await safeSendMessage(env, chatId, "Access denied. This bot is restricted to approved chats.")
    }
    return
  }

  const text = (message.text ?? message.caption ?? "").trim()
  if (!text) {
    await safeSendMessage(env, chatId, "Please send a text command. Use /help for instructions.")
    return
  }

  await handleCommand(text, chatId, env)
}

async function handleCallbackQuery(callback: TelegramCallbackQuery, env: Env): Promise<void> {
  const message = callback.message
  const data = (callback.data ?? "").trim()
  const chatId = message?.chat ? String(message.chat.id) : undefined

  if (!data || !chatId) {
    console.warn("Callback query missing data or chat context", JSON.stringify(callback))
    await answerCallbackQuery(env, callback.id)
    return
  }

  if (!isChatAllowed(chatId, env)) {
    console.warn(`Unauthorized chat ${chatId} attempted to interact via callback query`)
    await answerCallbackQuery(env, callback.id, "Access denied")
    return
  }

  await handleCommand(data, chatId, env)
  await answerCallbackQuery(env, callback.id)
}

async function handleCommand(rawText: string, chatId: string, env: Env): Promise<void> {
  const parsed = parseCommand(rawText)
  if (!parsed) {
    await safeSendMessage(env, chatId, HELP_MESSAGE)
    return
  }

  console.log("Processing command", JSON.stringify({ chatId, command: parsed.command }))

  switch (parsed.command) {
    case "/start":
    case "/help":
      await safeSendMessage(env, chatId, HELP_MESSAGE)
      return
    case "/solve":
      await handleSolveCommand(parsed.args, chatId, env)
      return
    case "/status":
      await handleStatusCommand(parsed.args, chatId, env)
      return
    default:
      await safeSendMessage(env, chatId, `Unknown command: ${parsed.command}\n${HELP_MESSAGE}`)
  }
}

async function handleSolveCommand(args: string[], chatId: string, env: Env): Promise<void> {
  if (args.length < 2) {
    await safeSendMessage(env, chatId, SOLVE_USAGE)
    return
  }

  const [urlArg, sitekeyArg, ...restArgs] = args

  if (!isValidUrl(urlArg)) {
    await safeSendMessage(env, chatId, "The first argument must be a valid http(s) URL.")
    return
  }

  if (!sitekeyArg) {
    await safeSendMessage(env, chatId, "A sitekey is required.")
    return
  }

  if (!env.SOLVER_API_BASE_URL) {
    console.error("Missing SOLVER_API_BASE_URL environment variable")
    await safeSendMessage(env, chatId, "Solver API is not configured. Please contact the administrator.")
    return
  }

  const solverEndpoint = buildSolverEndpoint(env.SOLVER_API_BASE_URL, "/turnstile")
  const optionalArgs = parseOptionalArguments(restArgs)

  const payload: Record<string, string> = {
    url: urlArg,
    sitekey: sitekeyArg,
    ...optionalArgs,
  }

  console.log("Submitting solve request", JSON.stringify({ chatId, solverEndpoint }))

  try {
    const response = await fetch(solverEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })

    const solverResponse = await parseJsonSafe(response)

    if (!response.ok) {
      console.error("Solver API returned error", JSON.stringify({ status: response.status, body: solverResponse }))
      await safeSendMessage(env, chatId, `Solver API error (${response.status}). Check the server logs for details.`)
      return
    }

    const taskId = solverResponse?.task_id
    if (!taskId) {
      console.error("Solver API response missing task_id", JSON.stringify(solverResponse))
      await safeSendMessage(env, chatId, "Unexpected solver response. Please try again later.")
      return
    }

    let message = [
      "Task submitted successfully.",
      `Task ID: ${taskId}`,
      `Target URL: ${urlArg}`,
      "",
      `Use /status ${taskId} to check the result.`,
    ]

    if (Object.keys(optionalArgs).length > 0) {
      const options = Object.entries(optionalArgs)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n")
      message = message.concat(["", "Options:", options])
    }

    await safeSendMessage(env, chatId, message.join("\n"))
  } catch (error) {
    console.error("Failed to reach solver API", error)
    await safeSendMessage(env, chatId, "Failed to reach the solver API. Please try again later.")
  }
}

async function handleStatusCommand(args: string[], chatId: string, env: Env): Promise<void> {
  if (args.length < 1) {
    await safeSendMessage(env, chatId, "Usage: /status <task_id>")
    return
  }

  const taskId = args[0]

  if (!env.SOLVER_API_BASE_URL) {
    console.error("Missing SOLVER_API_BASE_URL environment variable")
    await safeSendMessage(env, chatId, "Solver API is not configured. Please contact the administrator.")
    return
  }

  const statusEndpoint = buildSolverEndpoint(env.SOLVER_API_BASE_URL, "/result")
  const url = `${statusEndpoint}?id=${encodeURIComponent(taskId)}`

  console.log("Checking task status", JSON.stringify({ chatId, taskId }))

  try {
    const response = await fetch(url)
    const solverResponse = await parseJsonSafe(response)

    if (!response.ok) {
      const errorMessage = typeof solverResponse === "object" && solverResponse?.error ? solverResponse.error : `Solver responded with status ${response.status}`
      await safeSendMessage(env, chatId, `Unable to fetch result: ${errorMessage}`)
      return
    }

    if (solverResponse === null || typeof solverResponse === "undefined") {
      await safeSendMessage(env, chatId, "Unexpected response from solver API. Please try again later.")
      return
    }

    if (typeof solverResponse === "string") {
      await safeSendMessage(env, chatId, `Task status: ${solverResponse}. Try again shortly.`)
      return
    }

    const value = solverResponse?.value
    const elapsed = solverResponse?.elapsed_time

    if (!value) {
      await safeSendMessage(env, chatId, "Result is not ready yet. Please try again later.")
      return
    }

    if (value === "CAPTCHA_FAIL") {
      await safeSendMessage(env, chatId, `Captcha solve failed after ${elapsed ?? "unknown"} seconds.`)
      return
    }

    const lines = [
      "✅ Captcha solved successfully!",
      `Task ID: ${taskId}`,
      `Token: ${value}`,
    ]

    if (elapsed) {
      lines.push(`Elapsed time: ${elapsed} seconds`)
    }

    await safeSendMessage(env, chatId, lines.join("\n"))
  } catch (error) {
    console.error("Failed to retrieve solver status", error)
    await safeSendMessage(env, chatId, "Could not retrieve the task status. Please try again later.")
  }
}

async function safeSendMessage(env: Env, chatId: string, text: string): Promise<void> {
  try {
    await sendTelegramMessage(env, {
      chat_id: chatId,
      text,
    })
  } catch (error) {
    console.error("Failed to send Telegram message", error)
  }
}

async function sendTelegramMessage(env: Env, payload: Record<string, unknown>): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN environment variable")
  }

  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ disable_web_page_preview: true, ...payload }),
  })

  const data = await parseJsonSafe(response)

  if (!response.ok || !data?.ok) {
    console.error("Telegram sendMessage failed", JSON.stringify({ status: response.status, body: data }))
    throw new Error("Telegram sendMessage failed")
  }
}

async function answerCallbackQuery(env: Env, callbackQueryId: string, text?: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return
  }

  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`
  const payload: Record<string, unknown> = { callback_query_id: callbackQueryId }
  if (text) {
    payload.text = text
    payload.show_alert = true
  }

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })

  const data = await parseJsonSafe(response)

  if (!response.ok || !data?.ok) {
    console.error("Telegram answerCallbackQuery failed", JSON.stringify({ status: response.status, body: data }))
  }
}

function parseCommand(text: string): { command: string; args: string[] } | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("/")) {
    return null
  }

  const parts = trimmed.split(/\s+/)
  if (parts.length === 0) {
    return null
  }

  const command = parts[0].toLowerCase().split("@")[0]
  const args = parts.slice(1)
  return { command, args }
}

function isValidUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch (_error) {
    return false
  }
}

function parseOptionalArguments(args: string[]): Record<string, string> {
  const allowedKeys = new Set(["action", "cdata", "cf_selector"])
  const result: Record<string, string> = {}

  for (const arg of args) {
    const [key, ...rest] = arg.split("=")
    if (!key || rest.length === 0) {
      continue
    }

    const normalizedKey = key.toLowerCase()
    if (!allowedKeys.has(normalizedKey)) {
      continue
    }

    const value = rest.join("=")
    if (value) {
      result[normalizedKey] = value
    }
  }

  return result
}

function buildSolverEndpoint(baseUrl: string, path: string): string {
  const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl
  return `${trimmed}${path}`
}

function isChatAllowed(chatId: string, env: Env): boolean {
  const allowed = parseAllowedChatIds(env)
  if (!allowed) {
    return true
  }

  return allowed.has(chatId)
}

function parseAllowedChatIds(env: Env): Set<string> | null {
  const raw = env.ALLOWED_CHAT_IDS
  if (!raw) {
    return null
  }

  const entries = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

  if (entries.length === 0) {
    return null
  }

  return new Set(entries)
}

async function parseJsonSafe(response: Response): Promise<any> {
  const text = await response.text()
  if (!text) {
    return null
  }

  try {
    return JSON.parse(text)
  } catch (_error) {
    console.warn("Failed to parse JSON response", text)
    return null
  }
}
