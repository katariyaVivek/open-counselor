import { describe, expect, it } from "vitest";
import { createRedactor, redact } from "../src/redact.js";

describe("redact", () => {
  it("removes common provider keys", () => {
    // Assembled at runtime so secret scanners don't mistake these fakes for real keys.
    const fill = (n: number) => "abcdefghijklmnopqrstuvwxyz0123456789".repeat(2).slice(0, n);
    const input = [
      `anthropic ${["sk", "ant", "api03", fill(30)].join("-")}`,
      `openai ${["sk", "proj", fill(26).toUpperCase()].join("-")}`,
      `google ${"AIza" + "SyA" + fill(32)}`,
      `github ${"ghp" + "_" + fill(36)}`,
      `aws ${"AKIA" + "IOSFODNN7EXAMPLE".slice(0, 16)}`,
    ].join("\n");
    const { text, findings } = redact(input);
    expect(text).not.toMatch(/sk-ant-api03|sk-proj-ABC|AIzaSy|ghp_abc|AKIAIOSF/);
    expect(findings).toEqual(
      expect.arrayContaining(["anthropic-key", "openai-key", "google-key", "github-token", "aws-access-key"]),
    );
  });

  it("keeps the label of assigned secrets and bearer headers", () => {
    const { text } = redact('API_KEY="supersecretvalue123"\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz');
    expect(text).toContain("API_KEY=\"[REDACTED:assigned-secret]");
    expect(text).toContain("Bearer [REDACTED:bearer]");
    expect(text).not.toContain("supersecretvalue123");
  });

  it("removes private keys", () => {
    const { text } = redact("-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----");
    expect(text).toBe("[REDACTED:private-key]");
  });

  it("leaves ordinary prose and code alone", () => {
    const input = "function tokenize(input) { return input.split(' '); } // the password field is optional";
    expect(redact(input)).toEqual({ text: input, findings: [] });
  });

  it("catches passwords in URLs and prefixed variable names", () => {
    const { text, findings } = redact(
      "DATABASE_URL=postgresql://app:s3cr3tPassw0rd@db.internal:5432/app\nAWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY\nGITHUB_TOKEN=abcdef1234567890",
    );
    expect(text).toContain("postgresql://app:[REDACTED:url-password]@db.internal");
    expect(text).not.toMatch(/s3cr3tPassw0rd|wJalrXUtnFEMI|abcdef1234567890/);
    expect(findings).toEqual(expect.arrayContaining(["url-password", "assigned-secret"]));
  });

  it("leaves placeholders and references alone", () => {
    const input = [
      "password: process.env.DB_PASSWORD",
      "token = config.auth.token",
      "const passwordHash = hashPassword(input)",
      "postgresql://user:<password>@host/db",
      "api_key=${API_KEY}",
      "password: [REDACTED:assigned-secret]",
    ].join("\n");
    expect(redact(input)).toEqual({ text: input, findings: [] });
  });
});

describe("createRedactor", () => {
  it("collects findings across fields and keeps empty values apart", () => {
    const { clean, optional, findings } = createRedactor();
    expect(clean("token = abcdefghijklmnop1234")).toBe("token = [REDACTED:assigned-secret]");
    expect(clean(undefined)).toBeUndefined();
    expect(clean("")).toBe("");
    expect(optional("   ")).toBeUndefined();
    expect(optional("Bearer abcdefghijklmnopqrstuvwxyz")).toBe("Bearer [REDACTED:bearer]");
    expect(findings).toEqual(["assigned-secret", "bearer"]);
  });
});
