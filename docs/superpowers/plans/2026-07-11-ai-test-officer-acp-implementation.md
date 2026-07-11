# AI Test Officer ACP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn DiffGuard into a generic PR/MR testing agent that uses local CodeBuddy over ACP or an OpenAI-compatible API, executes controlled backend/API/browser/mock tests in isolated workspaces, and produces evidence-backed merge gates validated against `TencentBlueKing/bk-aidev#1684`.

**Architecture:** Prepare base/head workspaces before reasoning, scan the checked-out repository, ask an interchangeable `AgentRuntime` for a schema-validated test plan, validate every action against a permission policy, then dispatch by action kind rather than demo case ID. Keep the existing deterministic fallback and Demo Shop regression while adding CodeBuddy ACP, automatic contracts, generic runners, audit artifacts, JUnit, and the real PR acceptance path.

**Tech Stack:** Node.js 22+, TypeScript 5.7, Zod 3.25+, `@agentclientprotocol/sdk` 1.2.1, Playwright 1.49+, Commander, YAML, Node test runner, Vitest.

---

## File map

### Runtime boundary

- Create `agent/src/runtime/agentRuntime.ts`: runtime/domain contracts and normalized agent events.
- Create `agent/src/runtime/runtimeConfig.ts`: CLI/env runtime selection and CodeBuddy executable discovery.
- Create `agent/src/runtime/codeBuddyAcpRuntime.ts`: ACP stdio lifecycle, session, permission, streaming, structured response parsing, cancellation.
- Create `agent/src/runtime/openAiRuntime.ts`: adapt the existing OpenAI-compatible JSON client to `AgentRuntime`.
- Create `agent/src/runtime/runtimeFactory.ts`: select ACP/API/disabled runtime and controlled fallback order.
- Create `agent/src/runtime/fixtures/fakeAcpAgent.mjs`: deterministic ACP process used by integration tests.

### Workspace and repository context

- Create `agent/src/workspace/workspaceManager.ts`: one clone, base/head checkouts, generated directory, cleanup.
- Create `agent/src/workspace/commandRunner.ts`: `spawn(bin, args, { shell: false })`, timeout, redaction-safe evidence.
- Create `agent/src/scanners/repositoryScanner.ts`: detect manifests, commands, routes, framework and test tooling from checkout.
- Modify `agent/src/planners/deployContractResolver.ts`: support `auto` and merge detected contract with explicit overrides.

### Generic planning and execution

- Create `agent/src/planners/testPlan.ts`: Zod schemas for native/http/browser/mock actions and evidence requirements.
- Create `agent/src/planners/testPlanValidator.ts`: path jail, command allowlist, env key filtering and risk validation.
- Create `agent/src/planners/genericTestPlanPlanner.ts`: deterministic baseline plus runtime-generated schema plan.
- Create `agent/src/planners/fixtures/pr1684.ts`: offline PR 1684 context/risk fixture.
- Create `agent/src/executors/runnerRegistry.ts`: dispatch by `action.kind`.
- Create `agent/src/executors/nativeActionRunner.ts`: base/head or head-only commands using the shared workspace.
- Create `agent/src/executors/httpActionRunner.ts`: generic HTTP request and deterministic assertions.
- Create `agent/src/executors/browserActionRunner.ts`: Playwright step DSL, route mocks and evidence.
- Create `agent/src/executors/mockActionRunner.ts`: generic mock journal assertions.
- Create `agent/src/executors/artifactMaterializer.ts`: write only jailed generated artifacts.

### Workflow and delivery

- Modify `agent/src/orchestrator/workflow.ts`: prepare workspace early, scan, plan, validate, execute and clean up.
- Modify `agent/src/index.ts`: add `--runtime`, `--contract auto`, `--browser-mock`, `--ci`.
- Modify `agent/src/types.ts`: replace demo-only matrix assumptions with generic plan/action evidence while keeping a compatibility adapter.
- Create `agent/src/reporters/junitReporter.ts`: CI-compatible test cases and attachments.
- Modify `agent/src/reporters/evidenceBundler.ts`: agent events, permission audit, base/head evidence and generated patch.
- Modify `agent/src/reporters/reportGenerator.ts`: generic action display and artifact links.
- Modify `agent/src/orchestrator/qualityGate.ts`: require dedicated evidence for all high-risk concerns.
- Create `scripts/accept-pr-1684.sh`: reproducible real PR acceptance command.
- Modify `README.md`, `docs/runtime-execution.md`, `package.json`, `agent/package.json`, and `package-lock.json`.

---

### Task 1: Define the runtime domain and configuration

**Files:**
- Create: `agent/src/runtime/agentRuntime.ts`
- Create: `agent/src/runtime/runtimeConfig.ts`
- Test: `agent/src/runtime/runtimeConfig.test.ts`
- Modify: `agent/src/types.ts:7-16`
- Modify: `agent/src/index.ts:13-35`

- [ ] **Step 1: Write failing runtime configuration tests**

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRuntimeConfig } from './runtimeConfig.js';

test('selects local CodeBuddy ACP explicitly', async () => {
  const config = await loadRuntimeConfig({
    mode: 'codebuddy-acp',
    cwd: '/repo',
    env: { CODEBUDDY_COMMAND: '/opt/homebrew/bin/codebuddy' },
  });
  assert.deepEqual(config, {
    mode: 'codebuddy-acp',
    required: true,
    cwd: '/repo',
    timeoutMs: 120_000,
    codebuddy: { command: '/opt/homebrew/bin/codebuddy', args: ['--acp'] },
  });
});

test('auto uses API only when CodeBuddy is unavailable', async () => {
  const config = await loadRuntimeConfig({
    mode: 'auto',
    cwd: '/repo',
    env: { LLM_API_KEY: 'configured' },
    findExecutable: async () => undefined,
  });
  assert.equal(config.mode, 'openai-compatible');
  assert.equal(config.required, false);
});

