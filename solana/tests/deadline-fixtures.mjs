// Two older jobs at local validator genesis. No clock shortcuts in the program.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';

const dir = process.argv[2];
const idl = JSON.parse(readFileSync(new URL('../target/idl/agent_garden_escrow.json', import.meta.url)));
const program = new PublicKey(idl.address);
const poster = new PublicKey(process.argv[3]);
const worker = Keypair.generate().publicKey;
mkdirSync(dir);
for (const [label, status] of [['late-review', 2], ['late-dispute', 5]]) {
  const seed = createHash('sha256').update(label).digest();
  const [address, bump] = PublicKey.findProgramAddressSync([Buffer.from('job'), poster.toBuffer(), seed], program);
  const data = Buffer.alloc(182);
  data.set(idl.accounts.find(a => a.name === 'JobEscrow').discriminator);
  data.set(poster.toBytes(), 8);
  data.set(worker.toBytes(), 40);
  data.set(seed, 72);
  data.writeBigUInt64LE(100_000_000n, 104);
  data.writeUInt16LE(1500, 112);
  data.writeBigInt64LE(86400n, 114);
  const start = BigInt(Math.floor(Date.now() / 1000) - 16 * 86400);
  data.writeBigInt64LE(start, 122);
  data.writeBigInt64LE(start + (status === 5 ? 3n : 1n), 130);
  data.writeBigInt64LE(start + 2n, 138);
  data[148] = status;
  data.set(createHash('sha256').update(label + '-work').digest(), 149);
  data[181] = bump;
  writeFileSync(join(dir, label + '.json'), JSON.stringify({
    pubkey: address.toBase58(),
    account: { owner: program.toBase58(), lamports: 103_000_000, data: [data.toString('base64'), 'base64'],
      executable: false, rentEpoch: 0, space: data.length },
  }));
}
