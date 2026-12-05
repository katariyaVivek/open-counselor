/**
 * Strips likely secrets from text before it is stored or sent to a counselor.
 * Patterns are deliberately broad: a false positive costs a few characters of
 * context; a false negative leaks a credential into a permanent record.
 */
const PATTERNS: Array<[string, RegExp]> = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["openai-key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g],
  ["github-pat", /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["bearer", /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi],
  // key = value / key: value where the key name says "secret".
  [
    "assigned-secret",
    /\b((?:api[_-]?key|secret|token|password|passwd|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)([^\s"'`,;]{8,})/gi,
  ],
];

export interface RedactionResult {
  text: string;
  /** Names of the patterns that matched, one entry per match. */
  findings: string[];
}

export function redact(input: string): RedactionResult {
  const findings: string[] = [];
  let text = input;
  for (const [name, re] of PATTERNS) {
    text = text.replace(re, (...args: unknown[]) => {
      findings.push(name);
      const groups = args.slice(1, -2) as Array<string | undefined>;
      // Keep a captured prefix (e.g. "Bearer ", "api_key=") so the text still reads naturally.
      const prefix = name === "bearer" || name === "assigned-secret" ? (groups[0] ?? "") : "";
      return `${prefix}[REDACTED:${name}]`;
    });
  }
  return { text, findings };
}