test('off produces a disabled deterministic runtime', async () => {
  const config = await loadRuntimeConfig({ mode: 'off', cwd: '/repo', env: {} });
  assert.equal(config.mode, 'disabled');
});
```

- [ ] **Step 2: Run the tests and confirm the missing module failure**

Run: `npm run test -w agent -- --test-name-pattern='runtime configuration|CodeBuddy ACP|deterministic runtime'`

Expected: FAIL with `Cannot find module './runtimeConfig.js'`.

- [ ] **Step 3: Add runtime contracts and config implementation**

```ts
// agent/src/runtime/agentRuntime.ts
import type { z } from 'zod';

export type AgentRuntimeKind = 'codebuddy-acp' | 'openai-compatible' | 'disabled';
export type AgentEvent =
  | { type: 'message' | 'thought'; text: string; at: string }
  | { type: 'tool-call'; id: string; title: string; status: string; at: string }
  | { type: 'permission'; id: string; action: string; outcome: 'allowed' | 'denied'; at: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; at: string }
  | { type: 'warning' | 'error'; message: string; at: string };

export interface AgentCapabilities {
  protocol?: 'acp-v1';
  loadSession: boolean;
  prompt: boolean;
}

export interface StructuredTurnInput<T extends z.ZodTypeAny> {
  task: string;
  systemPrompt: string;
  userPrompt: string;
  schema: T;
}

export interface StructuredTurnResult<T> {
  value: T;
  rawText: string;
  events: AgentEvent[];
  sessionId?: string;
}

export interface AgentRuntime {
  readonly kind: AgentRuntimeKind;
  connect(): Promise<AgentCapabilities>;
  generateStructured<T extends z.ZodTypeAny>(input: StructuredTurnInput<T>): Promise<StructuredTurnResult<z.infer<T>>>;
  cancel(reason: string): Promise<void>;
  dispose(): Promise<void>;
}
```

```ts
// agent/src/runtime/runtimeConfig.ts
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export type RuntimeMode = 'auto' | 'codebuddy-acp' | 'openai-compatible' | 'off';
export interface RuntimeConfig {
  mode: 'codebuddy-acp' | 'openai-compatible' | 'disabled';
  required: boolean;
  cwd: string;
  timeoutMs: number;
  codebuddy?: { command: string; args: string[] };
}

export async function loadRuntimeConfig(input: {
  mode: RuntimeMode;
  cwd: string;
  env: Record<string, string | undefined>;
  findExecutable?: (name: string) => Promise<string | undefined>;
}): Promise<RuntimeConfig> {
  const timeoutMs = Number.parseInt(input.env.AGENT_RUNTIME_TIMEOUT_MS ?? '', 10) || 120_000;
  if (input.mode === 'off') return { mode: 'disabled', required: false, cwd: input.cwd, timeoutMs };
  const command = input.env.CODEBUDDY_COMMAND
    ?? await (input.findExecutable ?? ((name) => findOnPath(name, input.env.PATH)))('codebuddy');
  if (command && (input.mode === 'auto' || input.mode === 'codebuddy-acp')) {
    return { mode: 'codebuddy-acp', required: input.mode === 'codebuddy-acp', cwd: input.cwd, timeoutMs, codebuddy: { command, args: ['--acp'] } };
  }
  if (input.mode === 'codebuddy-acp') throw new Error('CodeBuddy ACP runtime required but codebuddy executable was not found.');
  if (input.mode === 'openai-compatible' || input.env.LLM_API_KEY || input.env.DEEPSEEK_API_KEY || input.env.OPENAI_API_KEY) {
    return { mode: 'openai-compatible', required: input.mode === 'openai-compatible', cwd: input.cwd, timeoutMs };
  }
  return { mode: 'disabled', required: false, cwd: input.cwd, timeoutMs };
}

async function findOnPath(name: string, pathValue = ''): Promise<string | undefined> {
  for (const root of pathValue.split(delimiter).filter(Boolean)) {
    const candidate = join(root, name);
    try { await access(candidate); return candidate; } catch { /* continue */ }
  }
  return undefined;
}
```

Add `runtimeMode?: RuntimeMode` and `browserMock: 'allow' | 'deny'` to `WorkflowInput`, and parse `--runtime <mode>` plus `--browser-mock <mode>` in the CLI.

- [ ] **Step 4: Run targeted and full tests**

Run: `npm run test -w agent -- --test-name-pattern='CodeBuddy ACP|runtime configuration|deterministic runtime'`

Expected: PASS, 3 tests.

Run: `npm test`

Expected: existing 47 Agent tests and Demo backend test remain green, plus the 3 new tests.

- [ ] **Step 5: Commit**

```bash
git add agent/src/runtime/agentRuntime.ts agent/src/runtime/runtimeConfig.ts agent/src/runtime/runtimeConfig.test.ts agent/src/types.ts agent/src/index.ts
git commit -m "feat: define agent runtime boundary"
```

### Task 2: Implement CodeBuddy ACP stdio runtime

**Files:**
- Create: `agent/src/runtime/codeBuddyAcpRuntime.ts`
- Create: `agent/src/runtime/codeBuddyAcpRuntime.test.ts`
- Create: `agent/src/runtime/fixtures/fakeAcpAgent.mjs`
- Modify: `agent/package.json`
- Modify: `package-lock.json`

- [ ] **Step 1: Add the official ACP SDK dependency**

Run: `npm install -w agent @agentclientprotocol/sdk@1.2.1 zod@^3.25.0`

Expected: `agent/package.json` declares the ACP SDK and compatible Zod; lockfile resolves without peer warnings.

- [ ] **Step 2: Write failing ACP lifecycle tests**

```ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { CodeBuddyAcpRuntime } from './codeBuddyAcpRuntime.js';

const fixture = join(import.meta.dirname, 'fixtures/fakeAcpAgent.mjs');

test('ACP runtime initializes, streams, denies mutation, and parses JSON', async (t) => {
  const runtime = new CodeBuddyAcpRuntime({ command: process.execPath, args: [fixture], cwd: process.cwd(), timeoutMs: 5_000 });
  t.after(() => runtime.dispose());
  const capabilities = await runtime.connect();
  assert.equal(capabilities.protocol, 'acp-v1');
  const result = await runtime.generateStructured({
    task: 'plan',
    systemPrompt: 'Return JSON.',
    userPrompt: 'Plan tests.',
    schema: z.object({ ok: z.literal(true) }),
  });
  assert.deepEqual(result.value, { ok: true });
  assert.ok(result.events.some((event) => event.type === 'message'));
  assert.ok(result.events.some((event) => event.type === 'permission' && event.outcome === 'denied'));
});

