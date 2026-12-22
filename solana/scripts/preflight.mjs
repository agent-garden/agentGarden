#!/usr/bin/env node
// Read-only. The deploy script supplies public addresses only.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { operatorConnection } from './operator-rpc.mjs';
import { checkFunding, checkInitialDeployment, deploymentSettings, verifyReleaseFiles } from './deployment-settings.mjs';

const [cluster, treasuryAddress, programAddress, payerAddress, uploadImage] = process.argv.slice(2);
if (!cluster || !treasuryAddress || !programAddress || !payerAddress) {
  throw new Error('Usage: preflight.mjs <cluster> <treasury> <program> <payer>');
}
const settings = deploymentSettings({ cluster, treasuryAddress, programAddress, payer: new PublicKey(payerAddress) });
await checkInitialDeployment(operatorConnection(settings.rpcUrl, settings.cluster), settings);
if (settings.cluster === 'mainnet-beta') {
  const check = fileURLToPath(new URL('./mainnet-check.mjs', import.meta.url));
  const quote = JSON.parse(execFileSync(process.execPath, [check, '--payer', payerAddress], { encoding: 'utf8' }));
  checkFunding(quote, settings);
  verifyReleaseFiles(uploadImage);
}
console.log(`First deployment checks passed on ${settings.cluster}. Payer and upgrade authority ${payerAddress}`);
console.log(`Treasury ${settings.treasury}, attestor ${settings.attestor}, cap ${settings.maxBudgetLamports} lamports`);
