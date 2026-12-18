'use client';

import { cn } from '../lib/utils';
import { useUiBrand } from '../providers/ui-provider';
import type { ComponentPropsWithoutRef } from 'react';

export type KortixLogoVariant = 'icon' | 'brandmark';

interface KortixLogoProps extends Omit<
  ComponentPropsWithoutRef<'svg'>,
  'width' | 'height' | 'viewBox'
> {
  /** Pixel height. The brandmark scales its width to match; the icon is square. */
  size?: number;
  /** `icon` = the Orgentics symbol alone; `brandmark` = symbol + wordmark lockup. */
  variant?: KortixLogoVariant;
  className?: string;
}

const ORGENTICS_SYMBOL_UPPER =
  'M7.63 23.46A50 50 0 0 1 99.94 47.58A31.42 31.42 0 0 0 70.23 33.59A26.05 26.05 0 0 0 24.96 57.19A22.06 22.06 0 0 1 7.63 23.46Z';
const ORGENTICS_SYMBOL_LOWER =
  'M92.37 76.54A50 50 0 0 1 0.06 52.42A31.42 31.42 0 0 0 29.77 66.41A26.05 26.05 0 0 0 75.04 42.81A22.06 22.06 0 0 1 92.37 76.54Z';
const ORGENTICS_WORDMARK_PATH =
  'M153.64 79.22Q146.85 79.22 141.04 76.89Q135.23 74.48 130.94 70.19Q126.74 65.81 124.32 60.00Q122.00 54.10 122.00 47.22Q122.00 40.33 124.32 34.52Q126.74 28.62 130.94 24.33Q135.23 19.95 141.04 17.63Q146.85 15.22 153.64 15.22Q160.44 15.22 166.16 17.63Q171.88 19.95 176.17 24.33Q180.46 28.62 182.78 34.52Q185.20 40.33 185.20 47.22Q185.20 54.10 182.78 60.00Q180.46 65.81 176.17 70.19Q171.88 74.48 166.16 76.89Q160.44 79.22 153.64 79.22ZM153.55 68.94Q159.27 68.94 163.74 66.16Q168.21 63.30 170.72 58.39Q173.31 53.47 173.31 47.22Q173.31 40.96 170.72 36.04Q168.21 31.13 163.74 28.27Q159.27 25.41 153.55 25.41Q147.83 25.41 143.36 28.27Q138.98 31.13 136.39 36.04Q133.89 40.96 133.89 47.22Q133.89 53.47 136.39 58.39Q138.98 63.30 143.36 66.16Q147.83 68.94 153.55 68.94ZM191.54 78.50L191.54 33.45L202.54 33.45L202.54 41.41Q204.23 37.11 206.92 35.33Q209.69 33.45 214.07 33.45L219.34 33.45L219.34 42.66L212.28 42.66Q207.01 42.66 204.77 46.77Q202.54 50.79 202.54 57.23L202.54 78.50L191.54 78.50ZM227.21 96.73L227.21 87.97L247.94 87.97Q251.34 87.97 253.40 85.74Q255.45 83.59 255.45 79.93L255.45 73.49Q253.66 76.09 249.91 77.70Q246.16 79.22 241.69 79.22Q235.25 79.22 230.60 76.27Q225.96 73.32 223.45 68.04Q220.95 62.77 220.95 55.97Q220.95 49.09 223.45 43.91Q225.96 38.63 230.60 35.68Q235.34 32.73 241.87 32.73Q245.98 32.73 249.64 34.34Q253.31 35.86 255.45 38.54L255.45 33.45L266.36 33.45L266.36 81.00Q266.36 88.24 261.80 92.44Q257.33 96.73 249.55 96.73L227.21 96.73ZM243.92 69.74Q249.46 69.74 252.77 65.99Q256.08 62.23 256.08 55.97Q256.08 49.72 252.77 45.96Q249.46 42.21 243.92 42.21Q238.47 42.21 235.16 45.96Q231.85 49.72 231.85 55.97Q231.85 62.23 235.16 65.99Q238.47 69.74 243.92 69.74ZM295.14 79.22Q289.60 79.22 285.31 77.25Q281.11 75.28 278.16 71.97Q275.30 68.58 273.78 64.38Q272.26 60.18 272.26 55.80Q272.26 49.81 274.67 44.62Q277.17 39.35 282.09 36.04Q287.01 32.73 294.34 32.73Q301.84 32.73 306.67 35.95Q311.50 39.08 313.82 44.09Q316.15 49.09 316.15 54.46Q316.15 55.62 316.06 56.60Q316.06 57.58 315.97 58.30L282.89 58.30Q283.52 63.66 286.74 66.88Q289.96 70.10 295.14 70.10Q299.34 70.10 302.02 68.40Q304.79 66.70 305.60 63.48L316.32 63.48Q315.52 68.22 312.57 71.80Q309.71 75.37 305.24 77.34Q300.77 79.22 295.14 79.22ZM283.16 50.79L305.24 50.79Q304.88 46.50 302.02 43.82Q299.25 41.05 294.34 41.05Q285.04 41.05 283.16 50.79ZM322.40 78.50L322.40 33.45L333.40 33.45L333.40 40.42Q335.18 36.76 338.85 34.79Q342.60 32.73 347.43 32.73Q352.53 32.73 356.28 35.06Q360.03 37.29 362.09 41.32Q364.15 45.34 364.15 50.61L364.15 78.50L353.24 78.50L353.24 52.94Q353.24 48.29 350.56 45.43Q347.97 42.48 343.77 42.48Q339.21 42.48 336.26 45.70Q333.40 48.91 333.40 53.92L333.40 78.50L322.40 78.50ZM392.84 78.50Q385.51 78.50 381.04 74.39Q376.57 70.28 376.57 62.77L376.57 42.66L367.72 42.66L367.72 33.45L376.57 33.45L376.57 19.86L387.56 19.86L387.56 33.45L400.08 33.45L400.08 42.66L387.56 42.66L387.56 62.32Q387.56 65.72 389.26 67.51Q391.05 69.20 394.09 69.20L400.08 69.20L400.08 78.50L392.84 78.50ZM405.35 78.50L405.35 33.45L416.35 33.45L416.35 78.50L405.35 78.50ZM404.99 14.14L416.79 14.14L416.79 26.39L404.99 26.39L404.99 14.14ZM445.22 79.22Q438.16 79.22 432.97 76.09Q427.88 72.96 425.11 67.68Q422.34 62.41 422.34 55.97Q422.34 49.54 425.11 44.27Q427.88 38.99 432.97 35.86Q438.16 32.73 445.22 32.73Q450.85 32.73 455.50 34.88Q460.23 37.03 463.27 40.87Q466.31 44.71 466.76 49.90L455.77 49.90Q455.23 46.50 452.28 44.35Q449.42 42.21 445.49 42.21Q439.77 42.21 436.73 46.14Q433.69 50.08 433.69 55.97Q433.69 61.87 436.73 65.81Q439.85 69.74 445.58 69.74Q449.51 69.74 452.28 67.68Q455.05 65.63 455.94 62.32L466.94 62.32Q466.31 67.24 463.27 71.08Q460.32 74.84 455.68 77.07Q451.03 79.22 445.22 79.22ZM488.21 79.22Q479.81 79.22 474.98 75.10Q470.16 70.90 469.62 63.57L479.27 63.57Q479.63 66.88 481.96 68.85Q484.37 70.72 488.21 70.72Q491.61 70.72 493.66 69.29Q495.72 67.86 495.72 65.36Q495.72 62.95 493.93 61.87Q492.15 60.71 489.28 60.27Q486.51 59.73 483.30 59.19Q480.08 58.57 477.22 57.32Q474.45 56.06 472.66 53.56Q470.87 50.97 470.87 46.41Q470.87 42.30 472.93 39.26Q475.07 36.22 478.74 34.52Q482.40 32.73 487.05 32.73Q495.27 32.73 500.01 36.67Q504.75 40.51 505.11 47.13L495.45 47.13Q495.09 44.27 492.86 42.57Q490.63 40.78 487.32 40.78Q484.46 40.78 482.40 42.12Q480.44 43.37 480.44 45.96Q480.44 47.93 481.69 49.00Q483.03 49.99 485.17 50.52Q487.32 50.97 489.91 51.33Q492.59 51.77 495.27 52.40Q498.04 52.94 500.37 54.28Q502.69 55.53 504.12 58.03Q505.55 60.44 505.55 64.56Q505.55 71.44 500.82 75.37Q496.17 79.22 488.21 79.22Z';