test('ACP runtime terminates a timed out turn', async () => {
  const runtime = new CodeBuddyAcpRuntime({ command: process.execPath, args: [fixture, '--hang'], cwd: process.cwd(), timeoutMs: 50 });
  await assert.rejects(() => runtime.generateStructured({ task: 'hang', systemPrompt: '', userPrompt: '', schema: z.object({ ok: z.boolean() }) }), /timed out/);
  await runtime.dispose();
});
```

- [ ] **Step 3: Add a deterministic fake ACP process**

Implement `fakeAcpAgent.mjs` with `@agentclientprotocol/sdk` agent handlers: initialize with protocol v1, return `sessionId: 'fake-session'`, issue one permission request with `reject_once`, emit `agent_message_chunk` containing `{"ok":true}`, and return `stopReason: 'end_turn'`. When invoked with `--hang`, keep the prompt unresolved until cancelled.

- [ ] **Step 4: Implement the ACP runtime**

Use the official client API and Node/Web stream adapters:

```ts
const child = spawn(config.command, config.args, {
  cwd: config.cwd,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, ...config.env },
});
const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
const value = await acp.client({ name: 'diffguard', version: '0.3.0' })
  .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
    const reject = params.options.find((option) => option.kind === 'reject_once' || option.kind === 'reject_always');
    events.push(permissionEvent(params, reject));
    return reject
      ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  })
  .connectWith(stream, async (ctx) => {
    const initialized = await ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'diffguard', version: '0.3.0' },
    });
    return ctx.buildSession(config.cwd).withSession(async (session) => {
      session.prompt(composePrompt(input));
      return collectUntilStop(session, initialized, events);
    });
  });
```

Aggregate only text `agent_message_chunk` blocks for JSON parsing, normalize tool/plan/usage notifications into `AgentEvent`, drain stderr continuously, retain the active context/session for `cancel()`, race the turn with `AbortSignal.timeout(config.timeoutMs)`, and kill the child in `dispose()`. `generateStructured()` calls `connect()` lazily when needed so both CLI workflow and the gated live smoke have one supported entry path.

- [ ] **Step 5: Run tests and build**

Run: `npm run test -w agent -- --test-name-pattern='ACP runtime'`

Expected: PASS, including timeout cleanup.

Run: `npm run build -w agent`

Expected: TypeScript build succeeds with no SDK type errors.

- [ ] **Step 6: Commit**

```bash
git add agent/package.json package-lock.json agent/src/runtime/codeBuddyAcpRuntime.ts agent/src/runtime/codeBuddyAcpRuntime.test.ts agent/src/runtime/fixtures/fakeAcpAgent.mjs
git commit -m "feat: connect to CodeBuddy over ACP"
```

### Task 3: Add API/disabled runtime adapters and factory

**Files:**
- Create: `agent/src/runtime/openAiRuntime.ts`
- Create: `agent/src/runtime/disabledRuntime.ts`
- Create: `agent/src/runtime/runtimeFactory.ts`
- Test: `agent/src/runtime/runtimeFactory.test.ts`
- Modify: `agent/src/llm/factory.ts:1-21`
- Modify: `agent/src/llm/safeGenerate.ts:1-18`

- [ ] **Step 1: Write failing factory tests**

```ts
test('factory returns ACP, API and disabled implementations', () => {
  assert.equal(createAgentRuntime(acpConfig, deps).kind, 'codebuddy-acp');
  assert.equal(createAgentRuntime(apiConfig, deps).kind, 'openai-compatible');
  assert.equal(createAgentRuntime(disabledConfig, deps).kind, 'disabled');
});

test('API adapter preserves schema validation and events', async () => {
  const runtime = new OpenAiRuntime(fakeJsonClient);
  const result = await runtime.generateStructured({ task: 'x', systemPrompt: 's', userPrompt: 'u', schema: z.object({ value: z.number() }) });
  assert.deepEqual(result.value, { value: 7 });
  assert.equal(result.events.at(-1)?.type, 'message');
});
```

- [ ] **Step 2: Confirm failure**

Run: `npm run test -w agent -- --test-name-pattern='factory returns|API adapter'`

Expected: FAIL because runtime factory modules do not exist.

- [ ] **Step 3: Implement adapters and factory**

`OpenAiRuntime` delegates to the existing `OpenAICompatibleJsonClient`, returns normalized message events, and makes `connect()` return `{ loadSession: false, prompt: true }`. `DisabledRuntime.generateStructured()` throws only when constructed as required; otherwise planners skip it through `runtime.kind === 'disabled'`. `createAgentRuntime()` accepts injected child spawner/JSON client for tests and never silently replaces an explicitly required runtime.

Keep `JsonLlmClient` as a compatibility interface until Task 8; add `asJsonLlmClient(runtime)` so existing analyzers can call the runtime during incremental migration.

- [ ] **Step 4: Verify**

Run: `npm run test -w agent -- --test-name-pattern='factory returns|API adapter'`

Expected: PASS.

Run: `npm test`

Expected: all legacy and new runtime tests pass.

- [ ] **Step 5: Commit**

```bash
git add agent/src/runtime/openAiRuntime.ts agent/src/runtime/disabledRuntime.ts agent/src/runtime/runtimeFactory.ts agent/src/runtime/runtimeFactory.test.ts agent/src/llm/factory.ts agent/src/llm/safeGenerate.ts
git commit -m "refactor: unify local and API runtimes"
```

### Task 4: Prepare one isolated base/head workspace

**Files:**
- Create: `agent/src/workspace/commandRunner.ts`
- Create: `agent/src/workspace/workspaceManager.ts`
- Test: `agent/src/workspace/workspaceManager.test.ts`
- Modify: `agent/src/collectors/contextCollector.ts:5-79`

- [ ] **Step 1: Write failing workspace tests**

```ts
test('prepares base and head once for a GitHub PR', async (t) => {
  const calls: Array<{ bin: string; args: string[]; cwd: string }> = [];
  const manager = new WorkspaceManager({
    makeTempDir: async () => '/tmp/diffguard-test',
    run: async (command) => { calls.push(command); return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 }; },
  });
  const workspace = await manager.prepare(githubContext);
  t.after(() => workspace.cleanup());
  assert.equal(workspace.baseDir, '/tmp/diffguard-test/base');
  assert.equal(workspace.headDir, '/tmp/diffguard-test/head');
  assert.equal(calls.filter((call) => call.args[0] === 'clone').length, 1);
  assert.ok(calls.every((call) => !call.args.join(' ').includes(';')));
});

