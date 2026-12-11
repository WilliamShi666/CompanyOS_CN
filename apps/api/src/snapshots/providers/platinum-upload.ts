import { config } from '../../config';
import { retainActiveTmpPath, touchActiveTmpPath } from '../tmp-reaper';
import { httpStatusFromMessage } from './platinum-poll-classify';
import { assertSafePresignedUploadUrl, parseUploadHostAllowlist, sanitizeUrlForLog } from './upload-url-guard';

const UPLOAD_ATTEMPTS = 3;
const DEFAULT_UPLOAD_MIN_TIMEOUT_MS = 10 * 60_000;
const UPLOAD_MIN_TIMEOUT_FLOOR_MS = 60_000;
const UPLOAD_MIN_TIMEOUT_CEIL_MS = 60 * 60_000;
// Scale per-attempt timeout assuming a conservative ~145 KiB/s cross-region WAN
// uplink (120 min/GiB: ~15 min for 128 MiB, ~30 min for 256 MiB, capped at 60 min).
// The previous 60_000 ms/GiB assumed 17 MiB/s and left even 500 MiB contexts at
// the 10 min floor, causing premature timeouts on slow WAN links.
const UPLOAD_TIMEOUT_MS_PER_GIB = 120 * 60_000;

/** Minimum per-attempt S3 upload timeout; overridable via KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS for slow uplinks. */
export function uploadMinTimeoutMs(): number {
  const raw = Number(process.env.KORTIX_PLATINUM_UPLOAD_MIN_TIMEOUT_MS);
  if (
    Number.isFinite(raw) &&
    raw >= UPLOAD_MIN_TIMEOUT_FLOOR_MS &&
    raw <= UPLOAD_MIN_TIMEOUT_CEIL_MS
  ) {
    return Math.floor(raw);
  }
  return DEFAULT_UPLOAD_MIN_TIMEOUT_MS;
}

/**
 * Per-attempt S3 upload timeout for a context archive of `sizeBytes`.
 * Floored at `minTimeoutMs` (default `uploadMinTimeoutMs()`, 10 min) and capped
 * at `UPLOAD_MIN_TIMEOUT_CEIL_MS` (60 min) so large contexts over slow uplinks
 * are not aborted prematurely while wedged transfers remain bounded.
 */
export function uploadAttemptTimeoutMs(
  sizeBytes: number,
  minTimeoutMs: number = uploadMinTimeoutMs(),
): number {
  const safeBytes = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
  const scaled = Math.ceil((safeBytes / 1024 ** 3) * UPLOAD_TIMEOUT_MS_PER_GIB);
  return Math.min(UPLOAD_MIN_TIMEOUT_CEIL_MS, Math.max(minTimeoutMs, scaled));
}

/**
 * Thrown when `uploadWithRetry` gives up. `exhausted` is true when all
 * `UPLOAD_ATTEMPTS` retryable attempts ran and failed, so outer build retry
 * loops (`PlatinumAdapter.buildSnapshot`) do not multiply 3 upload attempts
 * into 3x3=9 multi-hour upload cycles.
 */
export class BuildContextUploadError extends Error {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly exhausted: boolean;

  constructor(attempt: number, maxAttempts: number, detail: string, exhausted: boolean) {
    super(`build-context upload failed after ${attempt}/${maxAttempts} attempt(s): ${detail}`);
    this.name = 'BuildContextUploadError';
    this.attempt = attempt;
    this.maxAttempts = maxAttempts;
    this.exhausted = exhausted;
  }
}

/** 408 (S3 idle-timeout), our own AbortSignal timeout, and 5xx are transient
 *  — worth a fresh presign + retry. Anything else (400/401/403/404/...) is a
 *  real error and must NOT be retried. Exported for the status-parse
 *  characterization (KRTX-4468); the behavior is unchanged. */
export function isRetryableUploadError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const status = httpStatusFromMessage(err.message);
  return status === 408 || (status !== undefined && status >= 500);
}

/**
 * Presigned-PUT build-context uploader, hardened against Scaleway S3's idle
 * timeout on large (100s-of-MB) contexts: a mid-transfer stall used to trip a
 * bare 408 with no retry, forcing a full re-upload (or failing the build
 * outright) further up in `isRetryablePlatinumBuildError`'s BUILD_ATTEMPTS
 * loop. Two things fix that here instead: (1) a per-attempt timeout scaled to
 * file size, so a genuinely-large upload isn't cut off before it could ever
 * finish; (2) on a transient failure (408 / timeout / 5xx), RE-PRESIGN for a
 * fresh `upload_url` + `context_s3_key` rather than retrying the same
 * (possibly already-consumed) presigned URL. The returned `context_s3_key` is
 * whichever attempt actually succeeded — callers MUST register that key, not
 * the one from their original presign call, or they'll upload to key A and
 * tell `from-build`/`from-patch` to look for key B.
 *
 * `presignFn()` itself is called INSIDE the try/catch (not before it): a
 * transient failure of the presign call (e.g. a 500/timeout from Platinum's
 * own `/v1/templates/from-build/presign`) is a real-world possibility, same
 * transport as the PUT, and must go through the same isRetryableUploadError
 * decision + retry loop — not bypass it and fail the whole upload on attempt 1.
 */
