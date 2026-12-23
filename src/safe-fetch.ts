/**
 * Safe fetch for any address a caller or the model supplies: public http(s) websites only.
 *  - Private, loopback, link-local, metadata and reserved IPv4/IPv6 addresses are refused.
 *  - Host names are checked at connection time and the checked address is the one dialled.
 *  - Redirects are followed by hand (at most 5) and every hop is checked again.
 *  - Capped size, time limit per hop and overall. Any failed check throws.
 * Fixed provider APIs do not need it. Node runtime only.
 */

import { isIP, type LookupFunction } from 'node:net'
import { lookup as dnsLookupCb, type LookupAddress, type LookupAllOptions } from 'node:dns'
import type { Agent } from 'undici'

export class SafeFetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SafeFetchError'
  }
}

export type SafeHeaders = { get(name: string): string | null }

export interface SafeResponse {
  ok: boolean
  status: number
  /** final URL after any redirects */
  url: string
  headers: SafeHeaders
  text: () => Promise<string>
  json: () => Promise<unknown>
}

type TransportResponse = { status: number; headers?: SafeHeaders; body: ReadableStream<Uint8Array> | null }

export interface SafeFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  /** per-hop timeout (ms) */
  timeoutMs?: number
  /** overall deadline across all redirect hops (ms) */
  totalDeadlineMs?: number
  maxRedirects?: number
  maxBytes?: number
  /** false = return a 3xx response instead of following it (the redirect target is never requested) */
  followRedirects?: boolean
  /** caller abort signal, combined with the internal timeouts */
  signal?: AbortSignal
  /**
   * Credentialed request: a redirect to a DIFFERENT origin is refused (fail closed) instead of followed,
   * because 307/308 preserve the method and body (e.g. Shopify client credentials in a POST body).
   * Defaults to true automatically when the request has a body or any credential-like header; set it
   * explicitly at credential call sites for clarity.
   */
  credentialed?: boolean
  /** test seam — replaces the transport (production leaves it undefined) */
  _fetch?: (href: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'manual'; signal: AbortSignal }) => Promise<TransportResponse>
}

const DEFAULTS = { timeoutMs: 15_000, totalDeadlineMs: 25_000, maxRedirects: 5, maxBytes: 5 * 1024 * 1024 }

// ── IP range checks ─────────────────────────────────────────────────────────

/** True if an IPv4 literal is private/loopback/link-local/reserved/metadata/malformed. */
export function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return true
  const n = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  if (n.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return true
  const [a, b, c] = n
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10/8 private
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64/10 CGNAT
  if (a === 127) return true // loopback
  if (a === 169 && b === 254) return true // link-local incl. cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16/12 private
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0/24
  if (a === 192 && b === 0 && c === 2) return true // TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168/16 private
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast, reserved, broadcast
  return false
}

/** Expand any IPv6 text form to eight 16-bit groups (handles :: and a dotted IPv4 tail). null = unparseable. */
function expandIPv6(input: string): number[] | null {
  let addr = input.toLowerCase().replace(/%.*/, '').replace(/^\[|\]$/g, '')
  if (!addr.includes(':')) return null
  const v4 = addr.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const o = v4.slice(1, 5).map(Number)
    if (o.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return null
    addr = addr.slice(0, v4.index) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16)
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null
  let groups: string[]
  if (tail === null) groups = head
  else {
    const missing = 8 - head.length - tail.length
    if (missing < 1) return null
    groups = [...head, ...Array(missing).fill('0'), ...tail]
  }
  if (groups.length !== 8) return null
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
  if (nums.some(x => Number.isNaN(x))) return null
  return nums
}

const v4From = (hi: number, lo: number) => `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`

/** True if an IPv6 address is blocked, classified by numeric value so every text form is treated the same. */
export function isBlockedIPv6(ip: string): boolean {
  const g = expandIPv6(ip)
  if (!g) return true
  const [a, b, c, d, e, f, h6, h7] = g
  const hi5Zero = a === 0 && b === 0 && c === 0 && d === 0 && e === 0
  if (hi5Zero && f === 0xffff) return isBlockedIPv4(v4From(h6, h7)) // IPv4-mapped
  if (hi5Zero && f === 0) return isBlockedIPv4(v4From(h6, h7)) // IPv4-compatible, ::1, ::
  if (a >= 0xfc00 && a <= 0xfdff) return true // fc00::/7 unique-local
  if (a >= 0xfe80 && a <= 0xfebf) return true // fe80::/10 link-local
  if (a >= 0xfec0 && a <= 0xfeff) return true // fec0::/10 site-local (deprecated)
  if (a >= 0xff00) return true // multicast
  if (a === 0x2001 && b === 0x0db8) return true // documentation
  if (a === 0x2001 && b === 0x0000) return true // Teredo
  if (a === 0x2002) return true // 6to4
  if (a === 0x0064 && b === 0xff9b) return true // NAT64 64:ff9b::/32 (well-known /96 and local-use /48)
  return false
}

export function isBlockedAddress(address: string): boolean {
  const fam = isIP(address)
  if (fam === 4) return isBlockedIPv4(address)
  if (fam === 6) return isBlockedIPv6(address)
  return true
}

// ── test seams (production leaves both null) ─────────────────────────────────
type TestLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>
let _testLookup: TestLookupFn | null = null
let _testIsBlocked: ((ip: string) => boolean) | null = null
const blockedNow = (ip: string) => {
  if (_testIsBlocked) return _testIsBlocked(ip)
  return isBlockedAddress(ip)
}

