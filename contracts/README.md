# Compile prediction covenants

Run `pnpm contracts:build` after editing `contracts/src/*.ark` or the [price spells](../packages/spellbook/README.md). `pnpm contracts:check` recompiles all ten current artifacts and both ZK fixtures with Arkade compiler 0.2.0 and SDK 0.5.22. It compares all artifact fields except the build timestamp. Pass `--diagnostics` to print the compiler's diagnostics.

Current programs use single-operator-key signing. They use `requireRenewal()` for transfers that preserve script, value, and assets through a batch swap in the compiler's default renewal window. Vault renewals also enforce zero YES and NO supply change. The VTXO expiry comes from the operator.

For owner exit leaves the current constructor's `exit` is a BIP68 sequence. The application converts its configured seconds before building the contract or submitting its constructor arguments to the Executor.

Keep the [funded covenant snapshots](legacy/README.md) unchanged when recompiling. A compiler, signing-mode, ABI, or covenant change can derive a different Taproot address from the same market terms.