/**
 * Guard options for the presigned upload URL, derived from deployment env:
 *  - local-dev (`INTERNAL_KORTIX_ENV=dev`) allows http + loopback (MinIO),
 *  - `KORTIX_PLATINUM_UPLOAD_HOST_ALLOWLIST` pins the object-storage origin(s).
 * Exported so the uploader default and tests share one source of truth.
 */
export function uploadUrlGuardOptsFromEnv(): { allowLocal: boolean; allowedHosts: string[] } {
  return {
    allowLocal: config.INTERNAL_KORTIX_ENV === 'dev',
    allowedHosts: parseUploadHostAllowlist(process.env.KORTIX_PLATINUM_UPLOAD_HOST_ALLOWLIST),
  };
}

export async function uploadWithRetry(
  presignFn: () => Promise<{ upload_url: string; context_s3_key: string }>,
  tarPath: string,
  guardOpts: { allowLocal: boolean; allowedHosts: string[] } = uploadUrlGuardOptsFromEnv(),
  /** The pause before attempt N+1 is `retryBaseMs * N`. A test lowers it. */
  retryBaseMs = 2_000,
): Promise<string> {
  // Pin tarPath against tmp-reaper across all retry attempts and refresh its
  // mtime periodically so neither this process nor a sibling process sharing
  // /tmp can unlink the archive between retries.
  const releaseTmpPin = retainActiveTmpPath(tarPath);
  try {
    const sizeBytes = Bun.file(tarPath).size;
    const timeoutMs = uploadAttemptTimeoutMs(sizeBytes);
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
      try {
        await touchActiveTmpPath(tarPath);
        const { upload_url, context_s3_key } = await presignFn();
        // PHASE 2: validate the presigned URL BEFORE streaming the context —
        // https-only outside local-dev, no loopback/link-local/private/multicast
        // SSRF targets, and origin-pinned when an allowlist is configured. An
        // invalid URL is NOT retryable (a fresh presign returns the same origin).
        let safeUrl: URL;
        try {
          safeUrl = assertSafePresignedUploadUrl(upload_url, guardOpts);
        } catch (guardErr) {
          // Wrap as a terminal (non-retryable) error — the sanitized message
          // never carries the presign signature.
          throw new UploadUrlRejectedError(guardErr instanceof Error ? guardErr.message : String(guardErr));
        }
        const put = await fetch(safeUrl, {
          method: 'PUT',
          body: Bun.file(tarPath),
          signal: AbortSignal.timeout(timeoutMs),
          // Refuse a 30x bounce of the signed PUT to a different origin.
          redirect: 'error',
        });
        if (put.ok) return context_s3_key;
        // Log only the sanitized URL (query/signature stripped).
        throw new Error(
          `build-context S3 upload -> ${put.status} ${(await put.text().catch(() => '')).slice(0, 200)} (${sanitizeUrlForLog(upload_url)})`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const retryable = isRetryableUploadError(err);
        if (!retryable || attempt === UPLOAD_ATTEMPTS) {
          throw new BuildContextUploadError(
            attempt,
            UPLOAD_ATTEMPTS,
            msg,
            retryable && attempt === UPLOAD_ATTEMPTS,
          );
        }
        console.warn(`[snapshots] platinum build-context upload attempt ${attempt}/${UPLOAD_ATTEMPTS} failed — re-presigning + retrying: ${msg.slice(0, 160)}`);
        await new Promise((r) => setTimeout(r, retryBaseMs * attempt));
      }
    }
    // Unreachable: the loop above always returns or throws by UPLOAD_ATTEMPTS.
    throw new Error('build-context upload failed');
  } finally {
    releaseTmpPin();
  }
}

/** A presigned upload URL that failed the security guard — terminal, never
 *  retried (a re-presign returns the same rejected origin/scheme). */
export class UploadUrlRejectedError extends Error {
  constructor(message: string) {
    super(`presigned upload URL rejected: ${message}`);
    this.name = 'UploadUrlRejectedError';
  }
}

/** Parse Platinum's 409 template_in_use refusal into a sandbox count. */
export function templateInUseCount(message: string): number | null {
  if (httpStatusFromMessage(message) !== 409 || !message.includes('template_in_use')) return null;
  const count = Number(/"in_use"\s*:\s*(\d+)/.exec(message)?.[1]);
  return Number.isFinite(count) && count > 0 ? count : 1;
}
