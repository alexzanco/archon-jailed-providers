import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CredentialStatus,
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
import { capturedSize } from '../jail/follow';
import { misconfigured, previewText, TurnFailure } from '../jail/failure';
import { configurePluginLog, pluginLog } from '../jail/log';
import { MAX_ARGUMENT_BYTES } from '../jail/long-prompt';
import {
  buildSupervisedCommand,
  claimSessionFolder,
  createSessionFolder,
  expandTilde,
  isSessionId,
  openSessionFolder,
  providerSessionsRoot,
  resolveExecutable,
  resolveSupervisorPath,
  type SupervisorSpec,
  writeSessionMarker,
} from '../jail/os-jail';
import { resolveSandbox } from '../jail/sandbox';
import { parseSupervisorEnvelope, SUPERVISOR_SETUP_FAILURES } from '../jail/supervisor-output';
import {
  copyTranscripts,
  recordSupervisorReport,
  type TranscriptFile,
  transcriptCopyTarget,
} from '../jail/transcript-copy';
import {
  DEFAULT_HEARTBEAT_MS,
  failedResult,
  type RunningProcess,
  startProcess,
  startTurnLimit,
  stopFailure,
  ToolCallTracker,
  TurnStop,
  toTurnFailure,
  withTicks,
} from '../jail/turn';
import { resolveAgyBinaryPath } from './binary-resolver';
import { AGY_CAPABILITIES } from './capabilities';
import {
  AGY_AUTH_HINT,
  agyAuthFailureLine,
  assertModelPinHonoured,
  classifyAgyError,
  isAgyRefusal,
} from './classify';
import { type AgyConfig, parseAgyConfig } from './config';
import { AGY_PROVIDER_ID } from './descriptor';
import { augmentPromptForJsonSchema, tryParseStructuredOutput } from './structured-output';
import {
  agyConversationDatabasePath,
  agyTurnTokenUsage,
  jailedAppDataDir,
  readAgyTokenTotals,
  type AgyTokenTotals,
} from './token-usage';
import {
  agyAppDataDirFromLog,
  agyConversationIdFromLog,
  agyTranscriptPath,
  readAgyLog,
  tailAgyTranscript,
} from './transcript';

/** Where AGY looks for its token, relative to HOME (inside and outside the jail). */
export const AGY_TOKEN_FILE = '.gemini/antigravity-cli/antigravity-oauth-token';
/**
 * Where AGY 1.6 keeps the login after it migrates the legacy file: it reads
 * `AGY_TOKEN_FILE` when present and rewrites it as this file (with an empty `-session`
 * companion). A fresh HOME seeded under the legacy name signs in, so the seed keeps that
 * destination whichever host file it comes from.
 */
export const AGY_UNIFIED_TOKEN_FILE = '.gemini/antigravity-cli/antigravity-oauth-token-unified';

export interface AgyProviderOptions {
  /** The `_archon/log` sink from `serveProvider`. */
  hostLog?: ProviderLogSink;
  /** Silence before a heartbeat (default 45 s). Tests shorten it. */
  heartbeatMs?: number;
}

/** Everything a turn decided before starting the CLI. */
interface AgyTurnPlan {
  config: AgyConfig;
  binary: string;
  supervisor?: { spec: SupervisorSpec; path: string };
  cliSandbox: boolean;
  fuse?: BudgetFuse;
  model?: string;
  prompt: string;
}

/** The capture folder of a turn, and what the turn knows about it. */
interface Capture {
  directory: string;
  logFilePath: string;
  /**
   * The folder is a conversation's own (reopened, or claimed once AGY named it): a jailed
   * conversation's HOME, kept after the turn. Every other folder is removed.
   */
  resumed: boolean;
}

/**
 * Drives the unmodified `agy --print` inside the consumer's bwrap supervisor, one process
 * per turn. Port of the fork's in-process AgyProvider onto the plugin contract.
 */
export class AgyProvider implements IAgentProvider {
  constructor(private readonly options: AgyProviderOptions = {}) {}

