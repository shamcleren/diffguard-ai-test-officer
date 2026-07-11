import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import * as acp from '@agentclientprotocol/sdk';

const mode = process.argv[2] ?? '--normal';
const sessions = new Map();
let capabilitiesAreSafe = false;
let cancelCount = 0;
let closeCount = 0;
let sessionCount = 0;

if (process.env.FAKE_ACP_PID_FILE) {
  writeFileSync(process.env.FAKE_ACP_PID_FILE, String(process.pid));
}

const app = acp
  .agent({ name: 'diffguard-fake-agent' })
  .onRequest(acp.methods.agent.initialize, async ({ params }) => {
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
    if (mode === '--initialize-hang') await new Promise(() => undefined);
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      agentInfo: { name: 'DiffGuard fake ACP agent', version: '1.0.0' },
    };
  })
  .onRequest(acp.methods.agent.session.new, async ({ params }) => {
    if (!isAbsolute(params.cwd)) throw new Error('session cwd must be absolute');
    if (params.mcpServers.length !== 0) throw new Error('fake agent requires no MCP servers');
    if (mode === '--cancel-before-session') {
      markReady();
      await new Promise(() => undefined);
    }
    sessionCount += 1;
    const sessionId = sessionCount === 1 ? 'fake-session' : `fake-session-${sessionCount}`;
    sessions.set(sessionId, { cancel: undefined });
    return { sessionId };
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

    if (mode === '--stdout-eof-live') {
      process.stdout.end();
      await new Promise(() => undefined);
    }

    if (mode === '--giant-line') {
      process.stdout.write('x'.repeat(4_096));
      await new Promise(() => undefined);
    }

    if (mode === '--grandchild') {
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      if (process.env.FAKE_ACP_TREE_PID_FILE) {
        writeFileSync(process.env.FAKE_ACP_TREE_PID_FILE, JSON.stringify({ root: process.pid, grandchild: grandchild.pid }));
      }
      await new Promise(() => undefined);
    }

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: capabilitiesAreSafe ? 'client-capabilities-empty' : 'unsafe-capabilities' },
      },
    });

    if (mode === '--hang' || mode === '--cancel-ignored' || mode === '--end-after-cancel') {
      markReady();
      await new Promise((resolve) => {
        session.cancel = resolve;
      });
      session.cancel = undefined;
      if (mode === '--end-after-cancel') {
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' } },
        });
        return { stopReason: 'end_turn' };
      }
      return { stopReason: 'cancelled' };
    }

    if (mode === '--handler-error' || mode === '--handler-error-close-hang') {
      process.stderr.write('HANDLER_ERROR_STDERR\n');
      throw new Error('FAKE_HANDLER_ERROR');
    }

    if (mode === '--handler-secret') {
      const secret = process.env.SERVICE_API_TOKEN ?? 'missing-secret';
      process.stderr.write(`\u001b[31mAuthorization: Bearer ${secret}\nCookie: sid=cookie-value\u0000\n`);
      throw new Error(`api_key=details-key password=details-password source=/private/${'x'.repeat(5_000)} token=${secret}`);
    }

    if (mode === '--handler-env-secret') {
      const secret = process.env.CODEBUDDY_API_TOKEN ?? 'missing-codebuddy-secret';
      const digest = createHash('sha256').update(secret).digest('hex');
      if (process.env.FAKE_ACP_EXPECTED_DIGEST && digest !== process.env.FAKE_ACP_EXPECTED_DIGEST) {
        throw new Error('unexpected CODEBUDDY_API_TOKEN');
      }
      process.stderr.write(`${secret}\n`);
      throw new Error(secret);
    }

    if (mode === '--excessive-output') {
      for (let index = 0; index < 10; index += 1) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(32) } },
        });
      }
      return { stopReason: 'end_turn' };
    }

    if (mode === '--event-flood') {
      for (let index = 0; index < 200; index += 1) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: `flood-${index}-${'x'.repeat(128)}` },
          },
        });
      }
    }

    const toolCalls = mode === '--oversized-permission'
      ? [{ id: 'oversized-tool', title: `oversized-action-prefix-${'界'.repeat(200_000)}` }]
      : ['fake-tool-1', 'fake-tool-2'].map((id) => ({ id, title: 'Attempt a mutation' }));
    await Promise.all(toolCalls.map(({ id, title }) => client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'edit', status: 'pending' },
    })));
    const permissions = await Promise.all(toolCalls.map(({ id, title }) => requestMutationPermission(
      client,
      params.sessionId,
      id,
      title,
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
    if (mode !== '--cancel-ignored') sessions.get(params.sessionId)?.cancel?.();
  })
  .onRequest(acp.methods.agent.session.close, async ({ params }) => {
    if (mode === '--handler-error-close-hang' || mode === '--close-hang') await new Promise(() => undefined);
    if (mode === '--close-error') throw new Error('FAKE_CLOSE_ERROR');
    closeCount += 1;
    sessions.delete(params.sessionId);
    if (process.env.FAKE_ACP_CLOSE_COUNT_FILE) {
      writeFileSync(process.env.FAKE_ACP_CLOSE_COUNT_FILE, String(closeCount));
    }
    return {};
  });

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);

function requestMutationPermission(client, sessionId, toolCallId, title) {
  return client.request(acp.methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId, title, kind: 'edit', status: 'pending' },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
}

function markReady() {
  if (process.env.FAKE_ACP_HANG_READY_FILE) writeFileSync(process.env.FAKE_ACP_HANG_READY_FILE, 'ready');
}
