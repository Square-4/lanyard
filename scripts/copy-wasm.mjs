// Copies the release WASMs that `stellar contract build` produced into
// deployments/wasm/, which the demo uploads. Prints their sha256 so anyone can
// compare a local build with the hashes recorded in deployments/testnet.json.
import { copyFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.env.CARGO_TARGET_DIR ?? path.join(root, 'target');
const out = path.join(root, 'deployments', 'wasm');
mkdirSync(out, { recursive: true });
for (const name of ['lanyard_badge.wasm', 'lanyard_passkey.wasm', 'lanyard_team_account.wasm']) {
  const src = path.join(target, 'wasm32v1-none', 'release', name);
  if (!existsSync(src)) {
    console.error(`missing ${src}: run \`stellar contract build\` first`);
    process.exit(1);
  }
  copyFileSync(src, path.join(out, name));
  const h = createHash('sha256').update(readFileSync(src)).digest('hex');
  console.log(`${name}  sha256 ${h}`);
}
