export function NoChainBanner() {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" data-testid="no-chain">
      Not connected to a chain yet: the ME testnet deployment is pending. Pentos (Mode B), payments, reports and the kill switch need it. The
      policy this service will enforce is published at <span className="font-mono">/.well-known/pentos.json</span>, and a recorded devnet run
      can be replayed on <span className="font-mono">/live</span>.
    </div>
  );
}
