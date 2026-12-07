/**
 * Strips likely secrets from text before it is stored or sent to a counselor.
 * Patterns are deliberately broad: a false positive costs a few characters of
 * context; a false negative leaks a credential into a permanent record.
 */
/** A field whose name says it holds a secret. */
export const SECRET_NAME = "(?:\\b|_)(?:api[_-]?key|secret(?:[_-]?access[_-]?key)?|token|password|passwd|access[_-]?key|client[_-]?secret)";
/** `name = value` / `name: value`; group 1 is everything up to the value (with any opening quote), group 2 the value. */
export const ASSIGNED_SECRET = new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*["']?)([^\\s"'\`,;]{8,})`, "gi");

const PATTERNS: Array<[string, RegExp]> = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["openai-key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g],
  ["github-pat", /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g],
  ["stripe-key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ["sendgrid-key", /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["huggingface-token", /\bhf_[A-Za-z0-9]{30,}\b/g],
  ["slack-webhook", /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+/g],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["bearer", /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi],
  ["basic-auth", /\b(Basic\s+)[A-Za-z0-9+/]{16,}={0,2}/g],
  // scheme://user:password@host, e.g. a DATABASE_URL.
  ["url-password", /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`]+:)([^\s@/'"`]{3,})(@)/gi],
  // key = value / key: value where the key name says "secret" (also DB_PASSWORD, AWS_SECRET_ACCESS_KEY).
  ["assigned-secret", ASSIGNED_SECRET],
];

/** Values that stand for a secret rather than being one: placeholders, env lookups, references, calls. */
export const PLACEHOLDER =
  /^(?:<[^>]*>|\$\{[^}]*\}|\$[A-Za-z_]\w*|\{\{.*\}\}|%(?:\(\w+\))?[sd]|\*+|x{3,}|\.{3}|…|change[_-]?me|password|passwd|pass|secret|token|your[_-]?\w*|example\w*|dummy\w*|placeholder|redacted|\[REDACTED[^\]]*\]?)$/i;
export const REFERENCE =
  /^(?:process\.env|os\.environ|import\.meta\.env|env\.|getenv|secrets\.|\$|<|\{\{|\[REDACTED)|^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+[)\]]*$|^[A-Za-z_$][\w$.]*\(/;

/**
 * Values that are code, not secrets: a TypeScript type annotation
 * (`token: string): Promise<...>`) or a printf-style format spec
 * (`OC_RUNNER_TOKEN=%s\n...`). Matching these as secrets blocked packs of
 * ordinary source.
 */
export const NOT_A_VALUE =
  /^(?:(?:string|number|boolean|unknown|any|null|undefined|never|object|bigint|symbol|void)\b|[[\]<>|&?(){}:;,=])+$|^%[-+ #0-9.*]*[sdifuxXoqv](?=\\|$)/;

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
      const match = args[0] as string;
      const groups = args.slice(1, -2) as Array<string | undefined>;
      if (name === "assigned-secret" || name === "url-password") {
        const value = groups[1] ?? "";
        if (PLACEHOLDER.test(value) || (name === "assigned-secret" && (REFERENCE.test(value) || NOT_A_VALUE.test(value)))) return match;
      }
      findings.push(name);
      if (name === "url-password") return `${groups[0]}[REDACTED:url-password]@`;
      // Keep a captured prefix (e.g. "Bearer ", "api_key=") so the text still reads naturally.
      const prefix = name === "bearer" || name === "basic-auth" || name === "assigned-secret" ? (groups[0] ?? "") : "";
      return `${prefix}[REDACTED:${name}]`;
    });
  }
  return { text, findings };
}

/**
 * Redacts several fields of one request and keeps every finding, so the caller
 * can tell the seeker how many secrets were stripped (even when the request is
 * then sent back). `clean` passes undefined through; `optional` also turns
 * empty or whitespace-only values into undefined.
 */
export function createRedactor() {
  const findings: string[] = [];
  function clean(s: string): string;
  function clean(s: string | undefined): string | undefined;
  function clean(s: string | undefined): string | undefined {
    if (s === undefined) return undefined;
    const r = redact(s);
    findings.push(...r.findings);
    return r.text;
  }
  const optional = (s: string | undefined): string | undefined => (s?.trim() ? clean(s) : undefined);
  return { clean, optional, findings };
}
