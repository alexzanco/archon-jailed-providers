import { misconfigured } from '../jail/failure';
import { formatIssues } from '../jail/sandbox';
import { type Budget, budgetSchema } from './budget-fuse';

/** Parse a node's `sandbox.budget`. An invalid budget is `misconfigured`, never ignored. */
export function resolveBudget(raw: unknown): Budget | undefined {
  if (raw === undefined) return undefined;
  const parsed = budgetSchema.safeParse(raw);
  if (!parsed.success) throw misconfigured(`sandbox.budget: ${formatIssues(parsed.error)}`);
  return parsed.data;
}