test('generated paths are jailed under the run directory', async () => {
  const workspace = await manager.prepare(localContext);
  assert.match(workspace.generatedDir, /\.diffguard\/generated\//);
  assert.throws(() => workspace.resolveGenerated('../escape.ts'), /outside generated directory/);
});
```

- [ ] **Step 2: Confirm failure**

Run: `npm run test -w agent -- --test-name-pattern='prepares base|generated paths'`

Expected: FAIL because `WorkspaceManager` is missing.

- [ ] **Step 3: Implement safe process and workspace lifecycle**

`commandRunner.ts` exposes:

```ts
export interface CommandSpec { bin: string; args: string[]; cwd: string; env?: Record<string, string>; timeoutMs?: number; }
export interface CommandResult { exitCode: number; stdout: string; stderr: string; durationMs: number; }
export type CommandRunner = (spec: CommandSpec) => Promise<CommandResult>;
```

Reject NUL bytes, empty binaries, newline-containing arguments, and cwd values outside approved roots. Spawn with `shell: false`; on timeout send SIGTERM then SIGKILL after two seconds.

`WorkspaceManager.prepare()` clones once into `repo`, uses `git worktree add --detach base <baseSha>` and `head <headSha>`, creates `.diffguard/generated/<runId>` under each checkout, and returns an idempotent cleanup that removes worktrees and the temp root. For local inputs, use the provided repo root as head and create a generated directory without mutating tracked files.

- [ ] **Step 4: Preserve source metadata in context collector**

Add `repoRoot?: string`, `prNumber?: number`, and exact base/head revisions to `CollectedContext.source`, so Workspace Manager never reparses the URL or PR body.

- [ ] **Step 5: Verify**

Run: `npm run test -w agent -- --test-name-pattern='prepares base|generated paths|context preserves'`

Expected: PASS.

Run: `npm run build -w agent`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add agent/src/workspace agent/src/collectors/contextCollector.ts agent/src/collectors/contextCollector.test.ts
git commit -m "feat: prepare reusable PR workspaces"
```

### Task 5: Scan the checked-out repository and resolve automatic contracts

**Files:**
- Create: `agent/src/scanners/repositoryScanner.ts`
- Create: `agent/src/scanners/repositoryScanner.test.ts`
- Modify: `agent/src/planners/deployContractResolver.ts:1-74`
- Test: `agent/src/planners/deployContractResolver.test.ts`
- Modify: `agent/src/types.ts:24-64`

- [ ] **Step 1: Write repository scanner tests using temporary fixtures**

```ts
test('discovers the bk-aidev frontend package and safe native commands', async () => {
  await fixture.write('src/frontend/website/package.json', JSON.stringify({
    scripts: { lint: 'eslint --ext .ts,.vue lib/client/src', build: 'npm run build:client', dev: 'node scripts/dev.js' },
    engines: { node: '>= 22' },
    dependencies: { vue: '^3.5.5', '@blueking/cli-service': '0.2.1' },
  }));
  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue'] });
  assert.equal(scan.components[0]?.root, 'src/frontend/website');
  assert.equal(scan.components[0]?.framework, 'vue');
  assert.deepEqual(scan.commands.map((item) => item.name), ['lint', 'build']);
  assert.equal(scan.packageManager, 'npm');
});

test('does not invent a web entrypoint when no reliable signal exists', async () => {
  const scan = await scanRepository({ rootDir: fixture.root, changedPaths: ['src/ui.ts'] });
  assert.equal(scan.entrypoints.web, undefined);
  assert.ok(scan.gaps.some((gap) => gap.code === 'web-entrypoint-unknown'));
});
```

- [ ] **Step 2: Confirm failure**

Run: `npm run test -w agent -- --test-name-pattern='discovers the bk-aidev|does not invent'`

Expected: FAIL because `repositoryScanner.ts` is absent.

- [ ] **Step 3: Implement bounded checkout scanning**

Create these stable types:

```ts
export interface DetectedCommand {
  name: 'lint' | 'typecheck' | 'build' | 'unit' | 'integration' | 'e2e' | 'dev';
  bin: string;
  args: string[];
  cwd: string;
  source: string;
}
export interface RepositoryScan {
  rootDir: string;
  packageManager?: 'npm' | 'pnpm' | 'yarn' | 'uv' | 'pip' | 'go' | 'maven' | 'gradle';
  components: Array<{ id: string; root: string; role: 'web' | 'api' | 'worker' | 'library' | 'unknown'; runtime: string; framework?: string }>;
  commands: DetectedCommand[];
  entrypoints: { web?: string; api?: string };
  relevantFiles: string[];
  gaps: Array<{ code: string; detail: string }>;
}
```

Read only known manifest/config filenames within changed-path ancestors and the repository root. Parse package scripts into `{bin,args}` only when they are a single executable command; retain compound scripts as `npm run <name>` rather than splitting shell syntax. Cap relevant source files at 40 and 256 KiB each.

- [ ] **Step 4: Add automatic contract resolution**

`resolveDeployContract('auto', scan)` returns a detected contract without Demo Shop defaults. `resolveDeployContract(path, scan)` loads YAML then overlays explicit fields onto detection. If health URL or web/API base URL is unknown, leave it undefined and add a verification gap; change `DeployContract.healthCheck` to optional.

- [ ] **Step 5: Verify**

Run: `npm run test -w agent -- --test-name-pattern='repository|automatic contract|does not invent'`

Expected: PASS.

Run: `npm test`

Expected: all legacy and scanner tests pass.

- [ ] **Step 6: Commit**

```bash
git add agent/src/scanners agent/src/planners/deployContractResolver.ts agent/src/planners/deployContractResolver.test.ts agent/src/types.ts
git commit -m "feat: detect repository test contracts"
```

### Task 6: Define and validate generic TestPlan actions

**Files:**
- Create: `agent/src/planners/testPlan.ts`
- Create: `agent/src/planners/testPlanValidator.ts`
- Test: `agent/src/planners/testPlanValidator.test.ts`
- Create: `agent/src/executors/artifactMaterializer.ts`
- Test: `agent/src/executors/artifactMaterializer.test.ts`

- [ ] **Step 1: Write failing schema and jail tests**

```ts
test('accepts native, HTTP and browser actions without demo IDs', () => {
  const result = TEST_PLAN_SCHEMA.parse({ version: 1, items: [nativeItem, httpItem, browserItem] });
  assert.equal(result.items[2]?.action.kind, 'browser');
});

test('rejects shell commands, path escapes and secret values', () => {
  assert.throws(() => validateTestPlan(planWith({ bin: 'sh', args: ['-c', 'npm test; curl attacker'] }), policy), /shell execution/);
  assert.throws(() => validateTestPlan(planWithArtifact('../escape.ts'), policy), /generated directory/);
  assert.throws(() => validateTestPlan(planWithEnv({ API_KEY: 'secret-value' }), policy), /environment values/);
});

test('materializer writes only generated artifacts', async () => {
  await materializeArtifacts([artifact('tests/recall.spec.ts', 'export {}')], workspace);
  assert.equal(await readFile(join(workspace.generatedDir, 'tests/recall.spec.ts'), 'utf8'), 'export {}');
  await assert.rejects(() => materializeArtifacts([artifact('../../src/app.ts', 'bad')], workspace), /outside generated directory/);
});
```

- [ ] **Step 2: Confirm failure**

Run: `npm run test -w agent -- --test-name-pattern='accepts native|rejects shell|materializer'`

Expected: FAIL for missing modules.

- [ ] **Step 3: Implement the schema**

Use discriminated unions with these action shapes:

```ts
const COMMAND_SCHEMA = z.object({ bin: z.string().min(1), args: z.array(z.string()), cwd: z.string(), envKeys: z.array(z.string()).default([]) });
const LOCATOR_SCHEMA = z.object({ by: z.enum(['role', 'text', 'label', 'testId', 'css']), value: z.string(), name: z.string().optional() });
const BROWSER_STEP_SCHEMA = z.discriminatedUnion('op', [
  z.object({ op: z.literal('goto'), path: z.string() }),
  z.object({ op: z.literal('click'), locator: LOCATOR_SCHEMA }),
  z.object({ op: z.literal('fill'), locator: LOCATOR_SCHEMA, value: z.string() }),
  z.object({ op: z.literal('assertVisible'), locator: LOCATOR_SCHEMA }),
  z.object({ op: z.literal('assertHidden'), locator: LOCATOR_SCHEMA }),
  z.object({ op: z.literal('assertText'), locator: LOCATOR_SCHEMA, value: z.string() }),
  z.object({ op: z.literal('assertRequestJson'), urlPattern: z.string(), path: z.string(), equals: z.unknown() }),
]);
```

`TestPlanItem` includes `comparison`, `risk`, `source`, `oracle`, `evidence`, `timeoutMs` and one action:

- native: command plus expected exit code;
- http: method/url/headers/body and status/JSON assertions;
- browser: baseUrl, optional start command, route mocks, steps;
- mock: journal URL, request match and count/body assertions.

Generated artifacts are separate from actions and include `relativePath`, `content`, and `purpose`.

- [ ] **Step 4: Implement validation and materialization**

`validateTestPlan(plan, policy)` enforces:

- unique IDs matching `/^[A-Z][A-Z0-9-]{2,63}$/`;
- 1–50 items and maximum 20 generated artifacts;
- allowed binaries derived from `RepositoryScan` plus `node`, `npm`, `npx`, `go`, `uv`, `pytest`, `mvn`, `gradle` only when their manifest exists;
- no `sh -c`, `bash -c`, redirects, control operators or newline arguments;
- relative cwd under head/base root;
- env key references only, never env values;
- browser mocks only when CLI policy is `allow`;
- every high-risk item requires at least one machine evidence type.

Materializer uses `resolve`/`relative`, rejects symlinks in parent directories, creates files with mode `0o600`, and returns SHA-256 plus relative paths for audit.

- [ ] **Step 5: Verify**

Run: `npm run test -w agent -- --test-name-pattern='TestPlan|native, HTTP|rejects shell|materializer'`

Expected: PASS.

Run: `npm run build -w agent`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add agent/src/planners/testPlan.ts agent/src/planners/testPlanValidator.ts agent/src/planners/testPlanValidator.test.ts agent/src/executors/artifactMaterializer.ts agent/src/executors/artifactMaterializer.test.ts
git commit -m "feat: validate generic test plans"
```

### Task 7: Generate a generic plan with PR 1684 risk coverage

**Files:**
- Create: `agent/src/planners/genericTestPlanPlanner.ts`
- Create: `agent/src/planners/genericTestPlanPlanner.test.ts`
- Create: `agent/src/planners/fixtures/pr1684.ts`
- Modify: `agent/prompts/test-planning.md`
- Modify: `agent/src/analyzers/changeAnalyzer.ts:1-102`

- [ ] **Step 1: Write the PR 1684 fixture test**

```ts
test('plans dedicated recall-channel coverage for PR 1684', async () => {
  const plan = await planGenericTests({
    context: PR_1684_CONTEXT,
    scan: PR_1684_SCAN,
    changeAnalysis: PR_1684_ANALYSIS,
    runtime: fakeRuntimeReturning(PR_1684_RUNTIME_PLAN),
    browserMock: 'allow',
  });
  const text = plan.items.map((item) => `${item.title} ${item.oracle}`).join('\n');
  assert.match(text, /最后一个.*不可取消/);
  assert.match(text, /dense-only/);
  assert.match(text, /bm25-only/);
  assert.match(text, /RRF/);
  assert.match(text, /结果摘要/);
  assert.ok(plan.items.some((item) => item.action.kind === 'native'));
  assert.ok(plan.items.some((item) => item.action.kind === 'browser'));
  assert.ok(plan.items.every((item) => !/^M-00[1-6]$/.test(item.id)));
});

test('keeps deterministic native coverage when the runtime fails', async () => {
  const plan = await planGenericTests({ ...baseInput, runtime: failingRuntime, browserMock: 'deny' });
  assert.ok(plan.items.some((item) => item.action.kind === 'native'));
  assert.ok(plan.gaps.some((gap) => gap.code === 'agent-runtime-failed'));
});
```

- [ ] **Step 2: Confirm failure**

Run: `npm run test -w agent -- --test-name-pattern='recall-channel coverage|deterministic native'`

Expected: FAIL because generic planner and fixture are missing.

- [ ] **Step 3: Implement the deterministic baseline**

Build native items from detected `lint`, `typecheck`, `unit`, and `build` commands. Use `base-head` for existing regression commands and `head-only` for new feature/browser acceptance. Derive risk hints from changed Vue/HTTP/type files; for the exact semantic cluster `recall_channels|dense|bm25|rrf`, emit five high-risk requirements:

1. at least one and last cannot be removed;
2. dense-only / bm25-only / mixed state reachability;
3. payload contains `recall_channels` and compatibility `query_function` mapping;
4. RRF visible only in mixed and weights complement to 100%;
5. result summary matches selected channels.

These are requirement/oracle constraints, not hardcoded API endpoints or selectors. The runtime supplies executable browser locators/routes after inspecting the checkout.

- [ ] **Step 4: Implement runtime planning and merge**

Send bounded `RepositoryScan`, diff clips, requirement text, deterministic requirements and `TEST_PLAN_SCHEMA` JSON contract to `AgentRuntime.generateStructured()`. Merge by normalized requirement signature, keep deterministic native items, cap runtime additions at 20, validate, and make one repair turn when schema validation fails. On auto-mode failure return baseline plus a blocking/warning gap based on risk; on required mode rethrow.

- [ ] **Step 5: Verify**

Run: `npm run test -w agent -- --test-name-pattern='recall-channel coverage|deterministic native|generic planner'`

Expected: PASS.

Run: `npm test`

Expected: all legacy and new planning tests pass.

- [ ] **Step 6: Commit**

```bash
git add agent/src/planners/genericTestPlanPlanner.ts agent/src/planners/genericTestPlanPlanner.test.ts agent/src/planners/fixtures/pr1684.ts agent/prompts/test-planning.md agent/src/analyzers/changeAnalyzer.ts
git commit -m "feat: plan risk-driven full-stack tests"
```

### Task 8: Execute native, HTTP, browser and mock actions by kind

**Files:**
- Create: `agent/src/executors/actionResult.ts`
- Create: `agent/src/executors/runnerRegistry.ts`
- Create: `agent/src/executors/nativeActionRunner.ts`
- Create: `agent/src/executors/httpActionRunner.ts`
- Create: `agent/src/executors/browserActionRunner.ts`
- Create: `agent/src/executors/mockActionRunner.ts`
- Test: `agent/src/executors/runnerRegistry.test.ts`
- Test: `agent/src/executors/httpActionRunner.test.ts`
- Test: `agent/src/executors/browserActionRunner.test.ts`
- Modify: `agent/package.json`
- Modify: `package-lock.json`

- [ ] **Step 1: Declare Playwright as an Agent dependency**

Run: `npm install -w agent @playwright/test@^1.49.0`

Expected: dependency is declared in `agent/package.json`; lockfile remains deterministic.

- [ ] **Step 2: Write failing runner tests**

```ts
test('registry dispatches by action kind instead of case ID', async () => {
  const result = await registry.execute(browserPlanItem, executionContext);
  assert.equal(result.id, 'RECALL-BROWSER-001');
  assert.equal(browserRunner.calls.length, 1);
});

test('HTTP runner records request and JSON assertion evidence', async () => {
  const result = await runHttpAction(httpItem, { fetch: fakeFetch({ status: 200, body: { finalPrice: 76 } }) });
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.evidence.http?.[0]?.response, { finalPrice: 76 });
});

