import { logger } from '../../lib/logger';
import type { SandboxProvider } from '../../platform/providers';

export type GuestRuntimeRestartReason = 'restart' | 'wake_after_boot_error';

/**
 * Give the box's daemon a fresh process after the control plane started the
 * box. Providers whose stop keeps VM memory (cn-e2b) implement
 * `restartRuntime`; providers whose stop cold-boots the agent (Platinum) omit
 * it and need nothing here.
 *
 * Best-effort: the provider already confirmed the box running, and the restart
 * or wake must report that state even when the guest command fails.
 */
export async function restartGuestRuntimeAfterStart(
  provider: Pick<SandboxProvider, 'restartRuntime'>,
  input: { sessionId: string; externalId: string; reason: GuestRuntimeRestartReason },
): Promise<boolean> {
  if (!provider.restartRuntime) return false;
  try {
    await provider.restartRuntime(input.externalId);
    logger.info('[projects] guest runtime restarted after start', {
      session_id: input.sessionId,
      external_id: input.externalId,
      reason: input.reason,
    });
    return true;
  } catch (err) {
    logger.warn('[projects] guest runtime restart after start failed', {
      session_id: input.sessionId,
      external_id: input.externalId,
      reason: input.reason,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
