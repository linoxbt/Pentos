/** Pentos mark: five agents (dots) held by one ring (the human). */
export function PentosMark({ className = 'h-6 w-6' }: { className?: string }) {
  const pts = Array.from({ length: 5 }, (_, i) => {
    const a = (-90 + i * 72) * (Math.PI / 180);
    return [12 + 7.2 * Math.cos(a), 12 + 7.2 * Math.sin(a)] as const;
  });
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <circle cx="12" cy="12" r="10.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      {pts.map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r="1.9" fill="currentColor" />
      ))}
      <circle cx="12" cy="12" r="2.4" fill="currentColor" opacity="0.35" />
    </svg>
  );
}
