import { homedir } from 'node:os';

/**
 * The user's home: `HOME`, else the account's. Bun's `homedir()` keeps the value it saw at
 * start, so a later change of `HOME` (the test preload's) would be ignored.
 */
export function userHome(): string {
  return process.env.HOME || homedir();
}
