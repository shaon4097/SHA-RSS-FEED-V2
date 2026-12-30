// One safe HTTP GET for the whole app (feeds and article pages): public IPv4 hosts only,
// a timeout, a size limit, bounded redirects. It answers a Result and never rejects:
// every failure (DNS, socket, status, size, timeout, a throw from Node itself) is an AppError.

import * as dns from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as zlib from "node:zlib";
import { Buffer } from "node:buffer";
import type { IncomingMessage } from "node:http";
import { capture, settle } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { isPublicIpv4 } from "../core/network.js";
import { err, ok, type Result } from "../core/result.js";
import { httpUrl } from "./discover.js";

export interface GetOptions {
  readonly userAgent: string;
  readonly accept: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  /** How many redirects may be followed (0: none). */
  readonly maxRedirects: number;
  /** Accept gzip and unzip it. */
  readonly gzip: boolean;
  /** Refuse a response before reading its body (wrong content type...). */
  readonly refuse?: (response: IncomingMessage) => AppError | null;
  /** Stop reading early once the text read so far is enough (e.g. `</head>` seen). */
  readonly enough?: (textSoFar: string) => boolean;
}

/** GET a public http(s) URL. Never throws, never rejects. */
export async function publicGet(url: string, options: GetOptions, hops = 0): Promise<Result<string, AppError>> {
  const target = URL.parse(url);
  if (!target || (target.protocol !== "https:" && target.protocol !== "http:")) {
    return err(appError("INVALID_URL", "The URL must use http or https."));
  }
  if (target.username || target.password) return err(appError("INVALID_URL", "The URL must not contain login credentials."));

  const resolved = await settle("FETCH_FAILED", `Could not resolve ${target.hostname}`, dns.lookup(target.hostname, { family: 4, all: true, verbatim: true }));
  if (!resolved.ok) return err({ ...resolved.error, retryable: true });
  const address = resolved.value[0];
  if (!address || resolved.value.some((entry) => !isPublicIpv4(entry.address))) {
    return err(appError("INVALID_URL", "The host must resolve only to public IPv4 addresses."));
  }

  // capture(): if Node itself throws while starting the request, that becomes a Result too.
  const answered = await capture("FETCH_FAILED", `Could not request ${target.hostname}`, () =>
    request(target, address.address, options),
  );
  if (!answered.ok) return answered;
  const reply = answered.value;
  if (reply.kind === "redirect") {
    if (hops >= options.maxRedirects) return err(appError("TOO_MANY_REDIRECTS", "Redirected too many times."));
    const next = httpUrl(reply.location, target.href);
    if (!next) return err(appError("INVALID_URL", "The redirect must use http or https."));
    return publicGet(next, options, hops + 1);
  }
  return reply.result;
}

type Reply = { readonly kind: "redirect"; readonly location: string } | { readonly kind: "done"; readonly result: Result<string, AppError> };

/** One request. The promise resolves exactly once and never rejects. */
function request(target: URL, address: string, options: GetOptions): Promise<Reply> {
  return new Promise<Reply>((resolve) => {
    let settled = false;
    const finish = (reply: Reply): void => {
      if (settled) return;
      settled = true;
      resolve(reply);
    };
    const fail = (error: AppError): void => finish({ kind: "done", result: err(error) });
    const transport = target.protocol === "https:" ? https : http;

    const req = transport.get(target, {
      headers: { "User-Agent": options.userAgent, Accept: options.accept, "Accept-Encoding": options.gzip ? "gzip" : "identity" },
      family: 4,
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
      timeout: options.timeoutMs,
    }, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.resume();
        finish({ kind: "redirect", location });
        return;
      }
      if (status !== 200) {
        res.resume();
        fail(statusError(status));
        return;
      }
      const refused = options.refuse?.(res) ?? null;
      if (refused) {
        res.resume();
        fail(refused);
        return;
      }
      readBody(res, options, (result) => {
        finish({ kind: "done", result });
        req.destroy();
      });
    });

    req.on("timeout", () => {
      fail(appError("FETCH_TIMEOUT", `No answer within ${options.timeoutMs / 1000} seconds.`, { retryable: true }));
      req.destroy();
    });
    req.on("error", (error: Error) => {
      fail(appError("FETCH_FAILED", `Could not reach ${target.hostname}: ${error.message}`, { retryable: true }));
    });
  });
}

/** Reads the body with a size limit; `done` is called once. */
function readBody(res: IncomingMessage, options: GetOptions, done: (result: Result<string, AppError>) => void): void {
  const zipped = options.gzip && res.headers["content-encoding"] === "gzip";
  const stream = zipped ? res.pipe(zlib.createGunzip()) : res;
  const chunks: Buffer[] = [];
  let total = 0;
  const text = (): string => Buffer.concat(chunks).toString("utf8");

  stream.on("data", (chunk: Buffer) => {
    total += chunk.length;
    if (total > options.maxBytes) {
      done(err(appError("FEED_TOO_LARGE", `The response is larger than ${Math.round(options.maxBytes / 1024)} KB.`)));
      stream.destroy();
      return;
    }
    chunks.push(chunk);
    if (options.enough?.(text())) done(ok(text()));
  });
  stream.on("end", () => done(ok(text())));
  stream.on("error", (error: Error) => {
    done(err(appError("FETCH_FAILED", `The response failed: ${error.message}`, { retryable: true })));
  });
  res.on("aborted", () => done(err(appError("FETCH_FAILED", "The response was interrupted.", { retryable: true }))));
}

/** A non-200 status, explained in one sentence. 5xx and 429 may work later. */
function statusError(status: number): AppError {
  const explanation =
    status === 401 || status === 403 ? "Access is restricted."
    : status === 404 ? "The address may be wrong, moved, or removed."
    : status === 429 ? "The source is rate-limiting requests."
    : status >= 500 ? "The server may be temporarily unavailable."
    : "The source did not provide a successful response.";
  return appError("HTTP_ERROR", `The source returned HTTP ${status}: ${explanation}`, {
    retryable: status >= 500 || status === 429,
    sourceStatus: status,
  });
}
