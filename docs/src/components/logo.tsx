export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={className}>
      <rect
        x="3"
        y="11"
        width="17"
        height="17"
        rx="3"
        className="fill-confirmed-soft stroke-confirmed"
        strokeWidth="3"
      />
      <rect
        x="12"
        y="4"
        width="17"
        height="17"
        rx="3"
        className="fill-predicted-soft"
        fillOpacity="0.6"
      />
      <rect
        x="12"
        y="4"
        width="17"
        height="17"
        rx="3"
        fill="none"
        className="stroke-predicted"
        strokeWidth="3"
        strokeDasharray="10 5.713"
        strokeDashoffset="-8.356"
      />
    </svg>
  );
}
