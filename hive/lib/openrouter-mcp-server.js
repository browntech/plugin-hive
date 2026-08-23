import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { negotiateMcpProtocolVersion } from './mcp-protocol-version.js';

const SERVER_NAME = 'openrouter';
const SERVER_VERSION = '1.0.0';
const CHAT_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_PROVIDER = Object.freeze({ sort: 'price' });
const SEND_MESSAGE_TOOL = 'send_message';

const TOOL_DEFINITIONS = [
  {
    name: SEND_MESSAGE_TOOL,
    description: 'Send a single stateless chat-completion request to an OpenRouter-hosted model. No file/tool access — the caller must inline everything the model needs into `message`/`system`.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'OpenRouter model slug, e.g. "deepseek/deepseek-chat".' },
        message: { type: 'string', description: 'User-turn content. Must be fully self-contained — there is no follow-up turn.' },
        system: { type: 'string', description: 'Optional system prompt.' },
        max_tokens: { type: 'integer', description: 'Optional per-call output token cap.' },
        reasoning_effort: { type: 'string', description: 'Optional reasoning effort (only applies to reasoning-capable models).' },
        timeout_ms: { type: 'integer', description: 'Optional request timeout in milliseconds. Default 120000.' },
        provider: {
          type: 'object',
          description: 'Optional OpenRouter provider-routing passthrough, e.g. {"sort":"price"}. Default {"sort":"price"}.',
          additionalProperties: true,
        },
      },
      required: ['model', 'message'],
      additionalProperties: false,
    },
  },
];

function ensureApiKey(env) {
  const apiKey = (env && env.OPENROUTER_API_KEY) || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    const err = new Error('missing OPENROUTER_API_KEY');
    err.code = 'MISSING_OPENROUTER_API_KEY';
    throw err;
  }
  return apiKey;
}

function buildMessages({ system, message }) {
  const messages = [];
  if (system && String(system).trim()) {
    messages.push({ role: 'system', content: String(system).trim() });
  }
  messages.push({ role: 'user', content: String(message) });
  return messages;
}

function buildRequestBody(args) {
  const body = {
    model: args.model,
    messages: buildMessages(args),
    provider: args.provider || DEFAULT_PROVIDER,
    usage: { include: true },
  };
  if (args.max_tokens != null) body.max_tokens = args.max_tokens;
  if (args.reasoning_effort != null) body.reasoning = { effort: args.reasoning_effort };
  return body;
}

function normalizeOpenRouterError(error) {
  const message = error && error.message ? String(error.message) : 'Unknown OpenRouter error';
  const status = error && error.status;
  if (status === 401) return new Error('OpenRouter request failed: invalid OPENROUTER_API_KEY');
  if (status === 402) return new Error('OpenRouter request failed: insufficient credits');
  if (status === 429) return new Error('OpenRouter request failed: rate limited');
  return new Error(message);
}

function normalizeResponse(payload) {
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : undefined;
  const text = (choice && choice.message && choice.message.content) || '';
  const usage = (payload && payload.usage) || {};
  return {
    tool: SEND_MESSAGE_TOOL,
    text,
    model: (payload && payload.model) || null,
    provider: (payload && payload.provider) || null,
    usage: {
      prompt_tokens: usage.prompt_tokens != null ? usage.prompt_tokens : null,
      completion_tokens: usage.completion_tokens != null ? usage.completion_tokens : null,
      total_tokens: usage.total_tokens != null ? usage.total_tokens : null,
      cost: usage.cost != null ? usage.cost : null,
    },
    generation_id: (payload && payload.id) || null,
  };
}

async function sendMessage(args, deps) {
  const options = deps || {};
  const apiKey = ensureApiKey(options.env);
  const fetchFn = options.fetchFn || fetch;
  const timeoutMs = args.timeout_ms || DEFAULT_TIMEOUT_MS;
  const body = buildRequestBody(args);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await response.json();
    if (!response.ok) {
      const err = new Error((payload && payload.error && payload.error.message) || `OpenRouter HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return normalizeResponse(payload);
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`OpenRouter request timed out after ${timeoutMs}ms`);
    }
    throw normalizeOpenRouterError(error);
  } finally {
    clearTimeout(timer);
  }
}

function makeToolResponse(result) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(result, null, 2),
      },
    ],
    structuredContent: result,
  };
}

async function callTool(name, args, deps) {
  if (name === SEND_MESSAGE_TOOL) {
    return makeToolResponse(await sendMessage(args || {}, deps));
  }
  throw new Error(`Unknown tool: ${name}`);
}

function toolListResult() {
  return { tools: TOOL_DEFINITIONS };
}

function readMessages(onMessage) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.trim()) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (error) {
        process.stderr.write(`Failed to parse JSON-RPC line: ${error && error.message ? error.message : String(error)}\n`);
      }
    }
  });
}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleRpcMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
    if (message.method === 'notifications/initialized') return;
    return;
  }

  try {
    if (message.method === 'initialize') {
      writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: negotiateMcpProtocolVersion(message.params && message.params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
      return;
    }

    if (message.method === 'tools/list') {
      writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        result: toolListResult(),
      });
      return;
    }

    if (message.method === 'tools/call') {
      const result = await callTool(
        message.params && message.params.name,
        message.params && message.params.arguments
      );
      writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        result,
      });
      return;
    }

    if (message.method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id: message.id, result: {} });
      return;
    }

    writeMessage({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    });
  } catch (error) {
    writeMessage({
      jsonrpc: '2.0',
      id: message.id,
      error: {
        code: -32000,
        message: error && error.message ? error.message : String(error),
      },
    });
  }
}

function startServer() {
  process.stdin.resume();
  readMessages((message) => {
    handleRpcMessage(message).catch((error) => {
      process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
    });
  });
}

export {
  CHAT_COMPLETIONS_URL,
  DEFAULT_PROVIDER,
  DEFAULT_TIMEOUT_MS,
  SEND_MESSAGE_TOOL,
  TOOL_DEFINITIONS,
  buildMessages,
  buildRequestBody,
  callTool,
  ensureApiKey,
  normalizeOpenRouterError,
  normalizeResponse,
  sendMessage,
  startServer,
  toolListResult,
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startServer();
}
