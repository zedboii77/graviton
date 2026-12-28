/**
 * Graviton mark (Spacetime Well): a circular aperture containing a levitating
 * graviton core above a curved spacetime horizon dipping beneath its mass.
 * The aperture & horizon follow `currentColor`; the core uses the theme's attention color.
 */
export function Logo({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="32" cy="32" r="22" stroke="currentColor" strokeWidth="4.8" />
      <path
        d="M11.32 29.57 C17.21 29.15 22.19 32.26 26.45 35.89 C27.88 37.11 29.90 39.30 32.00 39.30 C34.10 39.30 36.12 37.11 37.55 35.89 C41.81 32.26 46.79 29.15 52.68 29.57 L52.92 33.16 C49.24 33.41 45.98 34.91 43.19 37.26 C39.94 40.02 36.69 44.30 32.00 44.30 C27.31 44.30 24.06 40.02 20.81 37.26 C18.02 34.91 14.76 33.41 11.08 33.16Z"
        fill="currentColor"
      />
      <circle cx="32" cy="22.8" r="6.8" fill="var(--attention, #ec7a40)" />
    </svg>
  );
}
