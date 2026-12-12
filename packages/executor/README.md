# Prediction contracts on Arkade Executor

Use this package to keep a contract's funded VTXOs alive while your application
is offline. It registers a proof template from the contract's compiler artifact
and binds it to the SDK contract's constructor arguments.

The template calls the native signer’s `renew` covenant and preserves the
input's locking script, satoshis and assets in the replacement VTXO. It sends
public constructor parameters to Executor. It needs no wallet credentials.

```ts
import { CovenantRenewalExecutor, supportsCovenantRenewal } from "@arkade-prediction/executor";

const renewal = new CovenantRenewalExecutor({
    url: executorPublicUrl,
    registryUrl: executorAdminUrl,
});

if (supportsCovenantRenewal(artifact)) {
    const delegation = await renewal.ensure(artifact, contract, {
        beforeExpirySeconds: 3600,
    });
    console.log(delegation.id);
}
```

Use Executor v0.0.8 or later with a native Arkade signer. Pass the raw arkadec
artifact and the SDK contract instantiated from it in
single-operator-key mode. Encode time-based CSV constructor values as BIP68
sequences. The artifact needs a native `renew` leaf that requires a
register proof and preserves script, sats and assets. Choose a renewal window
within that covenant's allowed window and shorter than normal VTXO lifetime.
The operator must accept zero-fee renewals for these contracts.

Call `ensure` for newly funded addresses and periodically confirm live watches.
Executor stores the delegation independently of the app. A restarted app can
reattach to the same watch. Verify a successful watch before treating a contract
as covered. Retry a request failure with backoff and check the executor again
before letting another worker attempt renewal. Conflicting and cancelled watches
require an operator decision. Keep the registry URL private.

## Expired orders

For native buy and sell offers, call `ensureOfferSettlement(artifact, contract)`
after the offer expires. The signer enforces the deadline and the maker's
receive script. Executor returns all remaining sats and assets there. An
existing renewal watch can finish its batch safely if one is in progress.
The settlement watch also follows later coins at the same address.
Use the indexer to confirm the payout after registration.

## Following a renewed output

`traceRenewals` follows a funded outpoint through successive batch commitments. Provide the full history for the original script, including spent outputs. The SDK REST indexer goes through all pages by default.

```ts
import { traceRenewals } from "@arkade-prediction/executor";

const { vtxos } = await indexer.getVtxos({ scripts: [script] });
const trace = traceRenewals(vtxos, { script, txid, vout });
if (trace) {
    console.log(trace.commitments, trace.coin.txid, trace.coin.vout);
}
```

The result contains the last indexed output and each renewal commitment in order. Missing rows return `undefined` so the caller can retry. A batch links inputs and outputs by commitment ID. When several inputs or leaves have identical scripts, values and assets, the index cannot distinguish them. The helper throws on ambiguity or a cycle.

Use the last output’s `arkTxId` to look up its spend and verify the actual payout separately. The demo does this in `claimReceipt` in [claimBox.ts](../../src/core/claimBox.ts).
