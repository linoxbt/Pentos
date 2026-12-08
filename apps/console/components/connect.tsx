'use client';
import { useState, type ReactNode } from 'react';
import { config } from '@/lib/config';
import { useWallet } from '@/lib/wallet';
import { Button, Card, ErrorLine, Field, inputCls } from './ui';

export function ConnectPanel() {
  const w = useWallet();
  const [mnemonic, setMnemonic] = useState('');
  return (
    <Card title="Connect">
      <div className="space-y-3">
        <p className="text-sm text-neutral-400">
          Connect the wallet that holds your ME ID. In the ME Pass browser that is the ME Pass wallet; in Keplr, import the ME Pass mnemonic.
        </p>
        {w.providers.map((p) => (
          <Button key={p.id + p.name} className="w-full" busy={w.connecting} onClick={() => void w.connect(p)}>
            Connect {p.name}
          </Button>
        ))}
        {w.providers.length === 0 && (
          <p className="text-sm text-neutral-500">
            No wallet found. Open this page in the ME Pass browser, or install{' '}
            <a className="underline" href="https://www.keplr.app/get" target="_blank" rel="noreferrer">
              Keplr
            </a>
            .
          </p>
        )}
        {config.devSigner && (
          <details className="rounded-xl border border-amber-500/30 p-3" open={w.providers.length === 0}>
            <summary className="cursor-pointer text-sm text-amber-300">Devnet mnemonic signer</summary>
            <div className="mt-3 space-y-2">
              <Field label="Mnemonic" hint="Throwaway devnet keys only. Kept in memory, never stored.">
                <textarea
                  className={`${inputCls} min-h-20 py-2 font-mono text-sm`}
                  value={mnemonic}
                  onChange={(e) => setMnemonic(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  name="dev-mnemonic"
                />
              </Field>
              <Button variant="ghost" className="w-full" busy={w.connecting} disabled={mnemonic.trim().split(/\s+/).length < 12} onClick={() => void w.connectDev(mnemonic)}>
                Use mnemonic
              </Button>
            </div>
          </details>
        )}
        <ErrorLine error={w.error} />
      </div>
    </Card>
  );
}

/** Children render only with a connected wallet. */
export function RequireWallet({ children }: { children: ReactNode }) {
  const { address } = useWallet();
  if (!address) return <ConnectPanel />;
  return <>{children}</>;
}
