# Task 4: Online Payments with Webhooks and Refunds

[![Tests](https://github.com/Waseem2211-ul/Khelbaadi-Payments/actions/workflows/test.yml/badge.svg)](https://github.com/Waseem2211-ul/Khelbaadi-Payments/actions/workflows/test.yml)

A customer can reserve a turf, try a payment, find the booking and cancel it for a full refund. The front desk can look up the same receipt and issue an eligible refund. The app also compares a two-week pilot's transactions with the settlement file.

**Training sandbox only.** Khelbaadi Turfs and Kaudi Pay are fictional. Use made-up contact details. All amounts are simulated, and the app never asks for bank or card details.

## Try a booking

Use Node.js 22.13 or newer with its built-in SQLite support. There are no packages to install.

```sh
git clone https://github.com/Waseem2211-ul/Khelbaadi-Payments.git
cd Khelbaadi-Payments
npm run demo
```

If you downloaded the ZIP, open the extracted project folder and run `npm run demo`. The shop listens on port 3000 and the local Kaudi simulator on 4010. The demo clock starts on 17 December 2026 at 10 am IST.

1. Open [Vijay Nagar, pitch VN-C1 on 19 December](http://localhost:3000/?pitch=VN-C1&date=2026-12-19). Pick the 6 pm slot, enter a fictional name and test mobile number, then hold the slot.
2. Select **Pay** to create the order. Choose **Pay now** in the test checkout or **Cancel** to release the hold. **Simulate failure** lets you retry while the hold is active.
3. Save the `KB-` reference from the receipt. Select **See or cancel this booking** or open [Office refunds](http://localhost:3000/booking.html?mode=office) and enter that reference.
4. Use the same test number to confirm the cancellation. The office can refund the full amount once, up to and including exactly 24 hours before kickoff. A processed refund appears alongside the cancelled booking.

Stop the servers with Ctrl+C. The shop saves its SQLite file locally, while the simulator keeps orders in memory. For an independent fresh demo on Linux or macOS, run `KB_DB=:memory: npm run demo` and complete the flow in one session.

## Booking and refund receipts

These two sandbox screens show the same ₹1,600 booking before and after cancellation.

| Confirmed booking | Full refund processed |
| --- | --- |
| [![Confirmation showing the booking reference and amount](docs/screens/return-booked.png)](docs/screens/return-booked.png) | [![The same booking after its full refund](docs/screens/booking-cancelled.png)](docs/screens/booking-cancelled.png) |

## How a payment reaches the shop

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as Khelbaadi app
    participant K as Kaudi Pay sandbox
    C->>A: Hold a slot for 10 minutes
    C->>A: Pay
    A->>K: Create an order using the hold ID as receipt
    K-->>A: Order number and amount
    A-->>C: Show checkout with status started
    alt Cancel before paying
        C->>A: Cancel checkout
        A-->>C: Release the hold without a charge
    else Pay now
        C->>K: Submit the test payment
        alt Webhook arrives first
            K->>A: Signed payment event
            A->>A: Verify raw body, decide once and record event
            K-->>C: Send signed return link
            C->>A: Open return page
            A->>K: Check payment and order
            K-->>A: Payment details
            A->>A: Read saved decision
        else Browser returns first
            K-->>C: Send signed return link
            C->>A: Open return page
            A->>K: Verify payment after checking return signature
            K-->>A: Payment details
            A->>A: Decide once
            K->>A: Signed payment event
            A->>A: Verify and reuse the same decision
        end
        Note over A,K: Only a verified capture webhook marks the order paid
        alt Slot available and payment valid
            A-->>C: Show booking reference
            opt Eligible cancellation at least 24 hours ahead
                C->>A: Confirm with the booking phone
                A->>K: Request one full refund
                K-->>A: Refund result
                A-->>C: Show cancellation and refund status
            end
        else Captured but unable to book
            A->>K: Request one full refund using the payment ID
            K-->>A: Refund result
            A-->>C: Explain the refund
        else Payment failed
            A-->>C: Retry while the hold is active
        end
    end
```

The browser may close before returning. The webhook alone can complete the booking. If the browser gets back first, the shop verifies the link, fetches the payment from Kaudi and checks the order. It ignores the editable status in the URL. Both paths use the same [decision function](src/decide.js).

The demo posts to `/webhook`. The supplied runner posts to `/webhooks/kaudi`. Both routes verify the HMAC-SHA256 signature on the original bytes before reading the JSON. A bad signature returns HTTP 401 without recording an event. SQLite prevents duplicate event IDs, payment numbers and refunds.

## Verify the results

| Command | What to check |
| --- | --- |
| `npm test` | 34 tests, including 19 [project tests](test/my-payments.test.js). The first five cover paid, cancelled, wrong signature, repeated delivery and an excessive refund. |
| `npm run scenarios` | [All 12 scenarios pass](output/scenarios.txt), including a slow order response and a second payment for one slot. |
| `npm run reconcile -- --sample` | 21 lines matching the supplied sample, with ₹11,127.08 settled after fees and ₹1,644 in transit. |
| `npm run reconcile` | Regenerate the [pilot report](output/recon-report.csv) and [summary](output/recon-summary.txt). |
| `npm run capture` | Recreate both screenshots using local Chrome and an isolated database. Set `CHROME_BIN` if the executable is named differently. |

### Pilot through 14 December 2026

The shop recorded **112 captures and 11 refunds**. Three additional settlement entries had no matching app record. Of 126 report rows, 103 matched, 12 were still in transit and **11 need investigation**. The reported gross of ₹96,640 less ₹2,101.28 in fees and ₹378.24 in GST gives **₹94,160.48 net settled**. Another ₹8,181 was in transit at the cutoff. The net figure includes the duplicate settlement line.

See the [payment notes](PAYMENTS-NOTES.md) for the database keys, the 11 exceptions, the 12 pending items and what to do when a player has paid but has no booking.

## Project files

- [SQLite migration and payment register](db/migrations/002_payments.sql)
- [Checkout and webhook handlers](src/payments.js), [sandbox checkout page](src/checkout.js) and [refund processing](src/refunds.js)
- [Reconciliation logic](src/recon/reconcile.js) and [settlement rules](docs/reconciliation-rules.md)
- [Payment rules](docs/payments-spec.md) and [Kaudi sandbox API](docs/kaudi-sandbox.md)

Torodo provided the starter app, synthetic data, Kaudi Pay simulator and checker tools. OpenAI Codex assisted with implementation, tests and documentation.
