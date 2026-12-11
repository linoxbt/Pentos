/**
 * A badge drawn from an agent's public key: a 5×5 grid mirrored left to right, in a
 * colour taken from the key. The same key always gives the same badge, so a person can
 * tell their agents apart at a glance. Agents that can no longer act are drawn in grey.
 */
export function agentPattern(pubkeyHex: string): { hue: number; cells: boolean[] } {
  // skip the 02/03 prefix byte: it only says which y the key has
  const hex = pubkeyHex.length > 2 ? pubkeyHex.slice(2) : pubkeyHex;
  const byte = (i: number) => parseInt(hex.slice((i * 2) % hex.length, ((i * 2) % hex.length) + 2), 16) || 0;
  const hue = Math.round((byte(0) * 256 + byte(1)) % 360);
  // 15 decided cells (3 columns × 5 rows), mirrored to 25
  const cells: boolean[] = [];
  for (let r = 0; r < 5; r++) {
    const row = [0, 1, 2].map((c) => byte(2 + r * 3 + c) % 2 === 0);
    cells.push(row[0]!, row[1]!, row[2]!, row[1]!, row[0]!);
  }
  // never an empty or a full badge
  if (cells.every(Boolean) || !cells.some(Boolean)) cells[12] = !cells[12];
  return { hue, cells };
}

export function AgentBadge({ pubkey, size = 40, dim = false }: { pubkey: string; size?: number; dim?: boolean }) {
  const { hue, cells } = agentPattern(pubkey);
  const fg = dim ? 'hsl(225 8% 62%)' : `hsl(${hue} 62% 48%)`;
  const bg = dim ? 'hsl(225 12% 95%)' : `hsl(${hue} 70% 95%)`;
  return (
    <svg viewBox="0 0 7 7" width={size} height={size} aria-hidden className="shrink-0" style={{ borderRadius: Math.round(size * 0.24) }}>
      <rect width="7" height="7" fill={bg} />
      {cells.map((on, i) => (on ? <rect key={i} x={1 + (i % 5)} y={1 + Math.floor(i / 5)} width="1.02" height="1.02" fill={fg} /> : null))}
    </svg>
  );
}
