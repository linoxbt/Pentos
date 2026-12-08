export function NoChainBanner() {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800" data-testid="no-chain">
      Not connected to a chain yet. Mode A (per API key) works; Pentos (Mode B), payments, reports and the kill switch
      need the ME testnet deployment, which is pending. Recorded devnet runs are in the README.
    </div>
  );
}
