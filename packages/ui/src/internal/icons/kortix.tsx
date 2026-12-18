'use client';

import { useBranding } from '../branding/branding-provider';
import { cn } from '../lib/utils';

/**
 * The Kortix symbol as a semantic icon (`size-4`, `currentColor`).
 *
 * Organization branding: when the active account carries its own square mark
 * (`icon_url`, Enterprise `branding` entitlement) this renders that image in
 * the same box — with the dark variant toggled by the theme class when one is
 * set — so every "this is your agent / platform" glyph follows the brand,
 * not just the header. Marketing surfaces sit outside any account and keep
 * the Kortix symbol.
 */
export const Kortix = ({ className }: { className?: string }) => {
  const branding = useBranding();
  const light = branding?.icon_url ?? null;
  const dark = branding?.icon_dark_url ?? null;

  if (light) {
    return (
      <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={light}
          alt=""
          aria-hidden
          draggable={false}
          className={cn(
            'size-4 shrink-0 object-contain select-none',
            dark && 'dark:hidden',
            className,
          )}
        />
        {dark ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={dark}
            alt=""
            aria-hidden
            draggable={false}
            className={cn(
              'hidden size-4 shrink-0 object-contain select-none dark:block',
              className,
            )}
          />
        ) : null}
      </>
    );
  }

  return (
    <svg
      width="100"
      height="100"
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="Orgentics"
      className={cn('text-foreground size-4', className)}
    >
      <path
        d="M7.63 23.46A50 50 0 0 1 99.94 47.58A31.42 31.42 0 0 0 70.23 33.59A26.05 26.05 0 0 0 24.96 57.19A22.06 22.06 0 0 1 7.63 23.46Z"
        fill="currentColor"
      />
      <path
        d="M92.37 76.54A50 50 0 0 1 0.06 52.42A31.42 31.42 0 0 0 29.77 66.41A26.05 26.05 0 0 0 75.04 42.81A22.06 22.06 0 0 1 92.37 76.54Z"
        fill="currentColor"
      />
    </svg>
  );
};
