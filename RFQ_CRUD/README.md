# BuildSupply Hub · RFQs and Purchase Orders

BuildSupply Hub covers the local procurement review from RFQ through quote comparison, approved purchase order, receiving and inspection, demo settlement, and private supplier outcome history. It uses Express, Handlebars, HTMX, Bootstrap, and MySQL.

## Run the review app

Install Node.js 22.21 or later and start Docker Desktop. From `RFQ_CRUD`, copy the example configuration.

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Set `DB_PASSWORD` in `.env` to a local database password and `DEMO_PASSWORD` to a separate local password of 12–128 characters. Set `REVIEW_PAYMENT_MODE=DEMO` to review order issue, checkout, refunds and payouts with the built-in simulated provider. When reusing the Assignment 4 volume, keep the database password you already configured. Then run these commands in PowerShell.

```powershell
npm.cmd ci
docker compose up -d --wait
npm.cmd run setup:demo
npm.cmd start
```

Open the [sign-in page](http://127.0.0.1:3104/sign-in). All review accounts use the `DEMO_PASSWORD` from your local `.env`.

| Account | Role | Company |
|---|---|---|
| `contractor@example.test` | Contractor | Riverside Contractor |
| `supplier-a@example.test` | Supplier | Harbor Materials |
| `supplier-b@example.test` | Supplier | Summit Supply |
| `approver@example.test` | Purchase Approver | Riverside Contractor |
| `receiver@example.test` | Site Receiver | Riverside Contractor |
| `operator@example.test` | Platform Operator | BuildSupply Hub |

The app binds to `127.0.0.1`. The Compose project and MySQL database retain their Assignment 4 names so existing draft records remain available to the demo Contractor. `npm run setup` applies the schema and additive migrations. `npm run setup:demo` also provisions the review accounts and their site roles, refreshes their passwords, and creates the demo provider limit. `.env` stays local. The Docker volume keeps data across restarts.

## Use one demo administrator account

Set a separate `DEMO_ADMIN_PASSWORD` of at least 16 characters in the local `.env`, then run `npm.cmd run setup:demo`. In demo mode, sign in as `admin@example.test` and use **Admin workspaces** to switch between the seeded Contractor, both Suppliers, Purchase Approver, Site Receiver, and Platform Operator. Each workspace runs with the selected demo account's permissions and records. The header shows which account is active.

## Register a new account

Open [Register](http://127.0.0.1:3104/register) from the sign-in page and choose a role. Enter your name, email, and a password of at least 12 characters. Registration signs you in immediately. Email verification is outside this local review workflow.

- **Contractor** registration creates a private first jobsite, so the new account can create RFQs immediately. If a jobsite already uses the chosen name, the new jobsite keeps the label with a short reference appended.
- **Supplier** registration creates a separate company for the new account. Open **My Shelf** to add a listing. Registration has no company-joining step.

## Load the prepared walkthrough

After `npm run setup:demo`, run `npm.cmd run seed:workflow`. It creates two RFQs for the demo Contractor.

- **`RFQ-DEMO-DRAFT`** appears in **Draft RFQs**. Add a `Bag` of Portland cement with a specification and quantity, then invite a supplier. Its live position changes as the request is sent and answered.
- **`RFQ-DEMO-COMPARE`** appears in **Quotes ready to review**. Harbor Materials quotes a delivered total of `TWD 1050.00` within the requested window. Summit Supply lists a lower material subtotal, with unknown freight and a later delivery window.

Rerunning the seed command leaves both prepared RFQs and any progress in them intact. For a clean walkthrough later, start a review database with a separate Compose project and volume. Both dashboards list actual records, so the Contractor sees only RFQs within their scope and the Supplier sees only its own invitations and submissions.

## Review the workflow

1. **Create a request.** Sign in as the Contractor, open **Requests for quotation**, and select **Create RFQ**. Select `Riverside Renovation` and enter a future morning delivery window. Save, then add `Portland cement`, specification `Type I`, quantity `10`, and unit `Bag`.
2. **Send an invitation.** Select Harbor Materials and Summit Supply and click **Send RFQ**. The detail page should show both companies and status `SENT`. Try sending a separate incomplete draft to see the field requirements.
3. **Submit the first offer.** Sign out and sign in as Harbor Materials. Open **RFQ invitations**, select the RFQ, and click **Create quotation**. For the example line use a unit price of `100`. Enter freight `50`, tax `0`, other mandatory charges `0`, the requested morning delivery window, and a future validity date. Submit the offer.
4. **Submit an alternative.** Sign in as Summit Supply and quote the same item at `95`, with a later delivery window. Leave freight blank and enter tax `0` and other mandatory charges `0`. Submit. Each Supplier sees its own quote and version history.
5. **Compare and select.** Sign back in as the Contractor and open the request under **Quotes ready to review**. Harbor Materials should show `TWD 1050.00`. Summit Supply should show **Incomplete costs** and an out-of-window warning. Open Harbor Materials' **View quotation**, enter a selection reason, and click **Select this quotation**. The RFQ shows the selected supplier and exact version.
6. **Prepare a purchase order.** Click **Prepare Purchase Order** on the RFQ detail. The draft opens with its own PO number, the source RFQ and quote version, the selected supplier, jobsite, promised delivery window, material lines, and delivered total. Open the same draft again from **Purchase orders** or from **Selected quotes** on the dashboard.
7. **Approve and issue.** The Contractor submits the draft to the assigned Purchase Approver. Sign in as the approver to open **Purchase orders** and review the specific revision and the two delivery windows. Approve it with a reason. Sign in as the Contractor and select **Issue approved order**. The demo provider's gross limit is `TWD 100,000`.
8. **Acknowledge and declare shipment.** Sign in as Harbor Materials and open **Purchase orders**. Acknowledge the order, then post a shipment update such as **Dispatched**. The contractor can see this statement with its author and time.
9. **Receive and inspect.** Sign in as the Site Receiver. Record a partial arrival, then open **Inspect this receipt** to accept or reject quantities. Before the first inspection, **Correct this receipt** records a new linked entry if the arrival was entered incorrectly. Record later or replacement arrivals against the remaining quantity. Close receiving when all arrivals are inspected and the order is either fulfilled or explicitly closed short.
10. **Choose a payment method.** As the Contractor, open the PO's **Payments and returns** section. Choose a quantity from an accepted inspection and open demo checkout. Select card, bank transfer, or mobile wallet and continue to its demo destination. Use **Back to checkout** to try another method. To review payment outcomes, open **Demo controls** on the checkout page, simulate a failed result, then retry and confirm. The supplier's **Payments and payouts** page shows the confirmed payment and pending payout separately.
11. **Settle or refund.** As the Platform Operator, open **Hub fee ledger** and simulate a payment dispute. The supplier sees the payout on hold and the original payment and fee stay recorded. Resolve the dispute, then simulate payout confirmation. As the Contractor, record a quantity returned against that checkout. As the operator, confirm the refund. The original transaction, linked return and fee reversal remain visible. In demo mode the illustrative rates are a 2.5% Hub fee on paid net goods and a separate 1% processing charge on gross payment, capped at proceeds.
12. **Review outcomes.** As the Contractor, open **Supplier outcome history**. Filter by organization and supplier, or follow **Private fulfilment history** from a received quote. Visit the PO to see the source receipts and inspection decisions.

To test invitation privacy, invite only Harbor Materials on a separate RFQ. Summit Supply has no access. Revoke the invitation on the contractor's RFQ page to end Harbor Materials' access to the RFQ. To test revision behavior, have the selected supplier submit a newer quote, select that version, and prepare a successor. The earlier acknowledged terms stay effective until a newly approved and issued successor is accepted.

## Publish goods or services on the Shelf

1. Sign in as a Supplier and open **My Shelf → Add listing**.
2. Choose **Goods** or **Service**. Enter a name, description, and any indicative price, pricing unit, or availability you want to show. Optionally choose a JPEG, PNG, or WebP image up to 5 MB. Review the preview, then select **Save draft**.
3. Select **Publish to Shelf** on the draft. Sign in as the Contractor in a different browser window and open **Supplier Shelf** to see the listing.
4. Use **Edit listing** to update the details or replace the image. Use **Unpublish** to hide it from contractors and return it to draft. You can delete an unpublished draft after confirming the action.

The Shelf is visible to signed-in contractors. Suppliers manage only their own company's listings. Confirm delivered prices and terms through an RFQ.

After `npm.cmd run setup:demo`, run `npm.cmd run seed:shelf` to publish 50 products adapted from public catalogs by Gasiko, Arzak Alae International and Acu-Tech. The seed archives the earlier demo fixture listings and preserves independently created listings. Harbor Materials and Summit Supply each show 25 catalog examples. Pricing is on request for the imported examples. The catalog links identify the source of each listing.

Each imported catalog card links to the source catalog and a licensed reference photograph, with an author and license where supplied. The local WebP copies have been resized for the shelf. The photographs represent the listed types of products, and model sizes and packaging may vary by source.

## Rate a supplier after a completed purchase

1. Sign in as a Contractor and open **Supplier ratings → Rate a supplier**.
2. Choose the supplier and an assigned jobsite. Enter a reference from your completed purchase records, the completion date, a score from 1 to 5, and a **Prefer**, **Neutral**, or **Avoid** recommendation. Add private notes if useful.
3. Save the rating. The history page lets you review and edit your own entries. When choosing suppliers for a new RFQ, you will see your latest rating and recommendation next to each rated supplier. You still choose whom to invite.

Ratings are private to the Contractor account and its assigned jobsites. The Contractor records the completed purchase reference and date. A local draft PO does not qualify as a completed purchase.

## Data model and behavior

- An empty RFQ can be saved as a draft. Sending requires an authorized jobsite, a delivery window, and a complete material list. The send transaction locks the draft and creates one invitation per chosen supplier before setting the RFQ to `SENT`. Sent RFQs and their materials are read-only.
- Organization administrators assign Purchaser, Purchase Approver and Site Receiver roles to existing Contractor accounts per jobsite. The administration role carries no approval authority by itself. A supplier receives only its own active invitations and may revisit its own quotation history after an invitation expires or is revoked. The supplier key matches the Assignment 3 `company_id` (`CHAR(8)`).
- Each submission creates an immutable quote version with material lines, discounts, freight, quoted tax, other mandatory charges and commercial terms. Comparison sorts compatible complete offers by delivered cost and shows exceptions. A blank charge is unknown. Older quotes that lack other-charge evidence must be revised before award or issue. The review uses TWD and Asia/Taipei dates and delivery times.
- Selection records a reason and one supplier. PO revisions snapshot the exact quote. A purchase approver approves a specific revision and the supplier responds to that issued revision. The app preserves the last acknowledged revision if a successor is declined. A successor can change the unreceived balance if it preserves the received materials, their agreed price and their exact allocation of quoted charges.
- Supplier declarations, arrivals and inspections have separate timestamps and actors. Receipt corrections preserve the original. Rejected goods and confirmed paid returns allow replacement receipts while retaining the original facts. A short closure records a reason.
- Checkout uses accepted portions and allocates quoted charges in cents. Provider-reference events are unique for the account and ledger updates are transactional. Pending and failed attempts contribute no paid amounts or fees. Confirmed refunds preserve the original payment and reverse matched fee amounts. Supplier payments and payouts are scoped to their company.
- An unresolved payment dispute is shown separately and holds the outstanding demo payout. Opening or resolving the dispute leaves buyer payment, Hub fees and earlier transfers unchanged.
- Private outcome history uses closed, acknowledged POs from the past 12 months and compares physical fulfilment with the original promised deadline. It shows original and current deadlines, separates incomplete inspection evidence and counts unresolved payment disputes alongside fulfilment results. Counts replace percentages for small samples. Manual ratings remain available for completed purchases.

### Payment environment

`REVIEW_PAYMENT_MODE=DEMO` enables the built-in provider simulation. The review app and database contain no card data and send no money. Production issuance and checkout require provider selection, a signed agreement, seller onboarding, verified order limits, separate fee and payout terms, and verified provider events. These live dependencies are recorded in Assignment 1, D24.

TapPay Payment Facility is the feasibility reference in Assignment 1. Its public specification describes vendor onboarding, forward and reverse splitting, and vendor withdrawals. TapPay must activate split testing for a merchant account, and the published split sandbox validates request payloads without paying suppliers. The published split rules deduct the processing fee from the master account. BuildSupply Hub's terms require the supplier to bear that cost economically, so the agreement must establish the allowed split amounts, how the confirmed processor charge moves the split, and what happens if an allocation is zero or a split misses the settlement deadline. [TapPay Payment Split API](https://www.sit.tappaysdk.com/documents/pf/%E5%88%86%E5%B8%B3/TapPay_%E5%88%86%E5%B8%B3_API.html)

Before enabling a real adapter, obtain account-specific evidence for supported methods and limits, the processor fee by method, supplier enrollment, and the settlement mechanism. Reconcile a provider-confirmed capture and split, final partial refund, held or disputed amount, and supplier bank payout separately. A browser return, refund request acknowledgement or withdrawal request should remain pending until a server-side record confirms its result. Published channel caps do not establish the platform's contracted gross PO limit. [TapPay backend records and refunds](https://docs.tappaysdk.com/tutorial/en/back.html) · [TapPay platform billing API](https://www.tappaysdk.com/documents/pf/%E5%B9%B3%E5%8F%B0%E5%95%86%E5%B8%B3%E5%8B%99/TapPay_%E5%B9%B3%E5%8F%B0%E5%95%86%E5%B8%B3%E5%8B%99_API.html) · [TapPay published pricing and channel limits](https://www.tappaysdk.com/taiwan-zhtw/help/pricing)

### MVP coverage

| P0 stories | Review entry point |
|---|---|
| US01 | Organization settings and assigned jobsite roles |
| US03, US05 | RFQ draft, materials, invitations and revocation |
| US06, US08 | Quote editor, quote history and received quote comparison |
| US10, US11 | PO revision approval, issue and supplier response |
| US13–US15 | PO shipment updates, receipt history and inspection decisions |
| US17, US18 | Payments and returns on the PO and demo checkout |
| US19, US20 | Supplier payments and payouts and the Platform Operator fee ledger |
| US22 | Supplier outcome history and the private history link from quote comparison |

## Verify and stop

Run `npm.cmd test` after setup. The MySQL-backed integration tests use temporary accounts and records. They cover role and invitation scope, quote comparison and PO snapshots, approval and acknowledgement, partial receiving and corrections, checkout retries, duplicate provider events, linked refunds, pending and confirmed payouts, the Hub fee ledger, private supplier history, registration, Shelf publication, ratings, and sign-out.

Stop the app with `Ctrl+C` in the terminal that started it. Use `docker compose stop` to stop MySQL while retaining the volume.

Course references are Lecture 10, pages 4–7 (`10_Web-3.pdf`), and Labs 5–7, pages 20–35 (`lab-1104.pdf`).
