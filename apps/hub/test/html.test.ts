import { describe, expect, it } from "vitest";
import { esc, html, markdown, timeAgo } from "../src/panel/html.js";

describe("panel html", () => {
  it("escapes interpolations", () => {
    expect(html`<p>${"<img src=x onerror=alert(1)>"}</p>`.html).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>");
    expect(esc(`"'&`)).toBe("&quot;&#39;&amp;");
  });

  it("renders markdown without letting markup through", () => {
    const out = markdown("# Title\n\n<script>alert(1)</script>\n\n**bold** and `<b>code</b>`\n\n- one\n- two\n\n1. first\n2. second").html;
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("<h4>Title</h4>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<code>&lt;b&gt;code&lt;/b&gt;</code>");
    expect(out).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(out).toContain("<ol><li>first</li><li>second</li></ol>");
  });

  it("renders tables and code fences", () => {
    const out = markdown("| A | B |\n|---|---|\n| 1 | <i>2</i> |\n\n```js\nconst x = '<y>';\n```").html;
    expect(out).toContain("<th>A</th><th>B</th>");
    expect(out).toContain("<td>&lt;i&gt;2&lt;/i&gt;</td>");
    expect(out).toContain("<pre><code>const x = &#39;&lt;y&gt;&#39;;</code></pre>");
  });

  it("does not turn links into anchors", () => {
    expect(markdown("[click](javascript:alert(1))").html).not.toContain("<a");
  });

  it("formats relative times", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    expect(timeAgo("2026-12-05T11:59:30Z", now)).toBe("30s ago");
    expect(timeAgo("2026-12-05T09:00:00Z", now)).toBe("3h ago");
  });
});
