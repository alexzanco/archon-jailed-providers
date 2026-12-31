import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  type CredentialStatus,
  clampEffort,
  type IAgentProvider,
  type ProviderCapabilities,
  type ProviderChunk,
  type ProviderDiagnostics,
  type ProviderModelCatalog,
  type SendQueryOptions,
  sessionPreview,
} from '@archon/provider-contract';
import type { ProviderLogSink } from '@archon/provider-contract/plugin';
import { type BudgetExceeded, BudgetFuse } from '../fuse/budget-fuse';
import { resolveBudget } from '../fuse/resolve';
import { misconfigured, previewText, TurnFailure } from '../jail/failure';
import { userHome } from '../jail/home';
import { configurePluginLog, pluginLog } from '../jail/log';
import {
  STDIN_FILE_ZAI_CORE_VERSION,
  STDIN_PROMPT_BYTES,
  supervisorTakesStdinFile,
  writePromptFile,
} from '../jail/long-prompt';
import {
  buildSupervisedCommand,
  createSessionFolder,
  expandTilde,
  isSessionId,
  openSessionFolder,
  providerSessionsRoot,
  resolveExecutable,
  type SupervisorSpec,
  trustedSupervisorPath,
  writeSessionMarker,
} from '../jail/os-jail';
import { resolveSandbox } from '../jail/sandbox';
import {
  parseSupervisorEnvelope,
  SUPERVISOR_SETUP_FAILURES,
  failedAfterOk,
  type SupervisorEnvelope,
  unreportedFailure,
} from '../jail/supervisor-output';
import {
  copyTranscripts,
  recordSupervisorReport,
  transcriptCopyTarget,
} from '../jail/transcript-copy';
import {
  DEFAULT_HEARTBEAT_MS,
  failedResult,
  type ProcessExit,
  type RunningProcess,
  startProcess,
  startTurnLimit,
  stopFailure,
  ToolCallTracker,
  TurnStop,
  toTurnFailure,
  withTicks,
} from '../jail/turn';
import {
  API_KEY_ENV,
  API_KEY_HINT,
  AUTH_CHOICE_HINT,
  buildEnv,
  DEFAULT_HELPER_MODEL,
  HELPER_MODEL_ENV,
  isAuthFailure,
  JAIL_ENV,
  locateApiKeyFile,
  locateClaudeSetupToken,
  readApiKey,
  readClaudeSetupToken,
  SETUP_HINT,
  TOKEN_ENV,
} from './auth';
import { CLAUDE_CLI_CAPABILITIES } from './capabilities';
import { classifyResultError } from './classify';
import { CLAUDE_CLI_EFFORTS, type ClaudeCliConfig, parseClaudeCliConfig } from './config';
import { CLAUDE_CLI_PROVIDER_ID } from './descriptor';
import {
  type ClaudeEvent,
  claudeEvents,
  sessionCostSoFar,
  summarizeStream,
  tailStdout,
  tailTranscripts,
  tokenUsage,
  transcriptFiles,
  transcriptOffsets,
} from './stream';

export interface ClaudeCliProviderOptions {
  /** The `_archon/log` sink from `serveProvider`. */
  hostLog?: ProviderLogSink;
  /** Silence before a heartbeat (default 45 s). Tests shorten it. */
  heartbeatMs?: number;
}

/** Everything a turn decided before starting the CLI. */
interface ClaudeTurnPlan {
  binary: string;
  supervisor?: { spec: SupervisorSpec; path: string };
  fuse?: BudgetFuse;
  /** Real credentials that enter the CLI's environment: empty for a relayed run. */
  secrets: Record<string, string>;
  /** Host credential file the supervisor relays, so the jail holds no real credential. */
  relay?: { kind: 'anthropic-api-key' | 'claude-setup-token'; path: string };
  model?: string;
  effort?: string;
  schema?: Record<string, unknown>;
  helperModel?: string;
}

/** The jailed HOME of a turn. */
interface Capture {
  directory: string;
  /** A resumed session reuses its folder. */
  resumed: boolean;
}

/**
 * Drives the unmodified `claude -p` inside the consumer's bwrap supervisor, one process per
 * turn. Port of the fork's in-process ClaudeCliProvider onto the plugin contract.
 *
 * The session id is chosen up front (`--session-id`), so a fresh jailed turn creates its
 * capture folder at its final name. Inside the jail the supervisor holds the CLI's stdout
 * until it exits; the session transcript in the jailed HOME is the live view.
 */
