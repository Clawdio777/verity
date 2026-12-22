import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { __resetSafeFetchTestHooks, __setSafeFetchTestHooks, isBlockedAddress, safeFetch, validatingLookup } from "../src/safe-fetch";

const reply = (status: number, body = "ok", location?: string) => ({ status, headers: new Headers(location ? { location } : {}), body: new Response(body).body });
afterEach(() => __resetSafeFetchTestHooks());

describe("safeFetch opens public websites only", () => {
  test("private, local and metadata addresses are refused before any request", async () => {
    let asked = 0;
    const _fetch = async () => { asked++; return reply(200); };
    for (const url of ["http://127.0.0.1/", "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/", "http://2130706433/", "file:///x", "ftp://a.example/", "http://user:pass@a.example/"]) {
      await expect(safeFetch(url, { _fetch })).rejects.toThrow();
    }
    expect(asked).toBe(0);
  });

  test("a redirect to a private address is refused; a redirect to a public one is followed", async () => {
    const seen: string[] = [];
    const to = (location: string) => async (href: string) => { seen.push(href); return seen.length === 1 ? reply(302, "", location) : reply(200, "page"); };
    await expect(safeFetch("https://a.example/", { _fetch: to("http://169.254.169.254/") })).rejects.toThrow("blocked address");
    expect(seen).toEqual(["https://a.example/"]);
    seen.length = 0;
    const r = await safeFetch("https://a.example/", { _fetch: to("https://b.example/") });
    expect(await r.text()).toBe("page");
  });

  test("a public name that resolves to a private address is refused at connection time", async () => {
    const look = (address: string) => {
      __setSafeFetchTestHooks({ lookup: async () => [{ address, family: 4 }] });
      return new Promise<string>((ok, no) => validatingLookup("a.example", { all: false }, (e, a) => (e ? no(e) : ok(String(a)))));
    };
    await expect(look("10.0.0.1")).rejects.toThrow("blocked address");
    expect(await look("93.184.216.34")).toBe("93.184.216.34");
    expect(isBlockedAddress("93.184.216.34")).toBe(false);
  });

  test("an oversized page is refused", async () => {
    await expect(safeFetch("https://a.example/", { maxBytes: 3, _fetch: async () => reply(200, "too long") })).rejects.toThrow("byte limit");
  });

  test("no source file opens a supplied address with plain fetch", () => {
    for (const f of ["src/tools.ts", "src/evidence.ts"]) {
      const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
      expect(src).not.toMatch(/[^A-Za-z]fetch\(url\b/);
      expect(src).toContain("safeFetch(url");
    }
  });
});
