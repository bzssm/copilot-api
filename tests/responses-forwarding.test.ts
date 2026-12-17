import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"

import { state } from "~/lib/state"
import { server } from "~/server"

const upstreamPayload = {
  model: "gpt-5",
  stream: true,
  reasoning: { effort: "low" },
  max_output_tokens: 100,
  input: [{ role: "user", content: "private input" }],
  instructions: "private instructions",
  context: { value: "private context" },
}

const clientPayload = {
  ...upstreamPayload,
  model: "gpt-5[1m]",
  service_tier: "default",
  temperature: 0.5,
  top_p: 0.9,
}

const codexHeaders = {
  "x-codex-beta-features": "remote_compaction_v2",
  "x-codex-exclude": "tools,usage.attribution",
  "x-codex-exclude-stream-fields":
    "delta.sequence_number,reasoning.added.encrypted_content",
  "x-codex-turn-metadata": JSON.stringify({
    installation_id: "test-installation",
    session_id: "test-session",
    turn_id: "test-turn",
    window_id: "test-session:0",
  }),
  "x-codex-window-id": "test-session:0",
}

const clientHeaders = {
  ...codexHeaders,
  "content-type": "application/json; charset=utf-8",
  "user-agent": "test-client/1.0",
  "x-codex-not-allowlisted": "client-only",
  "x-request-id": "client-request-id",
  "x-stainless-lang": "js",
  Authorization: "Bearer client-test-token",
  Cookie: "test-session=test-value",
  "X-API-Key": "client-test-key",
  "Request-Hmac": "client-test-hmac",
}

const event =
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n'

let originalModels: typeof state.models
let originalToken: typeof state.copilotToken

beforeEach(() => {
  originalModels = state.models
  originalToken = state.copilotToken
  state.models = {
    object: "list",
    data: [upstreamPayload.model, "gpt-4.1"].map((id) => ({
      id,
      name: id,
      object: "model",
      version: "1",
      vendor: "OpenAI",
      preview: false,
      model_picker_enabled: true,
      supported_endpoints: ["/responses"],
      capabilities: {
        family: "gpt",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "o200k_base",
        type: "chat",
      },
    })),
  }
  state.copilotToken = "test-token"
})

afterEach(() => {
  state.models = originalModels
  state.copilotToken = originalToken
})

function sendResponsesRequest(headers: Record<string, string> = clientHeaders) {
  return server.request("/v1/responses", {
    method: "POST",
    headers,
    body: JSON.stringify(clientPayload),
  })
}

function mockUpstream() {
  return spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected upstream request"))
    .mockResolvedValueOnce(
      new Response(event, { headers: { "content-type": "text/event-stream" } }),
    )
}

test("direct responses forward allowed headers and strip unsupported GPT-5 parameters", async () => {
  const fetchSpy = mockUpstream()
  try {
    const response = await sendResponsesRequest()
    expect(response.status).toBe(200)
    expect(await response.text()).toContain(event)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, options] = fetchSpy.mock.calls[0]
    expect(url).toBe("https://api.githubcopilot.com/responses")
    expect(options?.body).toBe(JSON.stringify(upstreamPayload))

    const sentHeaders = new Headers(options?.headers)
    expect(sentHeaders.get("authorization")).toBe("Bearer test-token")
    expect(sentHeaders.get("content-type")).toBe("application/json")
    expect(sentHeaders.get("user-agent")).toStartWith("GitHubCopilotChat/")
    expect(sentHeaders.get("x-request-id")).toMatch(/^[a-f\d-]{36}$/)
    expect(sentHeaders.get("x-stainless-lang")).toBe(
      clientHeaders["x-stainless-lang"],
    )
    for (const [name, value] of Object.entries(codexHeaders)) {
      expect(sentHeaders.get(name)).toBe(value)
    }
    expect(sentHeaders.has("x-codex-not-allowlisted")).toBe(false)
    expect(sentHeaders.has("cookie")).toBe(false)
    expect(sentHeaders.has("x-api-key")).toBe(false)
    expect(sentHeaders.has("request-hmac")).toBe(false)
  } finally {
    fetchSpy.mockRestore()
  }
})

test("direct forwarding also drops service_tier for models below GPT-5", async () => {
  const fetchSpy = mockUpstream()
  try {
    const response = await server.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...clientPayload,
        model: "gpt-4.1",
        service_tier: "priority",
      }),
    })
    expect(await response.text()).toContain(event)
    expect(fetchSpy.mock.calls[0][1]?.body).toBe(
      JSON.stringify({
        ...upstreamPayload,
        model: "gpt-4.1",
        temperature: clientPayload.temperature,
        top_p: clientPayload.top_p,
      }),
    )
  } finally {
    fetchSpy.mockRestore()
  }
})

test("the proxy does not add Codex headers when the client omits them", async () => {
  const fetchSpy = mockUpstream()
  try {
    const response = await sendResponsesRequest({
      "content-type": "application/json",
    })
    expect(await response.text()).toContain(event)
    const sentHeaders = new Headers(fetchSpy.mock.calls[0][1]?.headers)
    for (const name of Object.keys(codexHeaders)) {
      expect(sentHeaders.has(name)).toBe(false)
    }
  } finally {
    fetchSpy.mockRestore()
  }
})