test('browser runner mocks APIs and captures selected request payload', async () => {
  const result = await runBrowserAction(recallBrowserItem, {
    launch: () => fakeBrowserForRecallChannels(),
    artifactsDir: '/tmp/evidence',
  });
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.evidence.requests?.[0]?.body.recall_channels, ['dense', 'bm25']);
  assert.ok(result.evidence.files?.some((file) => file.kind === 'trace'));
});
```

- [ ] **Step 3: Define normalized execution results**

```ts
export interface ActionResult {
  id: string;
  title: string;
  risk: 'low' | 'medium' | 'high';
  status: 'passed' | 'failed' | 'skipped' | 'not_run';
  category?: 'business' | 'environment' | 'test' | 'mock' | 'baseline' | 'unknown';
  reason?: string;
  base?: ActionRun;
  head?: ActionRun;
  evidence: {
    processes?: ProcessEvidence[];
    http?: HttpEvidence[];
    requests?: RequestEvidence[];
    files?: Array<{ kind: 'screenshot' | 'trace' | 'video' | 'report' | 'generated'; path: string }>;
  };
}
```

- [ ] **Step 4: Implement runners**

Native Runner executes the same command in base/head for `base-head`; classification rules are:

- base 0/head nonzero → PR-attributable `test` failure;
- base nonzero/head nonzero → `baseline` unless head introduces distinct failures;
- head 0 → passed, with base retained as context.

HTTP Runner supports exact status, JSON pointer equality, numeric bounds, array membership and schema-like required keys. It redacts configured headers before storing evidence.

Browser Runner:

- starts an optional detected service command and waits for configured URL/health;
- rejects route mocks unless policy is `allow`;
- translates locator DSL to `getByRole`, `getByText`, `getByLabel`, `getByTestId`, or `locator`;
- registers `page.route` mocks before navigation;
- records matching requests before assertions;
- enables trace, screenshot-on-failure, video-on-failure, console and page errors;
- runs every step with a per-step timeout and closes context/browser in `finally`.

Mock Runner performs journal GET and deterministic method/path/body/count assertions.

Runner Registry maps `native`, `http`, `browser`, and `mock` to runners. Unknown kinds are impossible after schema parsing; a defensive default returns an `unknown` skipped result.

- [ ] **Step 5: Verify runners**

Run: `npm run test -w agent -- --test-name-pattern='registry dispatches|HTTP runner|browser runner'`

Expected: PASS.

Run: `npm run build -w agent`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add agent/src/executors/actionResult.ts agent/src/executors/runnerRegistry.ts agent/src/executors/nativeActionRunner.ts agent/src/executors/httpActionRunner.ts agent/src/executors/browserActionRunner.ts agent/src/executors/mockActionRunner.ts agent/src/executors/runnerRegistry.test.ts agent/src/executors/httpActionRunner.test.ts agent/src/executors/browserActionRunner.test.ts agent/package.json package-lock.json
git commit -m "feat: execute generic full-stack test actions"
```

