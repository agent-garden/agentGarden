// Shared by the read-only preflight and the initializer. No secret keys or sends.
import { lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clusterApiUrl, PublicKey, SystemProgram } from '@solana/web3.js';

const GENESIS = {
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
};

export const mainnetDirectory = join(homedir(), '.config', 'agent-garden', 'mainnet');
const reviewed = JSON.parse(readFileSync(new URL('../mainnet-release.json', import.meta.url), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Pin both outputs independently of the build and the cost estimate. The build
// cannot authorize a new binary merely by generating a new quote.
export function checkRelease(binary, idl, release = reviewed) {
  if (binary.length !== release.bytes || digest(binary) !== release.sha256 ||
      digest(idl) !== release.idlSha256 || JSON.parse(idl).address !== release.program) {
    throw new Error('Binary or IDL differs from the reviewed mainnet release.');
  }
}

export function verifyReleaseFiles(binaryPath = new URL('../target/deploy/agent_garden_escrow.so', import.meta.url)) {
  checkRelease(readFileSync(binaryPath),
    readFileSync(new URL('../target/idl/agent_garden_escrow.json', import.meta.url)));
}

export function defaultSigner(cluster) {
  return cluster === 'mainnet-beta' ? join(mainnetDirectory, 'deployer-keypair.json')
    : join(homedir(), '.config', 'solana', 'id.json');
}

// The public address book lives with the operator, outside the repository.
export function mainnetAddresses(dir = mainnetDirectory) {
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o077)) {
    throw new Error('The mainnet key folder must be a private directory owned by this user.');
  }
  for (const name of ['addresses.json', 'deployer-keypair.json', 'program-keypair.json']) {
    const file = lstatSync(join(dir, name));
    if (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 || (file.mode & 0o077)) {
      throw new Error(`Check ownership and private file permissions on ${name}.`);
    }
  }
  return JSON.parse(readFileSync(join(dir, 'addresses.json'), 'utf8'));
}

export function parseCap(value = '2') {
  // 0 explicitly disables the limit. Never round a tiny nonzero cap down to it.
  if (!/^\d{1,11}(?:\.\d{1,9})?$/.test(value)) {
    throw new Error('MAX_BUDGET_SOL must be a nonnegative decimal with at most 9 fractional digits.');
  }
  const [whole, fraction = ''] = value.split('.');
  const lamports = BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'));
  if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('MAX_BUDGET_SOL exceeds the supported range.');
  return lamports;
}

export function checkRpcUrl(rpcUrl, cluster) {
  if (cluster !== 'localnet' && !Object.hasOwn(GENESIS, cluster)) throw new Error('Unsupported Solana cluster.');
  if (!URL.canParse(rpcUrl)) throw new Error('Invalid Solana RPC URL.');
  const url = new URL(rpcUrl);
  if (cluster === 'localnet' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Use a loopback RPC for localnet.');
  }
  if (cluster === 'mainnet-beta' && url.protocol !== 'https:') throw new Error('Use HTTPS for mainnet.');
  return url;
}