export function __setSafeFetchTestHooks(h: { lookup?: TestLookupFn; isBlocked?: (ip: string) => boolean }): void {
  _testLookup = h.lookup ?? null
  _testIsBlocked = h.isBlocked ?? null
  resetDispatchers()
}
export function __resetSafeFetchTestHooks(): void {
  _testLookup = null
  _testIsBlocked = null
  resetDispatchers()
}

// ── URL validation + connect-time pinning ───────────────────────────────────

function parseAndValidateUrl(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new SafeFetchError('invalid URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new SafeFetchError(`scheme not allowed: ${u.protocol}`)
  if (u.username || u.password) throw new SafeFetchError('URL credentials not allowed')
  return u
}

/** The lookup undici uses for the real connection: rejects blocked addresses and returns exactly what is dialled. */
export const validatingLookup: LookupFunction = (hostname, options, cb) => {
  const emit = (list: LookupAddress[]) => {
    if (!list.length) return cb(new SafeFetchError(`no address for ${hostname}`), '')
    for (const a of list) if (blockedNow(a.address)) return cb(new SafeFetchError(`blocked address for ${hostname}`), '')
    if (options?.all) cb(null, list)
    else cb(null, list[0].address, list[0].family)
  }
  if (_testLookup) {
    _testLookup(hostname).then(emit).catch((e: unknown) => cb(e instanceof Error ? e : new SafeFetchError('lookup failed'), ''))
    return
  }
  const opts: LookupAllOptions = { all: true }
  if (options?.family === 4 || options?.family === 6 || options?.family === 'IPv4' || options?.family === 'IPv6') opts.family = options.family
  dnsLookupCb(hostname, opts, (err, result) => {
    if (err) return cb(err, '')
    emit(result)
  })
}

let agentP: Promise<Agent> | undefined
function resetDispatchers(): void {
  agentP?.then(d => d.close()).catch(() => {})
  agentP = undefined
}
const dispatcher = (): Promise<Agent> => (agentP ??= import('undici').then(u => new u.Agent({ connect: { lookup: validatingLookup } })))

async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.length
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new SafeFetchError(`response exceeds ${maxBytes} byte limit`)
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8')
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
const SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'x-shopify-access-token']
const originOf = (u: URL) => `${u.protocol}//${u.host}`
/** Header names that carry credentials: the fixed list plus anything that looks like auth/token/key/secret/session. */
export function isCredentialHeader(name: string): boolean {
  const n = name.toLowerCase()
  return SENSITIVE_HEADERS.includes(n) || /auth|token|secret|session|cookie|api-?key|password/.test(n)
}
/** A request is credentialed when the caller says so, or it carries a body or any credential-like header. */
export function isCredentialedRequest(opts: Pick<SafeFetchOptions, 'credentialed' | 'body' | 'headers'>): boolean {
  if (opts.credentialed !== undefined) return opts.credentialed
  if (opts.body !== undefined && opts.body !== '') return true
  return Object.keys(opts.headers ?? {}).some(isCredentialHeader)
}
const emptyHeaders: SafeHeaders = { get: () => null }

function combineSignals(timeoutMs: number, caller?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(Math.max(1, timeoutMs))
  return caller ? AbortSignal.any([t, caller]) : t
}

/**
 * SSRF-safe fetch. Every hop: scheme + credential checks, literal-IP check, then the request through the
 * validating dispatcher (hostname resolved, checked and pinned at connect). Throws SafeFetchError on any
 * validation failure.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeResponse> {
  const o = { ...DEFAULTS, ...opts }
  const follow = opts.followRedirects !== false
  const credentialed = isCredentialedRequest(opts)
  const start = Date.now()
  let currentUrl = rawUrl
  let method = (opts.method || 'GET').toUpperCase()
  let body = opts.body
  let headers: Record<string, string> = { ...(opts.headers || {}) }

  for (let hop = 0; hop <= o.maxRedirects; hop++) {
    const u = parseAndValidateUrl(currentUrl)
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) && blockedNow(host)) throw new SafeFetchError('blocked address')

    const remaining = o.totalDeadlineMs - (Date.now() - start)
    if (remaining <= 0) throw new SafeFetchError('total request deadline exceeded')
    const signal = combineSignals(Math.min(o.timeoutMs, remaining), opts.signal)
    const init = { method, headers, body, redirect: 'manual' as const, signal }

    let res: TransportResponse
    if (opts._fetch) res = await opts._fetch(u.href, init)
    else {
      // Node's global fetch is undici and accepts a `dispatcher` field that the DOM RequestInit type omits
      const nodeInit: RequestInit & { dispatcher: Agent } = { ...init, dispatcher: await dispatcher() }
      res = await fetch(u.href, nodeInit)
    }
    const resHeaders = res.headers ?? emptyHeaders

    if (REDIRECT_STATUS.has(res.status) && follow) {
      const loc = resHeaders.get('location')
      if (!loc) throw new SafeFetchError(`redirect ${res.status} with no Location`)
      try { await res.body?.cancel() } catch { /* nothing to drain */ }
      const next = new URL(loc, u.href)
      // Credentialed requests never leave their origin: 307/308 would replay the body (and any header we
      // failed to recognise) to the new host. Refuse rather than follow.
      if (credentialed && originOf(next) !== originOf(u)) throw new SafeFetchError(`cross-origin redirect refused for a credentialed request (${res.status})`)
      if (originOf(next) !== originOf(u)) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !SENSITIVE_HEADERS.includes(k.toLowerCase())))
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      currentUrl = next.href
      continue
    }

    const text = await readCapped(res.body, o.maxBytes)
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      url: u.href,
      headers: resHeaders,
      text: async () => text,
      json: async () => JSON.parse(text),
    }
  }
  throw new SafeFetchError(`too many redirects (> ${o.maxRedirects})`)
}
