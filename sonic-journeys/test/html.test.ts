import { describe, expect, it } from "vitest";
import { markdownToSafeHtml, renderEmail } from "../src/render/html.js";

describe("email rendering", () => {
  it("uses a Markdown parser: lists, nested emphasis, links with parentheses", () => {
    const { html } = renderEmail({
      type: "Listening Archaeology",
      title: "T",
      markdown: "- one\n- **two *nested* bold**\n\n[Song](https://en.wikipedia.org/wiki/Song_(album))",
    });
    expect(html).toContain("<li");
    expect(html).toMatch(/<strong>two <em>nested<\/em> bold<\/strong>/);
    expect(html).toContain('href="https://en.wikipedia.org/wiki/Song_(album)"');
    expect(html).toContain("#9b4dca");
    expect(html).toContain("🕜");
    expect(html).not.toContain("**");
  });

  it("sanitizes HTML in model output", () => {
    const out = markdownToSafeHtml('Hi <script>alert(1)</script><img src=x onerror=alert(1)> [x](javascript:alert(1))');
    expect(out).not.toContain("<script");
    expect(out).not.toContain("onerror");
    expect(out).not.toContain("javascript:");
  });

  it("shows the original prompt for Claudio Says", () => {
    const { html, text } = renderEmail({ type: "Claudio Says", title: "On Bells", markdown: "Body", preface: "why do bells <ring>?" });
    expect(html).toContain("#34495e");
    expect(html).toContain("why do bells &lt;ring&gt;?");
    expect(text).toContain("Your prompt: why do bells <ring>?");
  });
});
