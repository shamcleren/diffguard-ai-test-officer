import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { writeFileSync } from 'node:fs';
import * as acp from '@agentclientprotocol/sdk';

const mode = process.argv[2] ?? '--normal';
const sessions = new Map();
let capabilitiesAreSafe = false;
let cancelCount = 0;

if (process.env.FAKE_ACP_PID_FILE) {
  writeFileSync(process.env.FAKE_ACP_PID_FILE, String(process.pid));
}

const app = acp
  .agent({ name: 'diffguard-fake-agent' })
  .onRequest(acp.methods.agent.initialize, ({ params }) => {
    capabilitiesAreSafe = params.clientCapabilities?.fs?.readTextFile !== true
      && params.clientCapabilities?.fs?.writeTextFile !== true
      && params.clientCapabilities?.terminal !== true;
    if (!capabilitiesAreSafe) throw new Error('client advertised filesystem or terminal capabilities');
    if (params.clientInfo?.name !== 'DiffGuard' || !params.clientInfo.version) {
      throw new Error('client info was not supplied');
    }
    if (mode === '--initialize-error') {
      process.stderr.write('INITIALIZE_ERROR_STDERR\n');
      throw new Error('FAKE_INITIALIZE_ERROR');
    }
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: 'DiffGuard fake ACP agent', version: '1.0.0' },
    };
  })
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    if (!isAbsolute(params.cwd)) throw new Error('session cwd must be absolute');
    if (params.mcpServers.length !== 0) throw new Error('fake agent requires no MCP servers');
    sessions.set('fake-session', { cancel: undefined });
    return { sessionId: 'fake-session' };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw new Error(`unknown session ${params.sessionId}`);

    if (mode === '--exit') {
      await new Promise((resolveWrite) => {
        process.stderr.write(`${'x'.repeat(12_000)}\nFAKE_FATAL_CONTEXT\n`, resolveWrite);
      });
      process.exit(23);
    }

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: capabilitiesAreSafe ? 'client-capabilities-empty' : 'unsafe-capabilities' },
      },
    });

    if (mode === '--hang') {
      if (process.env.FAKE_ACP_HANG_READY_FILE) {
        writeFileSync(process.env.FAKE_ACP_HANG_READY_FILE, 'ready');
      }
      await new Promise((resolve) => {
        session.cancel = resolve;
      });
      session.cancel = undefined;
      return { stopReason: 'cancelled' };
    }

    if (mode === '--handler-error') {
      process.stderr.write('HANDLER_ERROR_STDERR\n');
      throw new Error('FAKE_HANDLER_ERROR');
    }

    const toolCalls = ['fake-tool-1', 'fake-tool-2'];
    await Promise.all(toolCalls.map((toolCallId) => client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId, title: 'Attempt a mutation', kind: 'edit', status: 'pending' },
    })));
    const permissions = await Promise.all(toolCalls.map((toolCallId) => requestMutationPermission(
      client,
      params.sessionId,
      toolCallId,
    )));
    if (permissions.some((permission) => permission.outcome.outcome !== 'selected'
      || permission.outcome.optionId !== 'reject')) {
      throw new Error('client did not deny mutation permission');
    }
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'usage_update', used: 7, size: 100 },
    });

    const text = mode === '--invalid'
      ? 'this is not JSON'
      : mode === '--schema'
        ? '{"ok":"not-a-boolean"}'
        : mode === '--fenced'
          ? '```json\n{"ok":true}\n```'
          : '{"ok":true}';
    const chunks = mode === '--normal' ? ['{"ok":', 'true}'] : [text];
    for (const chunk of chunks) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
      });
    }
    return {
      stopReason: 'end_turn',
      usage: { totalTokens: 7, inputTokens: 4, outputTokens: 3 },
    };
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    cancelCount += 1;
    if (process.env.FAKE_ACP_CANCEL_COUNT_FILE) {
      writeFileSync(process.env.FAKE_ACP_CANCEL_COUNT_FILE, String(cancelCount));
    }
    sessions.get(params.sessionId)?.cancel?.();
  });

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);

function requestMutationPermission(client, sessionId, toolCallId) {
  return client.request(acp.methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId, title: 'Attempt a mutation', kind: 'edit', status: 'pending' },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
}
