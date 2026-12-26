# Payment notes for Khelbaadi Turfs

## 1. How a payment flows

The shop can accept the customer's return and the payment message in either order. The first verified source decides whether to book, refund or record a failure. Later visits reuse that decision. A closed browser does not prevent a signed webhook from securing the slot.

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

## 2. What migration 002 protects

[Migration 002](db/migrations/002_payments.sql) adds four tables, two booking safeguards and an office view. Amounts are whole paise. The first migration already limits a slot to one confirmed booking.

| Table or view | Keys and fields | Guarantee |
| --- | --- | --- |
| `orders` | Primary key `id`, unique `hold_id`, amount and status | P2 allows one checkout for a hold. Reusing the hold ID as the gateway receipt also prevents duplicates across timeouts. |
| `payments` | Primary key `id`, foreign key `order_id`, amount, decision and reason | P5 allows several attempts but only one decision for each payment. A partial unique index permits one winning payment per order. |
| `bookings` | Unique index on non-null `payment_id` | P5 prevents linking a second booking to an existing payment. |
| `refunds` | Primary key `idempotency_key`, unique `payment_id` and unique `gateway_ref` | P6 and P7 permit one full refund. A composite foreign key ties the payment number and amount to the exact recorded pair. |
| `webhook_events` | Primary key `id`, event type, optional payment ID and receipt time | P4 records a signed event once. Its decision and event row commit or roll back together. |
| `payment_register` | Read-only join of orders, payments, bookings and refunds | Shows the hold, booking, payment number, paise and statuses together. An order starts before the gateway issues its payment number. |

A started checkout can be cancelled without a charge. A failed attempt can be retried on the same active order. Only the capture webhook changes the order to `paid`. The booking decision is separate because a verified server lookup can confirm the booking before the webhook arrives. A paid order can also have a refund.

## 3. Five implementation decisions

1. **Keep one decision function.** Both handlers call [decide](src/decide.js) inside a short SQLite transaction. Concurrent copies see the same result, and the shop never waits for HTTP inside a transaction.
2. **Keep payment and refund progress separate.** A refund request is saved before calling Kaudi. An unavailable gateway leaves it as `requested`. A customer can retry from the booking page. A webhook retry or return refresh can also finish it with the original key.
3. **Match a refund before applying it.** An unmatched or inconsistent refund notification is acknowledged without attaching money to a booking. A matching processed reply can still finish the outstanding request.
4. **Offer one cancellation policy.** Office and customer flows share the phone check, the full amount and the 24-hour deadline. The office amount is read-only. An independent server check rejects invalid, partial and excessive amounts.
5. **Keep settlement details visible.** The report groups lines by entity ID while totals still include every statement line. This makes the duplicate visible and preserves the figure the desk needs to compare with the statement.

## 4. Pilot settlement review

**Do not close the pilot yet.** Through 14 December 2026, the report has 103 matches, 11 entries to investigate and 12 that were not due yet. The [full report](output/recon-report.csv) lists every entity. The [summary](output/recon-summary.txt) shows the totals.

| Check | Calculation | Result |
| --- | --- | ---: |
| Shop activity | ₹1,13,314 captured less ₹9,525 refunded | ₹1,03,789.00 |
| Gross due by the cutoff | ₹1,03,789 less ₹8,181 in transit | ₹95,608.00 |
| Gross on the statement | All signed settlement amounts, including the duplicate | ₹96,640.00 |
| Gross difference | ₹1,488 duplicate + ₹1,344 unmatched − ₹1,600 missing net − ₹200 short | **+₹1,032.00** |
| Net on the statement | ₹96,640 less ₹2,101.28 fees and ₹378.24 GST | **₹94,160.48** |

The extra ₹1,032 is an unexplained gross difference. Offsetting errors hide missing payments. Check the individual entries below before treating any surplus as income.

