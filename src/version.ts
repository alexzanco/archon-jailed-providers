/**
 * The plugins' release version, reported in both descriptors. A constant, so the descriptor
 * is deterministic: the host compares it with the install receipt on every spawn. Bump it
 * together with `package.json` when tagging a release.
 */
export const PLUGIN_VERSION = '1.0.0-rc.1';
