/**
 * Graviton mark: an open chamber with a ball resting at the bottom.
 * The ring follows `currentColor`; the ball uses the theme accent.
 */
export function Logo({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M10.5 5.3A12.5 12.5 0 1 0 21.5 5.3"
        stroke="currentColor"
        strokeWidth="2.75"
        strokeLinecap="round"
      />
      <circle cx="16" cy="21.25" r="4.75" fill="var(--accent, #da7c47)" />
    </svg>
  );
}