export class ClaudeCliProvider implements IAgentProvider {
  constructor(private readonly options: ClaudeCliProviderOptions = {}) {}

  getType(): string {
    return CLAUDE_CLI_PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return CLAUDE_CLI_CAPABILITIES;
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options: SendQueryOptions = {}
  ): AsyncGenerator<ProviderChunk> {
    const env = turnEnv(options);
    const stop = new TurnStop();
    const onAbort = (): void => stop.trigger({ kind: 'cancel' });
    options.abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (options.abortSignal?.aborted) onAbort();
    let tools = new ToolCallTracker(CLAUDE_CLI_PROVIDER_ID, undefined);
    let plan: ClaudeTurnPlan | undefined;
    let capture: Capture | undefined;
    let proc: RunningProcess | undefined;
    let sessionId = resumeSessionId;
    let announced = false;
    let retain = false;
    let disarm = (): void => undefined;
    let promptFile: ReturnType<typeof writePromptFile> | undefined;

    try {
      const config = this.configureLog(options.assistantConfig);
      disarm = startTurnLimit(stop, config.maxTurnSeconds);
      if (resumeSessionId !== undefined && !isSessionId(resumeSessionId)) {
        throw misconfigured(`Invalid Claude session ID: ${resumeSessionId}`);
      }
      plan = planTurn(config, options, env, exceeded => {
        tools.onBudgetExceeded(exceeded);
        if (exceeded.enforcement === 'enforce') stop.trigger({ kind: 'budget', exceeded });
      });
      tools = new ToolCallTracker(CLAUDE_CLI_PROVIDER_ID, plan.fuse);
      if (stop.stopped()) return;

      // Too long for one argument: the CLI reads it from stdin instead.
      const promptBytes = Buffer.byteLength(prompt, 'utf8');
      const onStdin = promptBytes > STDIN_PROMPT_BYTES;
      if (onStdin && plan.supervisor) {
        if (!(await supervisorTakesStdinFile(plan.supervisor.path, buildEnv(env)))) {
          throw misconfigured(
            `the prompt is ${promptBytes} bytes, more than one argument can carry, and ` +
              `supervisor ${plan.supervisor.path} has no \`run --stdin-file\`: ` +
              `build it on zai-core ${STDIN_FILE_ZAI_CORE_VERSION} or later.`
          );
        }
        if (stop.stopped()) return;
      }

      const newSessionId = resumeSessionId ? undefined : randomUUID();
      sessionId = resumeSessionId ?? newSessionId;
      if (plan.supervisor) {
        capture =
          resumeSessionId !== undefined
            ? {
                directory: openSessionFolder(
                  CLAUDE_CLI_PROVIDER_ID,
                  resumeSessionId,
                  cwd,
                  'Claude session'
                ),
                resumed: true,
              }
            : {
                directory: createSessionFolder(CLAUDE_CLI_PROVIDER_ID, newSessionId),
                resumed: false,
              };
        retain = capture.resumed;
      }

      if (onStdin && plan.supervisor) {
        promptFile = writePromptFile(CLAUDE_CLI_PROVIDER_ID, prompt);
      }
      const args = buildClaudeArgs({
        ...(onStdin ? {} : { prompt }),
        ...(plan.model ? { model: plan.model } : {}),
        ...(plan.effort ? { effort: plan.effort } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(newSessionId ? { newSessionId } : {}),
        ...(plan.schema ? { schema: plan.schema } : {}),
        ...(plan.helperModel ? { helperModel: plan.helperModel } : {}),
      });
      const costBefore =
        resumeSessionId && capture
          ? sessionCostSoFar(capture.directory, resumeSessionId)
          : undefined;
      const command =
        plan.supervisor && capture
          ? buildSupervisedCommand({
              supervisorPath: plan.supervisor.path,
              policyPath: plan.supervisor.spec.policyPath,
              captureRoot: capture.directory,
              reuseCaptureRoot: capture.resumed,
              // By name only: a secret never appears on argv. A relayed credential is named
              // by file; the supervisor reads it and the jail gets only a per-run secret.
              extraArgs: [
                ...[...Object.keys(plan.secrets), ...Object.keys(JAIL_ENV)].flatMap(name => [
                  '--pass-env',
                  name,
                ]),
                ...(plan.relay ? ['--credential', `${plan.relay.kind}:${plan.relay.path}`] : []),
                ...(promptFile ? ['--stdin-file', promptFile.path] : []),
              ],
              binary: plan.binary,
              args,
            })
          : { command: plan.binary, args };
      pluginLog().info('claude_cli.turn_started', {
        model: plan.model ?? null,
        effort: plan.effort ?? null,
        jailed: plan.supervisor !== undefined,
        resumed: resumeSessionId !== undefined,
        budget: plan.fuse !== undefined,
      });
      // A resumed session appends to its transcript: follow from its current end.
      const offsets = capture ? transcriptOffsets(capture.directory) : undefined;
      proc = startProcess({
        ...command,
        cwd,
        env: buildEnv(env, plan.secrets),
        ...(onStdin && !plan.supervisor ? { stdin: prompt } : {}),
      });

      const running = proc;
      const heartbeatMs = this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
      let lastEmit = Date.now();
      let liveEvents = 0;
      let textBlocks = 0;
      // The same call can show up in a transcript and again in the final stream.
      const seenCalls = new Set<string>();
      const onEvent = (event: ClaudeEvent): ProviderChunk[] => {
        liveEvents += 1;
        const chunks: ProviderChunk[] = [];
        if (!announced && sessionId) {
          // The CLI is running the session: announce it, so a cancelled turn can resume.
          announced = true;
          if (capture) retain = true;
          chunks.push({ type: 'session', sessionId });
        }
        if (event.kind === 'text') {
          textBlocks += 1;
          chunks.push({ type: 'agent_message_chunk', text: event.text });
        } else if (event.kind === 'call') {
          if (event.id !== 'tool' && seenCalls.has(event.id)) return chunks;
          seenCalls.add(event.id);
          chunks.push(...tools.start(event.id, event.name, event.input).chunks);
        } else if (event.kind === 'tool_result') {
          chunks.push(
            ...tools.finish(event.id, event.output, event.isError ? 'failed' : 'completed')
          );
        }
        return chunks;
      };
      const live = capture
        ? tailTranscripts(capture.directory, running.exited, offsets)
        : tailStdout(() => running.stdout(), running.exited);
      for await (const step of withTicks(live, Math.min(heartbeatMs, 5000), stop.promise)) {
        const chunks: ProviderChunk[] = [];
        if (step.kind === 'item') chunks.push(...onEvent(step.item));
        else if (step.kind === 'tick') {
          chunks.push(...tools.drainWarnings());
          if (chunks.length === 0 && Date.now() - lastEmit >= heartbeatMs) {
            chunks.push({ type: 'heartbeat' });
          }
        }
        for (const chunk of chunks) {
          lastEmit = Date.now();
          yield chunk;
        }
        if (step.kind === 'stop') break;
      }

      const stopped = stop.stopped();
      if (stopped) {
        await proc.terminate();
        yield* tools.cancelOpen();
        if (stopped.kind === 'cancel') {
          finishSession(capture, retain, cwd);
          pluginLog().info('claude_cli.turn_cancelled', {});
          return;
        }
        throw stopFailure(stopped, CLAUDE_CLI_PROVIDER_ID);
      }

      const exit = await proc.exited;
      const envelope = plan.supervisor ? parseSupervisorEnvelope(proc.stdout()) : undefined;
      const streamText = envelope ? envelope.stdout : proc.stdout();
      // A transcript can be missing or incomplete (a supervisor that passes stdout through, a
      // CLI that wrote none), so the final stream is read too: whole when nothing was seen
      // live, else only for the tool calls no transcript showed. All of them count.
      const replayAll = capture !== undefined && liveEvents === 0;
      for (const line of capture ? streamText.split('\n') : []) {
        for (const event of claudeEvents(line)) {
          if (!replayAll && event.kind !== 'call' && event.kind !== 'tool_result') continue;
          for (const chunk of onEvent(event)) yield chunk;
        }
      }
      // The replay (or the last transcript lines) may have crossed an enforced budget.
      const late = stop.stopped();
      if (late && late.kind !== 'cancel') throw stopFailure(late, CLAUDE_CLI_PROVIDER_ID);
      yield* tools.cancelOpen();
      const summary = summarizeStream(streamText);
      const resultEvent = classifyExit(plan, exit, streamText, proc.stderr(), envelope, summary);
      if (plan.model && summary.model && !ranRequestedModel(plan.model, summary.model)) {
        throw misconfigured(`claude CLI ran ${summary.model}, not the requested ${plan.model}`);
      }
      const reported = summary.sessionId ?? sessionId;
      if (resumeSessionId && reported !== resumeSessionId) {
        throw new TurnFailure(
          'unknown',
          `claude resumed a different session (${sessionPreview(reported ?? '')}) than ` +
            sessionPreview(resumeSessionId)
        );
      }
      if (newSessionId && reported !== newSessionId) {
        // The folder is named after the requested id; a resume of another id would not find it.
        pluginLog().warn('claude_cli.session_id_mismatch', {});
      }
      sessionId = reported;
      if (!announced && sessionId) {
        announced = true;
        yield { type: 'session', sessionId };
      }
      if (capture) retain = true;

      const text = typeof resultEvent.result === 'string' ? resultEvent.result.trim() : '';
      if (textBlocks === 0 && text.length > 0) yield { type: 'agent_message_chunk', text };
      const result: ProviderChunk = { type: 'result', stopReason: 'end_turn' };
      if (sessionId) result.sessionId = sessionId;
      if (resumeSessionId) result.resumed = true;
      if (text) result.text = text;
      const cost = turnCost(resultEvent.total_cost_usd, resumeSessionId !== undefined, costBefore);
      const tokens = tokenUsage(resultEvent, cost);
      if (tokens) result.tokens = tokens;
      else result.tokensUnknown = true;
      if (cost !== undefined) result.cost = cost;
      if (typeof resultEvent.num_turns === 'number') result.numTurns = resultEvent.num_turns;
      if (summary.model) result.resolvedModel = { id: summary.model };
      if (resultEvent.structured_output !== undefined) {
        result.structuredOutput = resultEvent.structured_output;
      }
      finishSession(capture, retain, cwd);
      yield* copyTranscript(capture, sessionId, env);
      if (plan.supervisor) recordSupervisorReport(sessionId, env, proc.stdout());
      pluginLog().info('claude_cli.turn_completed', {
        session: sessionId ? sessionPreview(sessionId) : null,
        tokens: result.tokens ?? null,
      });
      yield result;
      yield { type: 'settled' };
    } catch (error) {
      await proc?.terminate();
      yield* tools.cancelOpen();
      if (stop.stopped()?.kind === 'cancel') {
        finishSession(capture, retain, cwd);
        return;
      }
      const failure = toTurnFailure(error);
      pluginLog().warn('claude_cli.turn_failed', {
        failureClass: failure.failureClass,
        evidence: failure.evidence,
      });
      finishSession(capture, retain, cwd);
      if (retain || !capture)
        yield* copyTranscript(capture, announced ? sessionId : undefined, env);
      if (plan?.supervisor && proc) recordSupervisorReport(sessionId, env, proc.stdout());
      await pluginLog().host('error', { failureClass: failure.failureClass });
      yield failedResult(failure, announced ? sessionId : undefined);
      yield { type: 'settled' };
    } finally {
      disarm();
      options.abortSignal?.removeEventListener('abort', onAbort);
      plan?.fuse?.dispose();
      if (proc) await proc.terminate();
      promptFile?.remove();
      if (capture && !retain) rmSync(capture.directory, { recursive: true, force: true });
    }
  }

  /**
   * Neither CLI offers a model listing Archon could read, so the catalog says so rather than
   * guessing. Protocol 8 made this method required; before it the plugin did not define it.
   */
  async listModels(): Promise<ProviderModelCatalog> {
    return { state: 'unsupported' };
  }

  async checkCredential(request: {
    assistantConfig?: Record<string, unknown>;
    env: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<CredentialStatus> {
    let config: ClaudeCliConfig;
    try {
      config = parseClaudeCliConfig(request.assistantConfig);
      resolveClaudeBinary(config.claudeBinaryPath, request.env);
    } catch (error) {
      return { state: 'check_failed', source: 'native', evidence: toTurnFailure(error).evidence };
    }
    if (config.auth === undefined) {
      return { state: 'check_failed', source: 'native', evidence: AUTH_CHOICE_HINT };
    }
    if (config.auth === 'api-key') {
      const key = locateApiKeyFile(request.env, config.apiKeyPath);
      if (key.kind === 'missing') {
        return key.problem
          ? {
              state: 'unusable',
              source: 'native',
              evidence: `API key file ${key.path} ${key.problem}`,
            }
          : { state: 'not_connected', source: 'native' };
      }
      return { state: 'usable', source: 'native' };
    }
    const source = locateClaudeSetupToken(request.env, config.oauthTokenPath);
    if (source.kind === 'missing') {
      if (source.problem) {
        return {
          state: 'unusable',
          source: 'native',
          evidence: `token file ${source.path} ${source.problem}`,
        };
      }
      return { state: 'not_connected', source: 'native' };
    }
    if (!readClaudeSetupToken(request.env, config.oauthTokenPath)) {
      return { state: 'unusable', source: 'native', evidence: 'the setup token is empty' };
    }
    return { state: 'usable', source: 'native' };
  }

  async diagnose(request: {
    assistantConfig?: Record<string, unknown>;
  }): Promise<ProviderDiagnostics> {
    const env = processEnv();
    const checks: ProviderDiagnostics['checks'] = [];
    let config: ClaudeCliConfig = {};
    try {
      config = parseClaudeCliConfig(request.assistantConfig);
      checks.push({ id: 'config', label: 'assistants.claude-cli', status: 'ok', message: 'valid' });
    } catch (error) {
      checks.push({
        id: 'config',
        label: 'assistants.claude-cli',
        status: 'fail',
        message: toTurnFailure(error).evidence,
      });
    }
    try {
      checks.push({
        id: 'binary',
        label: 'Claude Code CLI',
        status: 'ok',
        message: resolveClaudeBinary(config.claudeBinaryPath, env),
      });
    } catch (error) {
      checks.push({
        id: 'binary',
        label: 'Claude Code CLI',
        status: 'fail',
        message: toTurnFailure(error).evidence,
      });
    }
    const supervisor = config.supervisorBin ? resolveExecutable(config.supervisorBin) : undefined;
    checks.push({
      id: 'supervisor',
      label: 'Default supervisor',
      status: config.supervisorBin ? (supervisor ? 'ok' : 'warn') : 'skip',
      message: config.supervisorBin
        ? (supervisor ?? `${config.supervisorBin} not found`)
        : 'none configured; nodes name sandbox.supervisor_bin',
    });
    checks.push({
      id: 'auth',
      label: 'Credential mode',
      status: config.auth ? 'ok' : 'fail',
      message: config.auth ?? AUTH_CHOICE_HINT,
    });
    if (config.auth === 'api-key') {
      const key = locateApiKeyFile(env, config.apiKeyPath);
      checks.push({
        id: 'api-key',
        label: 'API key (relayed; the jail never holds it)',
        status: key.kind === 'missing' ? 'warn' : 'ok',
        message:
          key.kind === 'file'
            ? key.path
            : `${key.path} ${key.kind === 'missing' ? (key.problem ?? 'not found') : ''}`,
        ...(key.kind === 'missing' ? { remedy: API_KEY_HINT } : {}),
      });
    }
    const token = locateClaudeSetupToken(env, config.oauthTokenPath);
    checks.push({
      id: 'token',
      label: 'Setup token',
      status: token.kind === 'missing' ? 'warn' : 'ok',
      message:
        token.kind === 'env'
          ? `${TOKEN_ENV} is set`
          : token.kind === 'file'
            ? token.path
            : `${token.path} ${token.problem ?? 'not found'}`,
      ...(token.kind === 'missing' ? { remedy: SETUP_HINT } : {}),
    });
    try {
      checks.push({
        id: 'sessions',
        label: 'Sessions root',
        status: 'ok',
        message: providerSessionsRoot(CLAUDE_CLI_PROVIDER_ID),
      });
    } catch (error) {
      checks.push({
        id: 'sessions',
        label: 'Sessions root',
        status: 'fail',
        message: toTurnFailure(error).evidence,
      });
    }
    return { checks };
  }

  private configureLog(assistantConfig: Record<string, unknown> | undefined): ClaudeCliConfig {
    const config = parseClaudeCliConfig(assistantConfig);
    let file: string | undefined;
    try {
      file = config.logFile
        ? expandTilde(config.logFile)
        : join(providerSessionsRoot(CLAUDE_CLI_PROVIDER_ID), 'provider.log');
    } catch {
      file = undefined; // The sessions root problem surfaces as the turn's failure.
    }
    configurePluginLog({
      component: CLAUDE_CLI_PROVIDER_ID,
      ...(file ? { file } : {}),
      ...(this.options.hostLog ? { sink: this.options.hostLog } : {}),
    });
    return config;
  }
}

function planTurn(
  config: ClaudeCliConfig,
  options: SendQueryOptions,
  env: Record<string, string>,
  onBudget: (exceeded: BudgetExceeded) => void
): ClaudeTurnPlan {
  const sandbox = resolveSandbox(options.nodeConfig?.sandbox, env, {
    ...(config.supervisorBin ? { supervisorBin: config.supervisorBin } : {}),
  });
  const budget = resolveBudget(sandbox.budget);
  if (!sandbox.supervisor && !config.allowUnjailed) {
    throw misconfigured(
      'claude-cli refuses to run unconfined: declare sandbox.os=bwrap with policy_path (and ' +
        'supervisor_bin, or assistants.claude-cli.supervisorBin) on the node, or set ' +
        'assistants.claude-cli.allowUnjailed: true.'
    );
  }
  let supervisor: ClaudeTurnPlan['supervisor'];
  if (sandbox.supervisor) {
    // Once a node declares a jail it never runs unconfined, even with fail_closed: false
    // (and never resumes a jailed session outside its HOME).
    const path = trustedSupervisorPath(
      CLAUDE_CLI_PROVIDER_ID,
      sandbox.supervisor.supervisorBin,
      config,
      env.PATH
    );
    supervisor = { spec: sandbox.supervisor, path };
  }
  const binary = resolveClaudeBinary(config.claudeBinaryPath, env);
  const credential = planCredential(config, env, supervisor !== undefined);
  const model = options.model ?? config.model;
  const effort = clampEffort(options.nodeConfig?.effort ?? config.effort, CLAUDE_CLI_EFFORTS);
  // Behind the relay the CLI does not see Anthropic's own address and would do its side work
  // on the turn's main model.
  const helperModel =
    config.helperModel ??
    (credential.relay ? env[HELPER_MODEL_ENV] || DEFAULT_HELPER_MODEL : undefined);
  const schema =
    options.outputFormat?.type === 'json_schema' ? options.outputFormat.schema : undefined;
  return {
    binary,
    ...(supervisor ? { supervisor } : {}),
    ...(budget ? { fuse: new BudgetFuse(budget, onBudget) } : {}),
    ...credential,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(schema ? { schema } : {}),
    ...(helperModel ? { helperModel } : {}),
  };
}

/**
 * This turn's share of the CLI's running total. Unknown (never the total of all turns) when a
 * resumed session does not say what it had cost before.
 */
export function turnCost(
  total: unknown,
  resumed: boolean,
  before: number | undefined
): number | undefined {
  if (typeof total !== 'number') return undefined;
  if (!resumed) return total;
  return before !== undefined && before <= total ? total - before : undefined;
}

/** Where the real credential goes for the configured `auth` mode. */
function planCredential(
  config: ClaudeCliConfig,
  env: Record<string, string>,
  jailed: boolean
): Pick<ClaudeTurnPlan, 'secrets' | 'relay'> {
  const mode = config.auth;
  if (mode === undefined) throw misconfigured(AUTH_CHOICE_HINT);
  if (mode === 'api-key') {
    const source = locateApiKeyFile(env, config.apiKeyPath);
    if (source.kind !== 'file') {
      const problem =
        source.kind === 'missing' && source.problem ? ` (${source.path} ${source.problem})` : '';
      throw new TurnFailure('auth', `claude-cli has no API key file${problem}. ${API_KEY_HINT}`);
    }
    if (jailed) return { secrets: {}, relay: { kind: 'anthropic-api-key', path: source.path } };
    // allowUnjailed: nothing to relay through; the key reaches the CLI directly (unprotected).
    const key = readApiKey(source.path);
    if (!key) throw new TurnFailure('auth', `claude-cli API key file ${source.path} is empty`);
    return { secrets: { [API_KEY_ENV]: key } };
  }
  const token = readClaudeSetupToken(env, config.oauthTokenPath);
  if (!token) {
    const source = locateClaudeSetupToken(env, config.oauthTokenPath);
    const problem =
      source.kind === 'missing' && source.problem ? ` (${source.path} ${source.problem})` : '';
    throw new TurnFailure('auth', `claude-cli has no setup token${problem}. ${SETUP_HINT}`);
  }
  if (mode === 'subscription-relay' && jailed) {
    const source = locateClaudeSetupToken(env, config.oauthTokenPath);
    if (source.kind !== 'file') {
      throw new TurnFailure(
        'auth',
        'auth: subscription-relay needs the setup token in a file (the supervisor reads it); ' +
          `${TOKEN_ENV} in the environment cannot be relayed. ${SETUP_HINT}`
      );
    }
    return { secrets: {}, relay: { kind: 'claude-setup-token', path: source.path } };
  }
  return { secrets: { [TOKEN_ENV]: token } };
}

export function buildClaudeArgs(input: {
  /** Absent when the CLI reads it from stdin. */
  prompt?: string;
  model?: string;
  effort?: string;
  resumeSessionId?: string;
  newSessionId?: string;
  schema?: Record<string, unknown>;
  helperModel?: string;
}): string[] {
  const args = [
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    // The OS jail is the boundary; inside it the CLI must be free to run its tools.
    '--dangerously-skip-permissions',
  ];
  if (input.model) args.push('--model', input.model);
  if (input.effort) args.push('--effort', input.effort);
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  else if (input.newSessionId) args.push('--session-id', input.newSessionId);
  if (input.schema) args.push('--json-schema', JSON.stringify(input.schema));
  // As a setting, not `--pass-env`: supervisors only pass a fixed list of variables.
  if (input.helperModel) {
    args.push('--settings', JSON.stringify({ env: { [HELPER_MODEL_ENV]: input.helperModel } }));
  }
  // A command file starts with `---` frontmatter; after `--` it is the prompt, not an option.
  if (input.prompt !== undefined) args.push('--', input.prompt);
  return args;
}

/**
 * Whether the model that ran is the one asked for. An alias (`sonnet`, `opus`, ...) accepts
 * any model of its family, `opusplan` uses two families, and `default` and `best` name
 * none. A full id must be a prefix of the id that ran. The `[1m]` context suffix is not
 * part of the model's identity.
 */
export function ranRequestedModel(requested: string, ran: string): boolean {
  const bare = (id: string): string => id.toLowerCase().replace(/\[1m\]$/, '');
  const want = bare(requested);
  const got = bare(ran);
  if (want === 'default' || want === 'best') return true;
  const families =
    want === 'opusplan' ? ['opus', 'sonnet'] : MODEL_ALIASES.has(want) ? [want] : undefined;
  if (!families) return got.startsWith(want);
  return families.some(family => new RegExp(`(^|-)${family}(-|$)`).test(got));
}

const MODEL_ALIASES: ReadonlySet<string> = new Set(['sonnet', 'opus', 'haiku', 'fable']);

/** `CLAUDE_BIN_PATH`, then `assistants.claude-cli.claudeBinaryPath`, then PATH. */
export function resolveClaudeBinary(
  configured: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): string {
  for (const [source, candidate] of [
    ['CLAUDE_BIN_PATH', env.CLAUDE_BIN_PATH],
    ['assistants.claude-cli.claudeBinaryPath', configured],
  ] as const) {
    if (!candidate) continue;
    const found = resolveExecutable(expandTilde(candidate), env.PATH);
    if (!found) throw misconfigured(`claude binary from ${source} not found at ${candidate}`);
    return found;
  }
  const found = resolveExecutable('claude', env.PATH);
  if (!found) {
    throw misconfigured(
      'claude binary not found on PATH; install Claude Code or set ' +
        'assistants.claude-cli.claudeBinaryPath.'
    );
  }
  return found;
}

/**
 * Decide what a finished run means. Returns the `result` event, or throws the classified
 * failure: auth, the CLI's reported error, a jail setup failure (misconfigured), the
 * supervisor's budget abort, a supervisor status other than `ok` (unknown, so never
 * retried), a jailed run whose supervisor did not exit zero (see `unreportedFailure` and
 * `failedAfterOk`), or a crash (transient).
 */
function classifyExit(
  plan: ClaudeTurnPlan,
  exit: ProcessExit,
  stdout: string,
  rawStderr: string,
  envelope: SupervisorEnvelope | undefined,
  summary: ReturnType<typeof summarizeStream>
): Record<string, unknown> {
  const stderr = envelope ? `${envelope.stderr}\n${rawStderr}` : rawStderr;
  const result = summary.result;
  if (result?.is_error === true) throw classifyResultError(result);
  const detail = `stderr: ${previewText(stderr) || '(empty)'}; stdout: ${previewText(stdout) || '(empty)'}`;
  if (envelope?.status === 'BUDGET_ABORT') {
    throw new TurnFailure('budget_exceeded', `supervisor reported BUDGET_ABORT. ${detail}`);
  }
  if (envelope && SUPERVISOR_SETUP_FAILURES.has(envelope.status)) {
    throw misconfigured(`supervisor reported ${envelope.status}. ${detail}`);
  }
  const unreported = plan.supervisor && !envelope && (exit.signal !== null || exit.code !== 0);
  if (result && unreported) throw unreportedFailure(exit, true, detail);
  const exitedAfterOk = envelope?.status === 'ok' && (exit.signal !== null || exit.code !== 0);
  if (result && exitedAfterOk) throw failedAfterOk(exit, detail);
  if (result && (!envelope || envelope.status === 'ok')) return result;
  if (isAuthFailure(`${stdout}\n${stderr}`)) {
    throw new TurnFailure('auth', `claude CLI is not authenticated. ${detail}. ${SETUP_HINT}`);
  }
  if (unreported) throw unreportedFailure(exit, false, detail);
  if (exit.signal) {
    throw new TurnFailure(
      'transient',
      `claude CLI was terminated by signal ${exit.signal}. ${detail}`
    );
  }
  if (envelope && envelope.status !== 'ok') {
    // A crash, a stall or a non-zero exit inside the jail: another attempt would pay for
    // the same turn again.
    throw new TurnFailure(
      'unknown',
      `supervisor reported ${envelope.status} (claude exit ${String(envelope.returncode)}). ${detail}`
    );
  }
  if (exitedAfterOk) throw failedAfterOk(exit, detail);
  if (envelope) {
    throw new TurnFailure(
      'transient',
      `claude CLI ended without a result (exit ${String(envelope.returncode)}). ${detail}`
    );
  }
  throw new TurnFailure(
    'transient',
    `claude CLI ended without a result (exit ${String(exit.code)}). ${detail}`
  );
}

/** Mark a kept jailed HOME with its working directory, so a later turn can resume it. */
function finishSession(capture: Capture | undefined, retain: boolean, cwd: string): void {
  if (!capture || !retain) return;
  try {
    writeSessionMarker(capture.directory, cwd);
  } catch (error) {
    pluginLog().warn('claude_cli.session_marker_failed', { err: error });
  }
}

/**
 * Copy the session's transcript (never the token or the rest of the HOME) where the run
 * keeps them. Best effort: a failed copy is a warning, not a failed turn.
 */
function* copyTranscript(
  capture: Capture | undefined,
  sessionId: string | undefined,
  env: Record<string, string>
): Generator<ProviderChunk> {
  if (!sessionId) return;
  const target = transcriptCopyTarget(sessionId, env);
  if (!target) return;
  const home = capture ? join(capture.directory, 'author-home') : env.HOME || userHome();
  try {
    const files = transcriptFiles(join(home, '.claude', 'projects'))
      .filter(file => basename(file) === `${sessionId}.jsonl`)
      .map(source => ({ source }));
    const written = copyTranscripts(target, files, capture?.directory);
    pluginLog().info('claude_cli.transcript_copied', { target, files: written.length });
  } catch (error) {
    pluginLog().warn('claude_cli.transcript_copy_failed', { err: error, target });
    yield {
      type: 'warning',
      code: 'claude-cli.transcript_copy_failed',
      message: `Could not copy the Claude transcript to ${target}: ${(error as Error).message}`,
    };
  }
}

function processEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}

/** The turn's env: the host env plus Archon's request bag (as `serveProvider` passes it). */
function turnEnv(options: SendQueryOptions): Record<string, string> {
  return { ...processEnv(), ...(options.env ?? {}) };
}
