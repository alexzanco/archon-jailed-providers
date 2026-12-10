import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProviderFailureClass, ProviderLifecycleEvent } from '@archon/provider-contract';
import type { ProviderLogSink } from '@archon/provider-contract/plugin';

/**
 * The plugin's own log. Upstream withholds plugin stderr and the text of `_archon/log`
 * records (only a few enum bindings reach the host log), so operators read this file.
 *
 * Rules for every caller:
 *  - log metadata only: never credentials, token values, prompts or model output;
 *  - name a session by `sessionPreview(id)`, never the full id.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface PluginLog {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /**
   * Tell the host something through `_archon/log`. Only enum bindings survive there, so
   * this sends nothing but the enum value: the details go to the log file.
   */
  host(
    level: LogLevel,
    binding: { failureClass: ProviderFailureClass } | { lifecycle: ProviderLifecycleEvent }
  ): Promise<void>;
}

/** Rotate the log file once it grows past this size (one previous file is kept). */
const MAX_LOG_BYTES = 10 * 1024 * 1024;

let current: PluginLog = createPluginLog({});

/** The active plugin log; a no-op until `configurePluginLog` runs (unit tests never do). */
export function pluginLog(): PluginLog {
  return current;
}

export function configurePluginLog(options: {
  file?: string;
  sink?: ProviderLogSink;
  component?: string;
}): PluginLog {
  current = createPluginLog(options);
  return current;
}

export function createPluginLog(options: {
  file?: string;
  sink?: ProviderLogSink;
  component?: string;
}): PluginLog {
  const write = (level: LogLevel, event: string, fields: LogFields = {}): void => {
    if (!options.file) return;
    const record = {
      time: new Date().toISOString(),
      level,
      ...(options.component ? { component: options.component } : {}),
      event,
      ...serializeFields(fields),
    };
    try {
      mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
      rotateIfLarge(options.file);
      appendFileSync(options.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // Logging must never fail a turn.
    }
  };
  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
    host: async (level, binding) => {
      if (!options.sink) return;
      try {
        await options.sink({ level, msg: 'provider.event', bindings: { ...binding } });
      } catch {
        // A closed connection has nobody to tell.
      }
    },
  };
}

function rotateIfLarge(file: string): void {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // Missing file: nothing to rotate.
  }
}

function serializeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] =
      value instanceof Error ? { name: value.name, message: value.message } : (value ?? null);
  }
  return out;
}
