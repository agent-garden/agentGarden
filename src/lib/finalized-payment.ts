import 'server-only';
import { ComputeBudgetProgram, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { getSolanaCluster } from '@/lib/solana';
import { getSolanaCaip2Network, isValidSolanaTxSignature } from '@/lib/x402';

export class ProofError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export async function finalizedPayment(connection: Connection, signature: string) {
  if (!isValidSolanaTxSignature(signature) || bs58.decode(signature).length !== 64) {
    throw new ProofError('A valid Solana transaction signature is required.', 400);
  }
  const cluster = getSolanaCluster();
  const genesis = await connection.getGenesisHash();
  if (cluster !== 'localnet' && getSolanaCaip2Network(cluster) !== 'solana:' + genesis.slice(0, 32)) {
    throw new ProofError('Solana RPC network mismatch.', 503);
  }
  const result = await connection.getTransaction(signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  if (!result) throw new ProofError('Waiting for finality. Retry using the same signature.');
  const { transaction, meta, slot, blockTime } = result;
  if (transaction.signatures[0] !== signature || meta?.err !== null || !blockTime) {
    throw new ProofError('Failed or incomplete Solana transaction.');
  }
  const message = transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
  function key(index: number) {
    const account = keys.get(index);
    if (!account) throw new ProofError('Invalid account index.');
    return account.toBase58();
  }
  const instructions = message.compiledInstructions.map((ix, index) => ({
    index,
    program: key(ix.programIdIndex),
    accounts: Array.from(ix.accountKeyIndexes, key),
    signers: Array.from(ix.accountKeyIndexes, i => message.isAccountSigner(i)),
    data: Buffer.from(ix.data),
  })).filter(ix => ix.program !== ComputeBudgetProgram.programId.toBase58());

  // Exclude the network fee from the fee payer's change in balance.
  const addresses = Array.from({ length: keys.length }, (_, index) => key(index));
  const { preBalances, postBalances, fee: networkFee } = meta;
  function balance(address: string) {
    const i = addresses.indexOf(address);
    const before = preBalances[i];
    const after = postBalances[i];
    const fee = i === 0 ? networkFee : 0;
    if (![before, after, fee].every(Number.isSafeInteger)) throw new ProofError('Incomplete balance metadata.');
    return { before, after, change: after - before + fee };
  }
  return { signature, genesis, slot, blockTime, instructions, balance, logs: meta.logMessages };
}

export type FinalizedPayment = Awaited<ReturnType<typeof finalizedPayment>>;
