# Working on Lanyard

Shared accounts on Stellar that list people's badges instead of their keys, so someone leaving or losing a phone is one change. [README.md](README.md) explains the design, the security model and the known limits.

## Run it

Node 22.12 or newer. No environment variables, accounts or keys are needed: everything runs on Testnet with keys made on the spot. (`npm run check` reads mainnet and signs nothing.)

```bash
npm ci
npm run demo          # the demo: a fresh org on Testnet, step by step. Exits non-zero if any step ends differently than expected
npm run web           # the page, at http://localhost:5173
npm run check -- G…   # which shared accounts on mainnet accept this key (read only)
```

Live page: https://square-4.github.io/lanyard/

## Check it

```bash
npm run typecheck
npm test                              # SDK unit tests, no network
npm run test:phone                    # the page in two real browsers, on Testnet (needs Edge or Chrome)
cargo test --workspace                # contract tests, against the WASMs in deployments/wasm
cargo clippy --workspace --all-targets -- -D warnings
```

## Things to know

- Contracts are built with `stellar contract build` (stellar-cli 30.x), not plain `cargo build`. Then run `node scripts/copy-wasm.mjs`: the tests, the CLI and the page all use the copies in `deployments/wasm`.
- Any change to a contract, even to a doc comment on a public function, changes its code hash. Accounts pin the badge's hash, so a new badge build only works with new accounts.
- `sdk/` runs in Node and in the browser: no Node APIs and no DOM in there.
- `deployments/testnet.json` is the published reference run. `npm run demo` never touches it; `npm run demo -- --publish` replaces it.
- `.secrets/` holds throwaway Testnet keys. It is gitignored and stays that way.