  getType(): string {
    return AGY_PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return AGY_CAPABILITIES;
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
    let tools = new ToolCallTracker(AGY_PROVIDER_ID, undefined);
    let plan: AgyTurnPlan | undefined;
    let capture: Capture | undefined;
    let proc: RunningProcess | undefined;
    let conversationId: string | undefined;
    let announced = false;
    let deniedWrite: string | undefined;
    let disarm = (): void => undefined;

    try {
      const config = this.configureLog(options.assistantConfig);
      disarm = startTurnLimit(stop, config.maxTurnSeconds);
      plan = planTurn(prompt, config, options, env, resumeSessionId !== undefined, exceeded => {
        tools.onBudgetExceeded(exceeded);
        if (exceeded.enforcement === 'enforce') stop.trigger({ kind: 'budget', exceeded });
      });
      tools = new ToolCallTracker(AGY_PROVIDER_ID, plan.fuse);
      if (resumeSessionId && !isSessionId(resumeSessionId)) {
        throw misconfigured(`Invalid AGY conversation ID: ${resumeSessionId}`);
      }
      if (stop.stopped()) return;

      capture = openCapture(plan, cwd, resumeSessionId);
      const resumedTranscript =
        capture.resumed && resumeSessionId
          ? agyTranscriptPath(jailedAppDataDir(capture.directory), resumeSessionId)
          : undefined;
      const initialOffset = resumedTranscript
        ? (capturedSize(resumedTranscript, capture.directory) ?? 0)
        : 0;
      const tokensBefore =
        capture.resumed && resumeSessionId
          ? await readTokenTotals(capture.directory, resumeSessionId)
          : undefined;

      const command = buildCommand(plan, capture, env, resumeSessionId);
      pluginLog().info('agy.turn_started', {
        model: plan.model ?? null,
        jailed: plan.supervisor !== undefined,
        resumed: resumeSessionId !== undefined,
        budget: plan.fuse !== undefined,
      });
      proc = startProcess({ ...command, cwd, env: { ...env } });

      const heartbeatMs = this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
      let lastEmit = Date.now();
      const tail = tailAgyTranscript({
        logFilePath: capture.logFilePath,
        done: proc.exited,
        ...(plan.supervisor ? { captureRoot: capture.directory } : {}),
        initialOffset,
        toolEvents: plan.config.transcriptToolEvents !== false,
      });
      for await (const step of withTicks(tail, Math.min(heartbeatMs, 5000), stop.promise)) {
        const chunks: ProviderChunk[] = [];
        if (step.kind === 'item') {
          const event = step.item;
          if (event.kind === 'session') {
            conversationId = event.conversationId;
            // Announce only the conversation AGY confirmed, never a different one on resume.
            if (!announced && (!resumeSessionId || conversationId === resumeSessionId)) {
              announced = true;
              chunks.push({ type: 'session', sessionId: conversationId });
            }
          } else if (event.kind === 'write') {
            deniedWrite = event.denied;
          } else if (event.kind === 'call') {
            chunks.push(...tools.start(event.id, event.name, event.input).chunks);
          } else if (event.id !== undefined) {
            chunks.push(...tools.finish(event.id, event.output));
          } else {
            pluginLog().debug('agy.unmatched_tool_result', { name: event.name });
          }
        } else if (step.kind === 'tick') {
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
          conversationId =
            agyConversationIdFromLog(readAgyLog(capture.logFilePath, capture.directory) ?? '') ??
            conversationId;
          retainSession(capture, plan, cwd, conversationId ?? resumeSessionId);
          pluginLog().info('agy.turn_cancelled', {});
          return;
        }
        throw stopFailure(stopped, AGY_PROVIDER_ID);
      }

      const exit = await proc.exited;
      const logText = readAgyLog(capture.logFilePath, capture.directory) ?? '';
      conversationId = agyConversationIdFromLog(logText) ?? conversationId;
      yield* tools.cancelOpen();
      const text = classifyExit(plan, exit, proc.stdout(), proc.stderr(), logText, deniedWrite);
      if (resumeSessionId && conversationId && conversationId !== resumeSessionId) {
        throw new TurnFailure(
          'unknown',
          `AGY resumed a different conversation (${sessionPreview(conversationId)}) than ` +
            `${sessionPreview(resumeSessionId)}`
        );
      }
      const sessionId = conversationId ?? resumeSessionId;

      if (text.length > 0) yield { type: 'agent_message_chunk', text };
      const result: ProviderChunk = { type: 'result', stopReason: 'end_turn' };
      if (sessionId) result.sessionId = sessionId;
      if (resumeSessionId) result.resumed = true;
      const tokensAfter =
        plan.supervisor && sessionId
          ? await readTokenTotals(capture.directory, sessionId)
          : undefined;
      if (tokensAfter) result.tokens = agyTurnTokenUsage(tokensAfter, tokensBefore);
      else result.tokensUnknown = true;
      if (options.outputFormat?.type === 'json_schema') {
        const structured = tryParseStructuredOutput(text);
        if (structured !== undefined) result.structuredOutput = structured;
        else pluginLog().warn('agy.structured_output_parse_failed', {});
      }
      yield* finishCapture(capture, plan, cwd, sessionId, env, logText);
      if (plan.supervisor) recordSupervisorReport(sessionId, env, proc.stdout());
      pluginLog().info('agy.turn_completed', {
        session: sessionId ? sessionPreview(sessionId) : null,
        tokens: result.tokens ?? null,
      });
      yield result;
      yield { type: 'settled' };
    } catch (error) {
      if (stop.stopped()?.kind === 'cancel') {
        await proc?.terminate();
        yield* tools.cancelOpen();
        if (capture && plan) retainSession(capture, plan, cwd, conversationId ?? resumeSessionId);
        return;
      }
      await proc?.terminate();
      const failure = toTurnFailure(error);
      pluginLog().warn('agy.turn_failed', {
        failureClass: failure.failureClass,
        evidence: failure.evidence,
      });
      yield* tools.cancelOpen();
      const sessionId = conversationId ?? resumeSessionId;
      if (capture && plan) {
        yield* finishCapture(
          capture,
          plan,
          cwd,
          sessionId,
          env,
          readAgyLog(capture.logFilePath, capture.directory) ?? ''
        );
        if (plan.supervisor && proc) recordSupervisorReport(sessionId, env, proc.stdout());
      }
      await pluginLog().host('error', { failureClass: failure.failureClass });
      yield failedResult(failure, capture?.resumed ? sessionId : undefined);
      yield { type: 'settled' };
    } finally {
      disarm();
      options.abortSignal?.removeEventListener('abort', onAbort);
      plan?.fuse?.dispose();
      if (proc) await proc.terminate();
      // A folder no conversation claimed cannot be resumed, and holds the seeded login.
      if (capture && !capture.resumed) rmSync(capture.directory, { recursive: true, force: true });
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
    let config: AgyConfig;
    try {
      config = parseAgyConfig(request.assistantConfig);
      resolveAgyBinaryPath(config.agyBinaryPath, request.env);
    } catch (error) {
      return { state: 'check_failed', source: 'native', evidence: toTurnFailure(error).evidence };
    }
    const token = tokenFilePath(config, request.env);
    if (!token || !existsSync(token)) return { state: 'not_connected', source: 'native' };
    try {
      if (readFileSync(token, 'utf8').trim() === '') {
        return {
          state: 'unusable',
          source: 'native',
          evidence: `AGY token file ${token} is empty`,
        };
      }
    } catch (error) {
      return {
        state: 'unusable',
        source: 'native',
        evidence: `AGY token file ${token} is unreadable: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      };
    }
    return { state: 'usable', source: 'native' };
  }

  async diagnose(request: {
    assistantConfig?: Record<string, unknown>;
  }): Promise<ProviderDiagnostics> {
    const env = processEnv();
    const checks: ProviderDiagnostics['checks'] = [];
    let config: AgyConfig = {};
    try {
      config = parseAgyConfig(request.assistantConfig);
      checks.push({ id: 'config', label: 'assistants.agy', status: 'ok', message: 'valid' });
    } catch (error) {
      checks.push({
        id: 'config',
        label: 'assistants.agy',
        status: 'fail',
        message: toTurnFailure(error).evidence,
      });
    }
    try {
      const binary = resolveAgyBinaryPath(config.agyBinaryPath, env);
      checks.push({
        id: 'binary',
        label: 'AGY CLI',
        status: 'ok',
        message: `${binary.path} (${binary.source})`,
      });
    } catch (error) {
      checks.push({
        id: 'binary',
        label: 'AGY CLI',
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
    const token = tokenFilePath(config, env);
    checks.push({
      id: 'token',
      label: 'AGY token file',
      status: token && existsSync(token) ? 'ok' : 'warn',
      message: token && existsSync(token) ? token : `${token ?? AGY_TOKEN_FILE} not found`,
      ...(token && existsSync(token) ? {} : { remedy: AGY_AUTH_HINT }),
    });
    try {
      checks.push({
        id: 'sessions',
        label: 'Sessions root',
        status: 'ok',
        message: providerSessionsRoot(AGY_PROVIDER_ID),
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

  private configureLog(assistantConfig: Record<string, unknown> | undefined): AgyConfig {
    const config = parseAgyConfig(assistantConfig);
    let file: string | undefined;
    try {
      file = config.logFile
        ? expandTilde(config.logFile)
        : join(providerSessionsRoot(AGY_PROVIDER_ID), 'provider.log');
    } catch {
      file = undefined; // The sessions root problem surfaces as the turn's failure.
    }
    configurePluginLog({
      component: AGY_PROVIDER_ID,
      ...(file ? { file } : {}),
      ...(this.options.hostLog ? { sink: this.options.hostLog } : {}),
    });
    return config;
  }
}

function planTurn(
  prompt: string,
  config: AgyConfig,
  options: SendQueryOptions,
  env: Record<string, string>,
  resuming: boolean,
  onBudget: (exceeded: BudgetExceeded) => void
): AgyTurnPlan {
  const sandbox = resolveSandbox(options.nodeConfig?.sandbox, env, {
    ...(config.supervisorBin ? { supervisorBin: config.supervisorBin } : {}),
  });
  // A jailed conversation lives in its jailed HOME: never resume it unconfined.
  if (sandbox.supervisor && resuming) sandbox.supervisor.failClosed = true;
  const budget = resolveBudget(sandbox.budget);
  // Tool limits count the transcript's tool events: without them they would never trip.
  if (budget?.enforcement === 'enforce' && config.transcriptToolEvents === false) {
    const limit = (
      [
        'max_tool_calls',
        'max_tool_result_bytes',
        'max_single_tool_result_bytes',
        'forbidden_path_globs',
      ] as const
    ).find(name => budget[name] !== undefined);
    if (limit) {
      throw misconfigured(
        `sandbox.budget.${limit} cannot be enforced with assistants.agy.transcriptToolEvents: ` +
          'false; turn tool events on, or set enforcement: report.'
      );
    }
  }
  if (!sandbox.supervisor && !config.allowUnjailed) {
    throw misconfigured(
      'agy refuses to run unconfined: declare sandbox.os=bwrap with policy_path (and ' +
        'supervisor_bin, or assistants.agy.supervisorBin) on the node, or set ' +
        'assistants.agy.allowUnjailed: true.'
    );
  }
  let supervisor: AgyTurnPlan['supervisor'];
  if (sandbox.supervisor) {
    const path = resolveSupervisorPath(sandbox.supervisor, env.PATH);
    if (path) supervisor = { spec: sandbox.supervisor, path };
    else if (!config.allowUnjailed) {
      throw misconfigured(
        `supervisor binary ${sandbox.supervisor.supervisorBin} is unavailable and ` +
          'assistants.agy.allowUnjailed is not set; refusing to run unconfined'
      );
    }
  }
  const binary = resolveAgyBinaryPath(config.agyBinaryPath, env).path;
  const model = options.model ?? config.model;
  const finalPrompt =
    options.outputFormat?.type === 'json_schema'
      ? augmentPromptForJsonSchema(prompt, options.outputFormat.schema)
      : prompt;
  // AGY takes the prompt as an argument only: its stdin input needs `--output-format
  // stream-json`, a different output from the one read here.
  const promptBytes = Buffer.byteLength(finalPrompt, 'utf8');
  if (promptBytes > MAX_ARGUMENT_BYTES) {
    throw misconfigured(
      `the prompt is ${promptBytes} bytes; agy takes it as one argument, which Linux limits ` +
        `to ${MAX_ARGUMENT_BYTES} bytes. Pass large inputs as files the step reads.`
    );
  }
  // Inside the OS jail AGY's own sandbox stays off unless the node asks for it explicitly.
  const cliSandbox = supervisor
    ? sandbox.cliSandbox === true
    : (sandbox.cliSandbox ?? config.sandbox ?? false);
  return {
    config,
    binary,
    ...(supervisor ? { supervisor } : {}),
    cliSandbox,
    ...(budget ? { fuse: new BudgetFuse(budget, onBudget) } : {}),
    ...(model ? { model } : {}),
    prompt: finalPrompt,
  };
}

/**
 * A jailed resume reopens its conversation's folder (its isolated HOME holds the session);
 * a missing one is `misconfigured`, never a silent cold start. A fresh turn does not know
 * its conversation id yet and starts in a pending folder, renamed once AGY names it.
 */
function openCapture(plan: AgyTurnPlan, cwd: string, resumeSessionId?: string): Capture {
  if (resumeSessionId && plan.supervisor) {
    const directory = openSessionFolder(AGY_PROVIDER_ID, resumeSessionId, cwd, 'AGY conversation');
    return {
      directory,
      logFilePath: join(directory, `agy-${randomUUID()}.log`),
      resumed: true,
    };
  }
  const directory = createSessionFolder(AGY_PROVIDER_ID);
  return {
    directory,
    logFilePath: join(directory, 'agy.log'),
    resumed: false,
  };
}

export function buildAgyArgs(
  plan: Pick<AgyTurnPlan, 'prompt' | 'model' | 'cliSandbox' | 'config'>,
  logFilePath: string,
  resumeSessionId?: string
): string[] {
  const args = ['--print', plan.prompt];
  if (resumeSessionId) args.push('--conversation', resumeSessionId);
  if (plan.model) args.push('--model', plan.model);
  if (plan.config.printTimeout) args.push('--print-timeout', plan.config.printTimeout);
  if (plan.cliSandbox) args.push('--sandbox');
  if (plan.config.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
  args.push('--log-file', logFilePath);
  for (const directory of plan.config.additionalDirectories ?? [])
    args.push('--add-dir', directory);
  return args;
}

function buildCommand(
  plan: AgyTurnPlan,
  capture: Capture,
  env: Readonly<Record<string, string | undefined>>,
  resumeSessionId?: string
): { command: string; args: string[] } {
  const args = buildAgyArgs(plan, capture.logFilePath, resumeSessionId);
  if (!plan.supervisor) return { command: plan.binary, args };
  // A fresh isolated HOME has no AGY login; seed the host's token file into it. A reused
  // HOME already holds it. Since the jail has no D-Bus, the token file is AGY's only login.
  const seedArgs = capture.resumed ? [] : tokenSeedArgs(plan.config, env);
  return buildSupervisedCommand({
    supervisorPath: plan.supervisor.path,
    policyPath: plan.supervisor.spec.policyPath,
    captureRoot: capture.directory,
    reuseCaptureRoot: capture.resumed,
    extraArgs: seedArgs,
    binary: plan.binary,
    args,
  });
}

function tokenFilePath(
  config: AgyConfig,
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  if (config.oauthTokenPath) return expandTilde(config.oauthTokenPath);
  if (!env.HOME) return undefined;
  const legacy = join(env.HOME, AGY_TOKEN_FILE);
  if (existsSync(legacy)) return legacy;
  const unified = join(env.HOME, AGY_UNIFIED_TOKEN_FILE);
  // Name the legacy file when neither exists, so "not found" messages point at the default.
  return existsSync(unified) ? unified : legacy;
}

function tokenSeedArgs(
  config: AgyConfig,
  env: Readonly<Record<string, string | undefined>>
): string[] {
  const tokenPath = tokenFilePath(config, env);
  if (config.oauthTokenPath) {
    if (!tokenPath || !existsSync(tokenPath)) {
      throw misconfigured(`assistants.agy.oauthTokenPath ${tokenPath} does not exist`);
    }
    return ['--seed-file', `${tokenPath}:${AGY_TOKEN_FILE}`];
  }
  // The default is optional: without it the run fails `auth` with AGY's own words.
  return tokenPath && existsSync(tokenPath)
    ? ['--seed-file', `${tokenPath}:${AGY_TOKEN_FILE}`]
    : [];
}

/**
 * Decide what a finished run means. Returns the reply text, or throws the classified
 * failure: auth, AGY's structured backend error, the content filter's refusal, a denied
 * file write (misconfigured), a jail setup failure (misconfigured), a supervisor status
 * other than `ok` (unknown, so never retried), a crash (transient), or a model the run did
 * not honour (misconfigured).
 *
 * The reply of a successful run is never searched for failure phrases: a reply that only
 * explains "quota exceeded" is a good reply. stderr is always searched (AGY has reported a
 * missing login with exit 0), and so is stdout when the run failed or replied nothing.
 */
function classifyExit(
  plan: AgyTurnPlan,
  exit: { code: number | null; signal: NodeJS.Signals | null },
  rawStdout: string,
  rawStderr: string,
  logText: string,
  deniedWrite: string | undefined
): string {
  const envelope = plan.supervisor ? parseSupervisorEnvelope(rawStdout) : undefined;
  const stdout = envelope ? envelope.stdout : rawStdout;
  const stderr = envelope ? `${envelope.stderr}\n${rawStderr}` : rawStderr;
  const failed = exit.signal !== null || exit.code !== 0 || (envelope && envelope.status !== 'ok');
  const combined = failed || stdout.trim() === '' ? `${stdout}\n${stderr}` : stderr;
  const authLine = agyAuthFailureLine(combined);
  if (authLine) throw new TurnFailure('auth', `${authLine.trim()}. ${AGY_AUTH_HINT}`);
  const backend = classifyAgyError(combined);
  if (backend) throw backend;
  // The content filter refuses the same content again, so it is not retried.
  if (isAgyRefusal(stdout)) throw new TurnFailure('unknown', `AGY refusal: ${stdout.trim()}`);
  if (
    deniedWrite !== undefined &&
    !plan.config.dangerouslySkipPermissions &&
    !exit.signal &&
    envelope?.status !== 'BUDGET_ABORT' &&
    !(envelope && SUPERVISOR_SETUP_FAILURES.has(envelope.status))
  ) {
    throw misconfigured(
      `AGY was not allowed to write a file (${previewText(deniedWrite, 300)}). Print mode ` +
        'cannot ask for permission: set assistants.agy.dangerouslySkipPermissions: true for ' +
        'a jailed node that writes files.'
    );
  }
  if (failed) {
    const detail = `stderr: ${previewText(stderr) || '(empty)'}; stdout: ${previewText(stdout) || '(empty)'}`;
    if (exit.signal)
      throw new TurnFailure(
        'transient',
        `AGY run was terminated by signal ${exit.signal}. ${detail}`
      );
    if (envelope) {
      if (SUPERVISOR_SETUP_FAILURES.has(envelope.status)) {
        throw misconfigured(`supervisor reported ${envelope.status}. ${detail}`);
      }
      if (envelope.status === 'BUDGET_ABORT') {
        throw new TurnFailure('budget_exceeded', `supervisor reported BUDGET_ABORT. ${detail}`);
      }
      // A crash, a stall or a non-zero exit inside the jail: another attempt would pay for
      // the same turn again.
      throw new TurnFailure(
        'unknown',
        `supervisor reported ${envelope.status} (AGY exit ${String(envelope.returncode)}). ${detail}`
      );
    }
    if (plan.supervisor) {
      // zai-core-sandbox reports every run it started; failing without a report means the jail
      // itself could not start (bad policy, broker, arguments).
      throw misconfigured(`supervisor exited ${String(exit.code)} without a report. ${detail}`);
    }
    throw new TurnFailure(
      'transient',
      `AGY CLI failed with exit code ${String(exit.code)}. ${detail}`
    );
  }
  if (plan.model) assertModelPinHonoured(plan.model, logText);
  return stdout.trim();
}

/**
 * After the run: mark and claim the jailed session folder so a later turn can resume it, and
 * copy the transcript and conversation database (never the token) where the run keeps them.
 * Best effort: a failed copy is a warning, not a failed turn.
 */
function* finishCapture(
  capture: Capture,
  plan: AgyTurnPlan,
  cwd: string,
  sessionId: string | undefined,
  env: Record<string, string>,
  logText: string
): Generator<ProviderChunk> {
  retainSession(capture, plan, cwd, sessionId);
  if (!sessionId) return;
  const target = transcriptCopyTarget(sessionId, env);
  if (!target) return;
  const appDataDir = plan.supervisor
    ? jailedAppDataDir(capture.directory)
    : agyAppDataDirFromLog(logText);
  const files: TranscriptFile[] = [
    { source: agyTranscriptPath(appDataDir, sessionId), name: 'transcript_full.jsonl' },
    { source: agyConversationDatabasePath(appDataDir, sessionId), name: `${sessionId}.db` },
  ];
  try {
    const written = copyTranscripts(target, files, plan.supervisor ? capture.directory : undefined);
    pluginLog().info('agy.transcript_copied', { target, files: written.length });
  } catch (error) {
    pluginLog().warn('agy.transcript_copy_failed', { err: error, target });
    yield {
      type: 'warning',
      code: 'agy.transcript_copy_failed',
      message: `Could not copy the AGY transcript to ${target}: ${(error as Error).message}`,
    };
  }
}

/** Mark and claim a jailed session folder, so a later turn can resume the conversation. */
function retainSession(
  capture: Capture,
  plan: AgyTurnPlan,
  cwd: string,
  sessionId: string | undefined
): void {
  if (!plan.supervisor || !sessionId || !isSessionId(sessionId)) return;
  try {
    if (!capture.resumed) {
      // On failure the folder stays pending and unmarked: the turn stands, but a later
      // resume of this conversation fails misconfigured with a clear message.
      const claimed = claimSessionFolder(AGY_PROVIDER_ID, capture.directory, sessionId);
      if (!claimed) return;
      capture.directory = claimed;
      capture.resumed = true;
    }
    writeSessionMarker(capture.directory, cwd);
  } catch (error) {
    pluginLog().warn('agy.session_marker_failed', { err: error });
  }
}

/** Best effort: token accounting must not fail a turn that already succeeded. */
async function readTokenTotals(
  captureRoot: string,
  conversationId: string
): Promise<AgyTokenTotals | undefined> {
  try {
    return await readAgyTokenTotals(
      agyConversationDatabasePath(jailedAppDataDir(captureRoot), conversationId),
      captureRoot
    );
  } catch (error) {
    pluginLog().warn('agy.token_usage_read_failed', { err: error });
    return undefined;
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
