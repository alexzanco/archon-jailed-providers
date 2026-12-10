import { serveProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';
import { ClaudeCliProvider } from './provider';

/**
 * `archon-provider-claude-cli`: serves the claude-cli provider over stdin/stdout. Stdout
 * carries only protocol traffic; diagnostics go to the plugin's own log file.
 */
if (import.meta.main) {
  const exitUnhandled = (): void => {
    process.stderr.write('claude-cli.unhandled_process_error\n');
    process.exit(1);
  };
  process.on('unhandledRejection', exitUnhandled);
  process.on('uncaughtException', exitUnhandled);
  await serveProvider({ descriptor, create: log => new ClaudeCliProvider({ hostLog: log }) });
  process.exit(0);
}
