/**
 * Generates a secp256k1 key for the attestor (spec 9) or a gateway operator.
 *
 *   pnpm keygen
 *
 * Put the private key ONLY in Railway variables (ATTESTOR_PRIVATE_KEY).
 * Put the pubkey (base64) into the contract's attestor_pubkey at instantiate,
 * or rotate later with UpdateConfig. Never commit the private key.
 */
import { generateKey } from '@pentos/shared';

const { privateKeyHex, pubkeyHex } = generateKey();
const pubkeyB64 = Buffer.from(pubkeyHex, 'hex').toString('base64');

console.log(
  JSON.stringify(
    {
      private_key_hex: privateKeyHex,
      pubkey_hex: pubkeyHex,
      pubkey_base64: pubkeyB64,
      note: 'Store private_key_hex only in your secret store. pubkey_base64 goes into InstantiateMsg.attestor_pubkey.',
    },
    null,
    2,
  ),
);
