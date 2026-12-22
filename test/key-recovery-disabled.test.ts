import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import handler, { RECOVERY_DISABLED_BODY } from "../api/recover-key";

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

describe("key recovery is disabled", () => {
  test("every method and input gets the same fixed reply", () => {
    for (const req of [{ method: "GET", query: { email: "a@example.com" } }, { method: "GET", query: {} }, { method: "POST", body: { email: "a@example.com" } }]) {
      const out: any = { headers: {} };
      const res: any = { setHeader: (k: string, v: string) => { out.headers[k] = v; }, status: (c: number) => { out.code = c; return res; }, json: (b: unknown) => { out.body = b; return res; } };
      handler(req as any, res);
      expect(out).toEqual({ headers: { "Cache-Control": "no-store" }, code: 503, body: RECOVERY_DISABLED_BODY });
    }
  });

  test("the route looks nothing up, and the website offers no lookup", () => {
    expect(read("api/recover-key.ts")).not.toMatch(/fetch\(|process\.env|console\./);
    const html = read("public/index.html");
    expect(html).not.toMatch(/recover-key|recover-email|openRecover|doRecover|recover it below/);
    expect(html).toContain("Key recovery is temporarily unavailable");
  });
});
