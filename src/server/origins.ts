import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";

export function parseAllowedOrigins(value: string): Result<ReadonlySet<string>, AppError> {
  const entries = value.split(",").map((origin) => origin.trim()).filter(Boolean);
  const origins = new Set<string>();
  for (const entry of entries) {
    const url = URL.parse(entry);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")
      || url.origin !== entry || url.username || url.password) {
      return err(appError("CONFIG_ERROR", `Invalid CORS origin "${entry}". Use an exact http(s) origin without a path.`));
    }
    origins.add(url.origin);
  }
  return ok(origins);
}

export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  protocol: string,
  configured: ReadonlySet<string>,
): boolean {
  if (origin === undefined) return true;
  const url = URL.parse(origin);
  if (!url || url.origin !== origin || (url.protocol !== "http:" && url.protocol !== "https:")) return false;
  return configured.has(url.origin) || (url.host.toLowerCase() === host?.toLowerCase() && url.protocol === protocol);
}
