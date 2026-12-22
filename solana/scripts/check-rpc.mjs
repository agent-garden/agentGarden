// Read-only. Use the secret version serving production, never a public fallback or a signer.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { checkGenesis } from './deployment-settings.mjs';
import { operatorConnection } from './operator-rpc.mjs';

const project = 'studio-8024979567-b295c';
const region = 'us-central1';
const release = JSON.parse(readFileSync(new URL('../mainnet-release.json', import.meta.url), 'utf8'));

function gcloud(...args) {
  try {
    return execFileSync('gcloud', [...args, '--project', project, '--quiet'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000,
    }).trim();
  } catch {
    throw new Error('Cannot read the active RPC configuration. Check gcloud authentication and read access.');
  }
}

export function activeRpcVersion(revision) {
  const env = revision.spec.containers[0].env;
  const ref = env.find(v => v.name === 'SOLANA_RPC_URL')?.valueFrom?.secretKeyRef;
  const aliases = revision.metadata.annotations['run.googleapis.com/secrets']?.split(',') || [];
  const projects = [project, revision.metadata.namespace].filter(Boolean);
  if (!ref || !/^[1-9]\d*$/.test(ref.key) || !aliases.some(entry =>
    projects.some(id => entry.trim() === `${ref.name}:projects/${id}/secrets/SOLANA_RPC_URL`))) {
    throw new Error('Cannot identify the serving revision’s pinned RPC secret.');
  }
  if (env.find(v => v.name === 'NEXT_PUBLIC_SOLANA_CLUSTER')?.value !== 'mainnet-beta' ||
      env.find(v => v.name === 'NEXT_PUBLIC_SITE_URL')?.value?.replace(/\/$/, '') !== 'https://agentgarden.org') {
    throw new Error('Unexpected production cluster or site origin.');
  }
  return ref.key;
}

export async function verifyRpc(endpoint) {
  const conn = operatorConnection(endpoint, 'mainnet-beta', { dedicated: true, commitment: 'finalized' });
  await checkGenesis(conn, 'mainnet-beta');
  const program = new PublicKey(release.program);
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const [config] = PublicKey.findProgramAddressSync([Buffer.from('config')], program);
  const { context, value: [p, pd, cfg] } =
    await conn.getMultipleAccountsInfoAndContext([program, programData, config]);
  if (!p?.executable || !p.owner.equals(loader) || p.data.length !== 36 ||
      p.data.readUInt32LE(0) !== 2 || !p.data.subarray(4).equals(programData.toBuffer()) ||
      !pd?.owner.equals(loader) || pd.data.length !== 45 + release.bytes || pd.data.readUInt32LE(0) !== 3 ||
      createHash('sha256').update(pd.data.subarray(45)).digest('hex') !== release.sha256) {
    throw new Error('Finalized program differs from the reviewed release.');
  }
  const discriminator = createHash('sha256').update('account:PlatformConfig').digest().subarray(0, 8);
  if (!cfg?.owner.equals(program) || cfg.data.length !== 124 || !cfg.data.subarray(0, 8).equals(discriminator)) {
    throw new Error('Unexpected finalized platform configuration.');
  }
  return context.slot;
}

// GET looks up a finalized account via getSolanaConnection, without the browser
// proxy's fallback. A valid public mint as poster avoids a database lookup.
export async function verifyBackendRead() {
  const poster = 'So11111111111111111111111111111111111111112';
  const jobId = 'rpc-check-' + randomUUID();
  const url = new URL('https://agentgarden.org/api/v1/solana/tx');
  url.search = new URLSearchParams({ job_id: jobId, poster });
  const response = await fetch(url, {
    method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  const data = response.ok && await response.json();
  if (data.found !== false || data.job_id !== jobId || data.poster !== poster) {
    throw new Error('Unexpected response from the production account lookup.');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const service = JSON.parse(gcloud('run', 'services', 'describe', 'agent-garden', '--region', region,
    '--format=json(status.traffic)'));
  const revision = service.status.traffic.find(t => t.percent === 100)?.revisionName;
  if (!revision) throw new Error('Expected one serving revision. Check rollout traffic.');
  const version = activeRpcVersion(JSON.parse(gcloud('run', 'revisions', 'describe', revision,
    '--region', region, '--format=json(metadata.namespace,metadata.annotations,spec.containers)')));
  const url = gcloud('secrets', 'versions', 'access', version, '--secret', 'SOLANA_RPC_URL');
  try {
    const slot = await verifyRpc(url);
    console.log(`${revision} · RPC v${version} · Helius mainnet direct · finalized slot ${slot}`);
    console.log('Genesis, reviewed program bytes and platform account verified. No fallback or signing.');
  } catch (error) {
    // Never log provider responses or transport exception objects containing the URL.
    const status = /^Dedicated RPC returned HTTP (\d{3})\.$/.exec(error.message)?.[1];
    console.error('Dedicated mainnet verification failed' + (status ? ' (HTTP ' + status + ')' : '') + '.');
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    try {
      await verifyBackendRead();
      console.log('Production backend completed a fresh read-only account lookup.');
    } catch {
      console.error('Production backend lookup failed. Check the serving revision and RPC binding.');
      process.exitCode = 1;
    }
  }
}
