import { describe, expect, it } from "vitest";
import { redact } from "../src/redact.js";

describe("redact", () => {
  it("removes common provider keys", () => {
    const input = [
      "anthropic sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123",
      "openai sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ12",
      "google AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "github ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "aws AKIAIOSFODNN7EXAMPLE",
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
});