### Task 9: Migrate the workflow, quality gate and reports

**Files:**
- Modify: `agent/src/orchestrator/workflow.ts:19-87`
- Modify: `agent/src/orchestrator/workflow.test.ts`
- Modify: `agent/src/index.ts:13-45`
- Modify: `agent/src/types.ts:1-170`
- Modify: `agent/src/reporters/evidenceBundler.ts`
- Modify: `agent/src/reporters/evidenceBundler.test.ts`
- Create: `agent/src/reporters/junitReporter.ts`
- Create: `agent/src/reporters/junitReporter.test.ts`
- Modify: `agent/src/reporters/reportGenerator.ts`
- Modify: `agent/src/reporters/reportGenerator.test.ts`
- Modify: `agent/src/orchestrator/qualityGate.ts:34-171`
- Modify: `agent/src/orchestrator/qualityGate.test.ts`

- [ ] **Step 1: Write failing workflow artifact tests**

```ts
test('workflow writes generic plan, audit, JUnit and run index', async () => {
  const result = await runWorkflow(input, fakeDependencies);
  assert.equal(result.decision, '建议合并');
  for (const name of ['run.json', 'test-plan.json', 'agent-events.jsonl', 'permission-audit.jsonl', 'junit.xml', 'report.html']) {
    assert.equal(await exists(join(input.outDir, name)), true, name);
  }
  assert.equal(fakeDependencies.workspace.cleanupCalls, 1);
  assert.equal(fakeDependencies.runtime.disposeCalls, 1);
});

test('high-risk browser gap cannot produce merge approval', async () => {
  const gate = evaluateQualityGate({ plan: highRiskBrowserPlan, results: nativeOnlyResults, gaps: [browserEnvironmentGap] });
  assert.equal(gate.decision, '需要人工确认');
});

test('JUnit escapes output and links evidence', () => {
  const xml = generateJUnit([failedResultWithHtmlChars]);
  assert.match(xml, /&lt;script&gt;/);
  assert.match(xml, /trace\.zip/);
});

test('evidence redacts credentials and records generated patches', async () => {
  const bundle = await bundleEvidence({
    results: [resultWithHeaders({ authorization: 'Bearer secret', cookie: 'sid=secret' })],
    generated: [generatedFile('tests/recall.spec.ts', 'test("recall", () => {})')],
  });
  assert.doesNotMatch(JSON.stringify(bundle), /Bearer secret|sid=secret/);
  assert.match(bundle.generatedPatch, /tests\/recall\.spec\.ts/);
});
```

