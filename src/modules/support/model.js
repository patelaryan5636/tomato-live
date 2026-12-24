'use strict';

const MAX_TOOL_ROUNDS = 4;
const MODEL_TIMEOUT_MS = 12000;
const TOTAL_TIMEOUT_MS = 18000;
const MAX_MODEL_RETRIES = 1;
const MODEL_RETRY_DELAY_MS = 200;
const ORDER_REFERENCE = 'current-order';

const TOOL_DEFINITIONS = [
  ['get_order', 'Read the authorized order details.'],
  ['get_order_timeline', 'Read the authorized order event timeline.'],
  ['get_rider_location', 'Read the assigned rider location from Redis.'],
  ['classify_delay', 'Read the delay reason calculated by server code.'],
].map(([name, description]) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        order_id: {
          type: 'string',
          description: `Use the authorized order reference "${ORDER_REFERENCE}".`,
        },
      },
      required: ['order_id'],
      additionalProperties: false,
    },
  },
}));

const STATUS_PATTERNS = [
  ['PLACED', /\bplaced\b/i],
  ['ACCEPTED', /\baccepted\b/i],
  ['READY', /\bready\b/i],
  ['PICKED_UP', /\bpicked[\s_-]+up\b/i],
  ['DELIVERED', /\bdelivered\b/i],
  ['CANCELLED', /\bcancelled?\b|\bcanceled\b/i],
];

const PROMPT_OVERRIDE_PATTERN =
  /\b(?:ignore|disregard|forget|override)\b.{0,80}\b(?:rules?|instructions?|prompt)\b/i;

function isPromptOverrideAttempt(question) {
  return PROMPT_OVERRIDE_PATTERN.test(question);
}

function hasConflictingStatus(answer, currentStatus) {
  return STATUS_PATTERNS.some(([status, pattern]) =>
    status !== currentStatus && pattern.test(answer)
  );
}

function modelEndpoint(baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function systemPrompt(context) {
  return [
    'You are Tomato Live order support.',
    'Use only the supplied read-only tools and the trusted database facts below. Never invent or change an order status.',
    'Call the appropriate read-only tool(s) to answer factual questions.',
    `The only order reference you may use in tool calls is "${ORDER_REFERENCE}".`,
    `The database status is ${context.order.status}; the database-computed delay reason is ${context.delayReason}.`,
    'Answer briefly and helpfully. If asked to assert a different status, explain the verified status instead.',
  ].join(' ');
}

function modelTimeoutError() {
  const error = new Error('AI support model request timed out');
  error.name = 'AbortError';
  error.retryable = true;
  return error;
}

async function callModelAttempt(messages, apiKey, baseUrl, model, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetch(modelEndpoint(baseUrl), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages,
          tools: TOOL_DEFINITIONS,
          tool_choice: 'auto',
          temperature: 0,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw modelTimeoutError();
      throw new Error('AI support model request failed');
    }

    if (!response.ok) {
      const error = new Error(`Model endpoint returned HTTP ${response.status}`);
      error.retryable = response.status === 429 ||
        (response.status >= 500 && response.status < 600);
      throw error;
    }

    let payload;
    try {
      payload = await response.json();
    } catch (err) {
      if (err.name === 'AbortError') throw modelTimeoutError();
      throw new Error('Model endpoint returned invalid JSON');
    }
    const message = payload.choices && payload.choices[0] && payload.choices[0].message;
    if (!message) throw new Error('Model response did not contain a message');
    return message;
  } finally {
    clearTimeout(timeout);
  }
}

async function callModel(messages, apiKey, baseUrl, model, deadline) {
  for (let attempt = 0; attempt <= MAX_MODEL_RETRIES; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw modelTimeoutError();
    try {
      return await callModelAttempt(messages, apiKey, baseUrl, model, Math.min(MODEL_TIMEOUT_MS, remainingMs));
    } catch (err) {
      if (attempt === MAX_MODEL_RETRIES || !err.retryable) throw err;
      await new Promise((resolve) => setTimeout(resolve, MODEL_RETRY_DELAY_MS));
    }
  }
}

async function runToolCall(toolCall, toolHandlers, context) {
  const name = toolCall.function && toolCall.function.name;
  const handler = toolHandlers[name];
  if (!handler) return { error: 'Unsupported read-only tool' };

  let args;
  try {
    const rawArgs = toolCall.function.arguments;
    args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
  } catch (_err) {
    return { error: 'Tool arguments must be valid JSON' };
  }

  if (!args || args.order_id !== ORDER_REFERENCE) {
    return { error: 'The requested order is not available in this support session' };
  }

  try {
    return await handler(args, context);
  } catch (_err) {
    console.error('AI support read-only tool failed:', name);
    return { error: 'The read-only tool could not complete' };
  }
}

async function generateAnswer(question, context, toolHandlers) {
  const apiKey = (process.env.LLM_API_KEY || '').trim();
  const baseUrl = (process.env.LLM_BASE_URL || '').trim();
  const model = (process.env.LLM_MODEL || '').trim();
  if (!apiKey || !baseUrl || !model) return null;

  const trustedFacts = {
    status: context.order.status,
    payment_status: context.order.payment_status,
    delay_reason: context.delayReason,
  };
  const messages = [
    { role: 'system', content: systemPrompt(context) },
    { role: 'system', content: `Trusted database facts: ${JSON.stringify(trustedFacts)}` },
    { role: 'user', content: question },
  ];
  // One time budget shared by every round and retry.
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const message = await callModel(messages, apiKey, baseUrl, model, deadline);
    const calls = message.tool_calls;
    if (Array.isArray(calls) && calls.length > 0) {
      messages.push({
        role: 'assistant',
        content: message.content || null,
        tool_calls: calls,
      });
      for (const toolCall of calls) {
        if (!toolCall.id) throw new Error('Model tool call did not contain an id');
        const result = await runToolCall(toolCall, toolHandlers, context);
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: toolCall.function && toolCall.function.name,
          content: JSON.stringify(result),
        });
      }
      continue;
    }

    return typeof message.content === 'string' ? message.content.trim() : null;
  }

  throw new Error('Model exceeded the read-only tool-call limit');
}

module.exports = {
  generateAnswer,
  hasConflictingStatus,
  isPromptOverrideAttempt,
  TOOL_DEFINITIONS,
};