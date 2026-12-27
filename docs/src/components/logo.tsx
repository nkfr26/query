export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={className}>
      <rect
        x="2.5"
        y="11.5"
        width="18"
        height="18"
        rx="3"
        className="fill-confirmed-soft stroke-confirmed"
        strokeWidth="3"
      />
      <rect
        x="11.5"
        y="2.5"
        width="18"
        height="18"
        rx="3"
        className="fill-predicted-soft"
        fillOpacity="0.6"
      />
      <rect
        x="11.5"
        y="2.5"
        width="18"
        height="18"
        rx="3"
        fill="none"
        className="stroke-predicted"
        strokeWidth="3"
        strokeDasharray="11 5.713"
        strokeDashoffset="-8.856"
      />
    </svg>
  );
}
