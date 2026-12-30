import { Buffer } from "node:buffer";
import { capture, settle } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { isRecord } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";

const WHO_TOKEN_URL = "https://icdaccessmanagement.who.int/connect/token";
const WHO_API_ROOT = "https://id.who.int/icd/release/11";

async function requestJson(
  url: string,
  init: RequestInit,
  description: string,
): Promise<Result<unknown, AppError>> {
  const response = await settle("FETCH_FAILED", description, fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(settings.terminology.requestTimeoutMs),
  }));
  if (!response.ok) return response;
  if (response.value.status !== 200) {
    return err(appError("FETCH_FAILED", `WHO ICD API request failed with HTTP ${response.value.status}.`));
  }
  const contentLength = Number(response.value.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > settings.terminology.maxResponseBytes) {
    return err(appError("FETCH_FAILED", "WHO ICD API response exceeded the configured size limit."));
  }
  const body = await settle("FETCH_FAILED", "Could not read the WHO ICD API response.", response.value.text());
  if (!body.ok) return body;
  if (Buffer.byteLength(body.value, "utf8") > settings.terminology.maxResponseBytes) {
    return err(appError("FETCH_FAILED", "WHO ICD API response exceeded the configured size limit."));
  }
  return capture("FETCH_FAILED", "WHO ICD API returned invalid JSON.", (): unknown => JSON.parse(body.value));
}

export async function fetchIcd11AccessToken(
  clientId: string,
  clientSecret: string,
): Promise<Result<string, AppError>> {
  if (!clientId.trim() || !clientSecret.trim()) {
    return err(appError("CONFIG_ERROR", "WHO ICD API client ID and secret are both required."));
  }
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const response = await requestJson(WHO_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ grant_type: "client_credentials", scope: "icdapi_access" }),
  }, "Could not request a WHO ICD API access token.");
  if (!response.ok) return response;
  if (!isRecord(response.value) || typeof response.value["access_token"] !== "string" || !response.value["access_token"]) {
    return err(appError("FETCH_FAILED", "WHO ICD API token response did not contain an access token."));
  }
  return ok(response.value["access_token"]);
}

export function icd11SearchUrl(release: string, term: string): string {
  const url = new URL(`${WHO_API_ROOT}/${encodeURIComponent(release)}/mms/search`);
  url.searchParams.set("q", term);
  url.searchParams.set("flatResults", "true");
  url.searchParams.set("medicalCodingMode", "true");
  return url.href;
}

export async function searchIcd11Term(
  token: string,
  term: string,
  release = settings.terminology.icd11Release,
): Promise<Result<unknown, AppError>> {
  return requestJson(icd11SearchUrl(release, term), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Accept-Language": "en",
      "API-Version": "v2",
    },
  }, "Could not search the WHO ICD-11 MMS API.");
}