| Outcome | Lines | Entity IDs | Observation or likely cause | Owner and next step |
| --- | ---: | --- | --- | --- |
| `AMOUNT_MISMATCH` | 1 | `pay_HE2tttdtSUCxVR` | The app recorded ₹1,600 but the statement shows ₹1,400. | Finance should verify the original capture against the ₹200 shortfall and request a corrected line if confirmed. |
| `DUPLICATE_IN_SETTLEMENT` | 1 | `pay_NmUHPIygk4ZYTc` | One ₹1,488 capture appears twice, totalling ₹2,976. | Finance should trace both settlement references and check for a reversal before counting the extra ₹1,488. |
| `FEE_MISMATCH` | 3 | `pay_JNUFFpA5EEoJbU`<br>`pay_NR29nVv2MdEr0S`<br>`pay_uutO9qP2ECqM5x` | The first fee is ₹35 instead of ₹28. The other two each show GST one paisa low. | Finance should request the rate calculation and compare GST rounding. The combined deductions are ₹8.24 above the rule. |
| `MISSING_IN_SETTLEMENT` | 3 | `pay_OTzYUALaAodqvZ`<br>`pay_sKrElkBylfAEOs`<br>`rfnd_IXnbtOche3a2md` | Two captures and one refund were due by the cutoff. A batch may be missing. | The desk should verify the booking records. Finance should request a trace for each ID, including the ₹800 refund. Avoid issuing a second refund. |
| `NOT_IN_APP` | 3 | `pay_abP6pVo4Fg8i0p`<br>`pay_z64DLfA8H1L76R`<br>`rfnd_Mv9O0rznMc7PUZ` | Two credits and one refund appear only on the statement. An export may be incomplete or cover a different account. | Operations should check the export window and match orders to receipts. Keep the net ₹1,344 separate until verified. |
| `IN_TRANSIT` | 12 | `pay_7pYygraMa1m3fP`<br>`pay_FHohCg3H7Cy0nw`<br>`pay_KdY1rh1Jci2Wz1`<br>`pay_UhKi3MOY1wpOjP`<br>`pay_aToG2yrfbkjrex`<br>`pay_idv49VzgSrL6aT`<br>`pay_qs1dSaYBDy75D2`<br>`pay_x0ET9AHTUv5h5S`<br>`pay_xxJb33OHy3S8mJ`<br>`pay_y4anzcIrgMWiMx`<br>`rfnd_7Y3SlVTZEefAPb`<br>`rfnd_SH21fgGFGo858P` | Ten payments and two refunds are due on 15 December, after the cutoff. | Finance should compare the next statement with these IDs and flag only those still missing after the due date. |

Settlement uses the India calendar date of each payment or refund plus two days. For example, a capture at `2026-12-12T19:10:00Z` is on 13 December at 12:40 am IST. Its due date is 15 December, so it is in transit on the 14th. The fee is 2% of gross, rounded half up to a paisa. GST is 18% of that rounded fee, also rounded half up. Refunds have zero fees and tax.

## 5. Desk runbook for “I paid but I have no booking”

1. Ask the customer to keep the original checkout or return page open and avoid another payment. If they have a `KB-` reference, open **Find your booking**. Check the slot, amount and booking state. A confirmed booking needs no further payment.
2. If only a hold ID is available, open `GET /api/holds/<holdId>` on the local shop. A `bookingRef` means the webhook has already booked it. Use that reference in the booking page. Otherwise, ask the customer to reopen their original signed return page without editing it or forwarding the signed URL.
3. **Payment failed.** The return page shows whether the hold is active. Use **Try this order again** only if the app confirms failure and the hold is active. Otherwise, check the slot again before creating a new hold.
4. **Payment captured, webhook delayed.** Refresh the original return page once. The shop checks the payment directly with Kaudi. A valid capture may produce a reference immediately. If verification is temporarily unavailable, wait a minute and refresh. Never mark a booking paid by hand.
5. **Slot taken or already started.** The return page explains the automatic full refund. Check the hold for `refund_pending` or `refunded`. A refresh retries an outstanding refund with its original key. Do not create another refund or promise the occupied slot.
6. **Booking cancelled.** Look up the receipt and check the refund amount and status. Use **Retry refund** only when the page shows a pending request. If the original proof is unavailable or a request stays pending, escalate the reference, time and amount to the operator without collecting any bank details.

## 6. Before any real-world use

- Add authenticated desk roles, customer verification and an audit trail for every cancellation. The current office page is a local training view with a phone check.
- Run a background worker for pending refunds with bounded retries and alerts. Today the retry depends on another visit or event.
- Schedule reconciliation and assign outstanding items to staff with a record of each correction. Keep the simulator isolated from any live payment system.