/**
 * The canonical Orgentics logo (exported as `KortixLogo` for import compatibility).
 * Renders in `currentColor` so it follows the surrounding text color
 * (`text-foreground` in app surfaces).
 *
 * Organization branding: when the active account carries its own marks
 * (`useUiBrand()`, which apps/web feeds from `useBranding()` — Enterprise
 * `branding` entitlement), the matching slot
 * renders that image instead: `brandmark` → `logo_url` (falling back to
 * `icon_url` so a square-only brand still replaces the wordmark), `icon` →
 * `icon_url`. Same box, same `size` semantics, so no call site changes.
 * A dark-scheme variant (`*_dark_url`), when set, is rendered as a second
 * `<img>` toggled by the theme class (`dark:` — the app theme is class-based,
 * `next-themes attribute="class"`), so the swap is hydration-safe and needs
 * no JS. Outside the provider — and for every unbranded account — this is
 * Orgentics, which renders in `currentColor` and needs no variant.
 *
 * `@/components/sidebar/kortix-logo` re-exports this under its legacy
 * `symbol`/`logomark` variant names — new code should import from here.
 */
export function KortixLogo({
  size = 24,
  variant = 'brandmark',
  className,
  style,
  ...props
}: KortixLogoProps) {
  const branding = useUiBrand();
  // Light is the base; dark is an optional override. A square-only brand
  // stands in for the wordmark, per scheme: a dark icon is a better dark
  // brandmark than a light logo.
  const lightSrc =
    variant === 'icon' ? branding?.icon_url : (branding?.logo_url ?? branding?.icon_url);
  const darkSrc =
    variant === 'icon'
      ? branding?.icon_dark_url
      : (branding?.logo_dark_url ?? branding?.icon_dark_url);

  if (lightSrc) {
    const alt = branding?.app_name ?? 'Orgentics';
    const imgStyle =
      variant === 'icon'
        ? { width: `${size}px`, height: `${size}px`, ...style }
        : { height: `${size}px`, width: 'auto', maxWidth: `${size * 8}px`, ...style };
    const imgProps = props as ComponentPropsWithoutRef<'img'>;
    return (
      <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={lightSrc}
          alt={alt}
          draggable={false}
          className={cn('shrink-0 object-contain select-none', darkSrc && 'dark:hidden', className)}
          style={imgStyle}
          {...imgProps}
        />
        {darkSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={darkSrc}
            alt={alt}
            draggable={false}
            className={cn('hidden shrink-0 object-contain select-none dark:block', className)}
            style={imgStyle}
            {...imgProps}
          />
        ) : null}
      </>
    );
  }

  if (variant === 'icon') {
    return (
      <svg
        width="100"
        height="100"
        viewBox="0 0 100 100"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-label="Orgentics"
        className={cn('shrink-0', className)}
        style={{ width: `${size}px`, height: `${size}px`, ...style }}
        {...props}
      >
        <path d={ORGENTICS_SYMBOL_UPPER} fill="currentColor" />
        <path d={ORGENTICS_SYMBOL_LOWER} fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      width="506"
      height="100"
      viewBox="0 0 506 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="Orgentics"
      className={cn('shrink-0', className)}
      style={{ height: `${size}px`, width: 'auto', ...style }}
      {...props}
    >
      <path d={ORGENTICS_SYMBOL_UPPER} fill="currentColor" />
      <path d={ORGENTICS_SYMBOL_LOWER} fill="currentColor" />
      <path d={ORGENTICS_WORDMARK_PATH} fill="currentColor" />
    </svg>
  );
}