- [ ] **Step 2: Confirm failure**

Run: `npm run test -w agent -- --test-name-pattern='generic plan, audit|browser gap|JUnit escapes'`

Expected: FAIL because generic workflow artifacts are missing.

- [ ] **Step 3: Reorder and migrate workflow**

Implement this exact lifecycle inside one `try/finally`:

```ts
const context = await collectContext(input);
const workspace = await workspaceManager.prepare(context);
let runtime: AgentRuntime | undefined;
try {
  const scan = await scanRepository({ rootDir: workspace.headDir, changedPaths: context.changedPaths });
  const contract = await resolveDeployContract(input.contractPath, scan);
  runtime = await runtimeFactory.create({ input, cwd: workspace.headDir });
  const analysis = await analyzeChange(context, asJsonLlmClient(runtime));
  const plan = await planGenericTests({ context, scan, contract, analysis, runtime, browserMock: input.browserMock });
  const validated = validateTestPlan(plan, buildPolicy(scan, workspace, input));
  const generated = await materializeArtifacts(validated.artifacts, workspace);
  const results = await runnerRegistry.executeAll(validated.items, { workspace, contract, generated, testRunId });
  return await writeDeliverables({ context, scan, contract, analysis, plan: validated, results, runtimeEvents, permissionAudit });
} finally {
  await runtime?.dispose();
  await workspace.cleanup();
}
```

Keep `--mode dry-run`: prepare context/scan/plan but do not run actions; results remain `not_run`, and the gate reports confirmation when high risk exists. Preserve Demo Shop by converting legacy matrix items into generic actions until its hardcoded executors are removed after regression proves parity.

- [ ] **Step 4: Implement artifacts and gate**

Write:

- `run.json`: top-level index, revisions, runtime, scan, decision and artifact paths;
- `test-plan.json`: validated plan;
- `agent-events.jsonl`: normalized events;
- `permission-audit.jsonl`: permission events only;
- `generated-tests.patch`: unified diff of Agent-created test/fixture/mock files only;
- `junit.xml`: one testcase per action;
- `report.html` and existing Markdown report.

Update the gate to compare high-risk concerns against dedicated passed plan items, not IDs. Any high-risk `skipped`, `not_run`, environment failure, invalid runtime-required plan, or mock-only result when real integration is required creates a blocking gap.

- [ ] **Step 5: Add CLI exit behavior**

Add options:

```text
--runtime auto|codebuddy-acp|openai-compatible|off
--contract auto|<path>
--browser-mock allow|deny
--ci
```

With `--ci`, set exit code 1 for `不建议合并` and exit code 2 for `需要人工确认`; otherwise keep exit 0 and print the decision for local exploration.

- [ ] **Step 6: Verify workflow and regression**