export function deploymentSettings({ cluster, treasuryAddress, programAddress, payer }, env = process.env,
  idl = JSON.parse(readFileSync(new URL('../target/idl/agent_garden_escrow.json', import.meta.url), 'utf8')),
  readAddresses = mainnetAddresses) {
  if (!cluster && env.NEXT_PUBLIC_SOLANA_CLUSTER === 'mainnet-beta') {
    throw new Error('Pass mainnet-beta explicitly to select mainnet.');
  }
  cluster ||= env.NEXT_PUBLIC_SOLANA_CLUSTER || 'devnet';
  if (cluster !== 'localnet' && !Object.hasOwn(GENESIS, cluster)) throw new Error('Unsupported Solana cluster.');
  const mainnet = cluster === 'mainnet-beta';
  const rpcUrl = env.SOLANA_RPC_URL || env.NEXT_PUBLIC_SOLANA_RPC_URL ||
    (cluster === 'localnet' ? 'http://127.0.0.1:8899' : clusterApiUrl(cluster));
  checkRpcUrl(rpcUrl, cluster);

  const programId = new PublicKey(idl.address);
  if ((programAddress && programAddress !== idl.address) ||
      (env.NEXT_PUBLIC_SOLANA_PROGRAM_ID && env.NEXT_PUBLIC_SOLANA_PROGRAM_ID !== idl.address)) {
    throw new Error('Escrow program address differs from the compiled IDL.');
  }
  if (mainnet && !treasuryAddress) throw new Error('Pass the intended mainnet treasury address explicitly.');
  if (mainnet && env.NEXT_PUBLIC_SOLANA_TREASURY && env.NEXT_PUBLIC_SOLANA_TREASURY !== treasuryAddress) {
    throw new Error('Mainnet treasury differs from NEXT_PUBLIC_SOLANA_TREASURY.');
  }
  const treasury = new PublicKey(treasuryAddress || env.NEXT_PUBLIC_SOLANA_TREASURY || payer);
  const [configPda] = PublicKey.findProgramAddressSync([Buffer.from('config')], programId);
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], loader);
  const reserved = [programId, configPda, programData, PublicKey.default];
  if (reserved.some(key => key.equals(payer) || key.equals(treasury))) {
    throw new Error('Check the deployment wallet and treasury addresses.');
  }
  if (mainnet && payer.equals(treasury)) throw new Error('Keep the mainnet payer separate from the treasury.');
  const pinned = mainnet ? readAddresses() : null;
  const claimSigner = env.ATTESTOR_PUBKEY ?? pinned?.attestor;
  if (!claimSigner) throw new Error('Set ATTESTOR_PUBKEY before deployment.');
  const attestor = new PublicKey(claimSigner);
  if (!PublicKey.isOnCurve(attestor.toBytes()) ||
      [...reserved, payer, treasury].some(key => key.equals(attestor))) {
    throw new Error('ATTESTOR_PUBKEY must be a separate, signable wallet address.');
  }
  if (mainnet && (pinned?.payer !== payer.toBase58() || pinned.program !== programId.toBase58() ||
      pinned.treasury !== treasury.toBase58() || pinned.attestor !== attestor.toBase58())) {
    throw new Error('Mainnet addresses differ from the local deployment wallet, program, treasury or attestor.');
  }
  const maxBudgetLamports = parseCap(env.MAX_BUDGET_SOL);
  if (mainnet && maxBudgetLamports !== BigInt(reviewed.maxBudgetLamports)) {
    throw new Error('MAX_BUDGET_SOL differs from the reviewed mainnet cap.');
  }
  return { cluster, rpcUrl, payer, programId, treasury, attestor, configPda, programData, maxBudgetLamports };
}

export async function checkGenesis(connection, cluster) {
  const hash = await connection.getGenesisHash();
  const valid = cluster === 'localnet' ? !Object.values(GENESIS).includes(hash) : hash === GENESIS[cluster];
  if (!valid) throw new Error('RPC genesis hash does not match the selected cluster.');
}

export async function checkNetwork(connection, { cluster, treasury }) {
  await checkGenesis(connection, cluster);
  if (cluster === 'mainnet-beta') {
    // The smallest job may pay a fee below the minimum for opening a new wallet.
    const account = await connection.getAccountInfo(treasury);
    if (!account || !account.owner.equals(SystemProgram.programId) || account.executable || account.data.length ||
        account.lamports < await connection.getMinimumBalanceForRentExemption(0)) {
      throw new Error('Mainnet treasury must already be a funded SOL wallet.');
    }
  }
}

export async function checkInitialDeployment(connection, settings) {
  await checkNetwork(connection, settings);
  const accounts = await connection.getMultipleAccountsInfo([settings.programId, settings.programData, settings.configPda]);
  if (accounts.length !== 3 || accounts.some(account => account !== null)) {
    throw new Error('Escrow already exists. Use a separate upgrade or initialization procedure.');
  }
}

export function checkFunding({ lamports, program, payer, sha256, bytes }, settings, release = reviewed) {
  if (sha256 !== release.sha256 || bytes !== release.bytes || program !== release.program) {
    throw new Error('The estimate does not match the reviewed mainnet release.');
  }
  if (payer !== settings.payer.toBase58() || program !== settings.programId.toBase58() ||
      !Number.isSafeInteger(lamports.estimatedStartingBalance) ||
      lamports.estimatedStartingBalance <= 0 || !Number.isSafeInteger(lamports.payerBalance) ||
      lamports.payerBalance < lamports.estimatedStartingBalance) {
    throw new Error('Check the mainnet estimate and available deployment wallet balance before spending.');
  }
}
