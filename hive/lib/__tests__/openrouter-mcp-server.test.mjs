/**
 * Tests for openrouter-mcp-server.js — the openrouter hand-rolled MCP server.
 *
 * Verifies:
 *  1. The module loads as real ESM.
 *  2. tools/list returns the single send_message tool.
 *  3. initialize echoes a supported client protocolVersion unchanged, and
 *     falls back to the shared MCP_PROTOCOL_VERSION for an omitted/unsupported one.
 *  4. tools/call surfaces a missing-API-key error as a JSON-RPC error rather
 *     than crashing the process.
 *  5. Request-body shape (usage.include, provider default, message ordering)
 *     and response normalization (cost/usage passthrough), via injected fetchFn —
 *     no real network calls, no real API key ever needed for these unit cases.
 *
 * Approach: spawn the server as a child process and speak the same
 * newline-delimited JSON-RPC transport the MCP host uses at runtime (mirrors
 * openai-image-mcp-server.test.mjs).
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { MCP_PROTOCOL_VERSION } from '../mcp-protocol-version.js';
import * as server from '../openrouter-mcp-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.join(__dirname, '..', 'openrouter-mcp-server.js');

class McpClient {
  constructor(proc) {
    this._proc = proc;
    this._pending = new Map();
    this._nextId = 1;
    this._buffer = '';

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this._buffer += chunk;
      let idx;
      while ((idx = this._buffer.indexOf('\n')) !== -1) {
        const line = this._buffer.slice(0, idx).trim();
        this._buffer = this._buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const resolve = this._pending.get(msg.id);
        if (resolve) {
          this._pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  send(method, params) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const wrappedResolve = (msg) => {
        clearTimeout(timeout);
        resolve(msg);
      };
      this._pending.set(id, wrappedResolve);
      const timeout = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`Timeout waiting for response to ${method} (id=${id})`));
      }, 10_000);
      timeout.unref();
      this._proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close() {
    this._proc.stdin.end();
    return new Promise((resolve) => this._proc.on('close', resolve));
  }
}

function startServer(env = {}) {
  const proc = spawn(process.execPath, [MCP_SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  return { client: new McpClient(proc), proc };
}

test('module loads as real ESM', () => {
  assert.equal(typeof server.startServer, 'function');
  assert.equal(typeof server.callTool, 'function');
});

test('tools/list returns the single send_message tool', async () => {
  const { client } = startServer();
  try {
    const resp = await client.send('tools/list', {});
    const names = (resp.result?.tools ?? []).map((t) => t.name).sort();
    assert.deepEqual(names, ['send_message']);
  } finally {
    await client.close();
  }
});

test('initialize echoes a supported client protocolVersion unchanged', async () => {
  const { client } = startServer();
  try {
    const resp = await client.send('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'test', version: '0.0.0' },
    });
    assert.equal(resp.result.protocolVersion, '2024-11-05');
    assert.deepEqual(resp.result.capabilities, { tools: {} });
  } finally {
    await client.close();
  }
});

test('initialize returns the latest supported version when protocolVersion is omitted', async () => {
  const { client } = startServer();
  try {
    const resp = await client.send('initialize', {
      clientInfo: { name: 'test', version: '0.0.0' },
    });
    assert.equal(resp.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.notEqual(resp.result.protocolVersion, '2024-11-05');
  } finally {
    await client.close();
  }
});

test('initialize negotiates an unsupported client version to the latest supported version', async () => {
  const { client } = startServer();
  try {
    const resp = await client.send('initialize', {
      protocolVersion: '2099-01-01',
      clientInfo: { name: 'test', version: '0.0.0' },
    });
    assert.equal(resp.result.protocolVersion, MCP_PROTOCOL_VERSION);
  } finally {
    await client.close();
  }
});

test('tools/call surfaces a missing API key as a JSON-RPC error, not a crash', async () => {
  const { client, proc } = startServer({ OPENROUTER_API_KEY: '' });
  try {
    const resp = await client.send('tools/call', {
      name: 'send_message',
      arguments: { model: 'test/model', message: 'hello' },
    });
    assert.ok(resp.error, 'expected a JSON-RPC error response');
    assert.match(resp.error.message, /OPENROUTER_API_KEY/);
    assert.equal(proc.exitCode, null);
  } finally {
    await client.close();
  }
});

test('callTool: unknown tool name rejects', async () => {
  await assert.rejects(
    () => server.callTool('not_a_real_tool', {}, {}),
    /Unknown tool/
  );
});

test('buildRequestBody: defaults provider to price-sort and requests usage.include', () => {
  const body = server.buildRequestBody({ model: 'test/model', message: 'hi' });
  assert.equal(body.model, 'test/model');
  assert.deepEqual(body.provider, { sort: 'price' });
  assert.deepEqual(body.usage, { include: true });
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
});

test('buildRequestBody: system message precedes user message when provided', () => {
  const body = server.buildRequestBody({ model: 'test/model', message: 'hi', system: 'be terse' });
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'be terse' },
    { role: 'user', content: 'hi' },
  ]);
});

test('buildRequestBody: honors explicit provider override and reasoning_effort', () => {
  const body = server.buildRequestBody({
    model: 'test/model',
    message: 'hi',
    provider: { sort: 'throughput' },
    reasoning_effort: 'low',
    max_tokens: 256,
  });
  assert.deepEqual(body.provider, { sort: 'throughput' });
  assert.deepEqual(body.reasoning, { effort: 'low' });
  assert.equal(body.max_tokens, 256);
});

test('sendMessage: normalizes a successful response with usage/cost', async () => {
  const fetchFn = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id: 'gen-123',
      model: 'test/model',
      provider: 'TestProvider',
      choices: [{ message: { content: 'the answer' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0002 },
    }),
  });
  const result = await server.sendMessage(
    { model: 'test/model', message: 'hi' },
    { env: { OPENROUTER_API_KEY: 'test-key' }, fetchFn }
  );
  assert.equal(result.text, 'the answer');
  assert.equal(result.model, 'test/model');
  assert.equal(result.provider, 'TestProvider');
  assert.equal(result.generation_id, 'gen-123');
  assert.deepEqual(result.usage, {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    cost: 0.0002,
  });
});

test('sendMessage: maps a 401 response to an invalid-key error', async () => {
  const fetchFn = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: { message: 'Unauthorized' } }),
  });
  await assert.rejects(
    () => server.sendMessage(
      { model: 'test/model', message: 'hi' },
      { env: { OPENROUTER_API_KEY: 'test-key' }, fetchFn }
    ),
    /invalid OPENROUTER_API_KEY/
  );
});