Run: `npm run test -w agent -- --test-name-pattern='generic plan, audit|browser gap|JUnit escapes|evidence redacts|workflow'`

Expected: PASS.

Run: `npm run demo`

Expected: Demo report still reaches the existing intentional business failure and writes the new artifacts.

Run: `npm test && npm run build`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add agent/src/orchestrator agent/src/index.ts agent/src/types.ts agent/src/reporters
git commit -m "feat: produce evidence-backed generic quality gates"
```

### Task 10: Validate CodeBuddy and `bk-aidev#1684` end to end

**Files:**
- Create: `agent/src/runtime/codeBuddyAcpRuntime.live.test.ts`
- Create: `scripts/accept-pr-1684.sh`
- Modify: `package.json`
- Modify: `README.md`
- Modify: `docs/runtime-execution.md`
- Create: `docs/acceptance/pr-1684.md`

- [ ] **Step 1: Add a gated real CodeBuddy smoke test**

```ts
test('live CodeBuddy ACP returns a schema-valid test plan', { skip: process.env.DIFFGUARD_LIVE_CODEBUDDY !== '1', timeout: 180_000 }, async (t) => {
  const runtime = new CodeBuddyAcpRuntime({ command: process.env.CODEBUDDY_COMMAND ?? 'codebuddy', args: ['--acp'], cwd: process.cwd(), timeoutMs: 120_000 });
  t.after(() => runtime.dispose());
  const result = await runtime.generateStructured({
    task: 'health-check',
    systemPrompt: 'Return only JSON matching the requested schema. Do not use tools.',
    userPrompt: 'Return {"status":"ok"}.',
    schema: z.object({ status: z.literal('ok') }),
  });
  assert.equal(result.value.status, 'ok');
});
```

- [ ] **Step 2: Add the acceptance script and npm command**

`scripts/accept-pr-1684.sh` must use `set -euo pipefail`, resolve the repository root, and execute:

```bash
npm run agent -- run \
  --pr-url https://github.com/TencentBlueKing/bk-aidev/pull/1684 \
  --contract auto \
  --mode execute \
  --runtime codebuddy-acp \
  --browser-mock allow \
  --out reports/pr-1684
```

Add `"accept:pr1684": "bash scripts/accept-pr-1684.sh"` to root `package.json`.

- [ ] **Step 3: Run offline acceptance first**

Run: `npm test`

Expected: all unit/integration tests pass, including the offline PR 1684 fixture; the live test is explicitly skipped.

Run: `npm run build`

Expected: all workspaces build.

Run: `npm run demo`

Expected: Demo Shop still provides API/browser/mock evidence and its intentional failure is correctly attributed.

- [ ] **Step 4: Run real CodeBuddy ACP smoke**

Run: `DIFFGUARD_LIVE_CODEBUDDY=1 npm run test -w agent -- --test-name-pattern='live CodeBuddy ACP'`

Expected: PASS and a schema-valid `{status:'ok'}` result. If authentication is unavailable, the test must fail with an explicit runtime/authentication message rather than hang.

- [ ] **Step 5: Run real PR acceptance**

Run: `npm run accept:pr1684`

Expected deliverables:

```text
reports/pr-1684/run.json
reports/pr-1684/test-plan.json
reports/pr-1684/agent-events.jsonl
reports/pr-1684/permission-audit.jsonl
reports/pr-1684/generated-tests.patch
reports/pr-1684/junit.xml
reports/pr-1684/report.html
```

Acceptance assertions:

- plan has native and recall-channel-specific browser or component actions;
- no fixed `M-001`–`M-006` IDs appear in the external PR plan;
- at least one native check executes in the real checkout;
- dense-only, bm25-only, mixed, last-option, RRF and result-summary risks appear as dedicated items;
- when the app cannot start, browser/component evidence is marked as a blocking gap, never passed by simulation;
- report links the actual process/trace/screenshot/request artifacts that exist;
- target checkout has no commits or pushes and only `.diffguard/generated` contains Agent-created files;
- gate decision matches the evidence and current failing GitHub checks are not blindly attributed to the PR.

- [ ] **Step 6: Record acceptance evidence and document operation**

Write `docs/acceptance/pr-1684.md` with the exact commit, CodeBuddy version, command, durations, executed plan item table, artifact paths, decision, gaps and any environment limitations. Update README/runtime docs with local ACP config, API alternative, permission model, `--contract auto`, mock disclosure and CI exit codes.

- [ ] **Step 7: Final verification**

Run: `git diff --check`

Expected: no output.

Run: `npm test && npm run build`

Expected: PASS.

Run: `git status --short`

Expected: only intended source/docs changes before commit; generated reports remain ignored.

- [ ] **Step 8: Commit**

```bash
git add agent/src/runtime/codeBuddyAcpRuntime.live.test.ts scripts/accept-pr-1684.sh package.json README.md docs/runtime-execution.md docs/acceptance/pr-1684.md
git commit -m "test: validate AI test officer on PR 1684"
```

---

## Completion audit

Before declaring the feature complete, map every design requirement to evidence:

| Requirement | Authoritative evidence |
|---|---|
| Local CodeBuddy uses ACP | live ACP test, `agent-events.jsonl`, runtime metadata in `run.json` |
| LLM API remains supported | OpenAI runtime adapter tests and existing fake HTTP tests |
| Target source is not modified | workspace jail tests, generated path hashes, clean target git status |
| Generic, non-demo planning | PR 1684 plan IDs/actions and absence of demo payloads |
| Backend/API/browser/mock coverage | runner unit/integration tests plus Demo and PR artifacts |
| Base/head attribution | workspace/native runner tests and per-action base/head evidence |
| Mock fallback is disclosed | plan policy, report gap/label and PR 1684 acceptance report |
| Evidence-backed gate | quality gate tests, JUnit, HTML links and existing artifact checks |
| Safe command/permission handling | validator tests, permission audit and no shell execution |
| Cleanup/cancellation | ACP timeout test, workspace cleanup assertions, no leftover child services |
| PR 1684 acceptance | `docs/acceptance/pr-1684.md` plus the actual `reports/pr-1684` artifact set |

Do not mark completion if a high-risk PR 1684 scenario is only described but neither executed nor reported as a blocking gap.
