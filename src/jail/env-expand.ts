import { misconfigured } from './failure';

const REFERENCE = /\$\{([^}]*)\}/g;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Expand `${VAR}` references from the turn's env. Upstream passes `sandbox:` strings
 * through unsubstituted, so a node writes
 * `policy_path: ${XDG_RUNTIME_DIR}/archon-jail/${WORKFLOW_ID}/curate/policy.json`
 * and the plugin resolves it here.
 *
 * Only the braced form is expanded; a bare `$VAR` stays literal. A reference to a variable
 * that is unset or empty, or a malformed reference, is `misconfigured`: a silently empty
 * segment would point the jail at the wrong policy.
 */
export function expandEnvReferences(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  field: string
): string {
  return value.replace(REFERENCE, (_match, name: string) => {
    if (!NAME.test(name)) {
      throw misconfigured(`sandbox.${field}: malformed reference \${${name}} in ${value}`);
    }
    const resolved = env[name];
    if (resolved === undefined || resolved === '') {
      throw misconfigured(
        `sandbox.${field}: \${${name}} is not set in the turn environment (value: ${value})`
      );
    }
    return resolved;
  });
}
