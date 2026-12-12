# Prediction spellbook

These Arkade Language libraries verify signed price data. The prediction market contracts use them for their price-based resolution paths. Compile with Arkade compiler 0.2.0 and commit the resulting artifacts before funding a contract.

| Spell | What it verifies |
|---|---|
| `RedStone.requireQuorum` | One feed and exact millisecond round. A majority of five pinned signer slots must report prices on the selected side of a threshold. Pass distinct signer keys, and use empty signatures for absent slots. Reports use 32-byte big-endian values, six-byte big-endian timestamps, and 0x10 ECDSA keys. |
| `PythPro.price` | A 28-byte Pyth Pro EVM payload with one feed and one price, signed by the pinned 0x10 ECDSA key at the exact microsecond timestamp. Returns the positive price as an integer. |

Pin the keys and feed identity in your constructor. Your contract defines when a report can be used and which outputs the spend may create.

```arkade
import { RedStone } from "@arkade-prediction/spellbook/lib/redstone.ark";
```

In Node, add the spell's source to the SDK compiler input.

```ts
import { compile } from "@arkade-os/sdk/compiler";
import { RedStone } from "@arkade-prediction/spellbook";

const { artifact } = await compile(
    { entry, files: { [entry]: source, ...RedStone.files } },
    { singleOperatorKey: true },
);
```

For the CLI, install the package and run `arkadec --include-path node_modules contract.ark`. The library sources can also be supplied directly to the browser compiler.
