import { TimelineSteps } from "./MarketTimeline.js";
import { sats } from "./format.js";
import type { PayoutProjection } from "./payoutProjection.js";

export function PayoutProgress({ estimate, paid = false }: { estimate?: PayoutProjection; paid?: boolean }) {
    const waiting = estimate?.expected === null;
    return (
        <div className="payout-progress" data-paid={paid}>
            <TimelineSteps kind="payout" labels={["Shares", "Result", paid ? "Paid" : "Payout"]} active={waiting ? 1 : 2} />
            {estimate && (
                <div className="payout-forecast" key={waiting ? "estimate" : "result"}>
                    <p>{waiting ? "Waiting for result" : "Payout pending"}</p>
                    <p>{waiting ? "Up to " : "Expected "}<strong>{sats(estimate.expected ?? estimate.maximum)}</strong></p>
                    <p>Includes {sats(estimate.deposit)} deposit</p>
                </div>
            )}
        </div>
    );
}
