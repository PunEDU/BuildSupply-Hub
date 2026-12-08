# BuildSupply Hub · RFQs and Purchase Orders

Sign in as a contractor, send a request for quotation (RFQ) to suppliers, compare their offers, and prepare a purchase order draft from the selected quote. This app uses Express, Handlebars, HTMX, Bootstrap, and MySQL.

## Run the review app

Install Node.js 22.21 or later and start Docker Desktop. From `RFQ_CRUD`, copy the example configuration.

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Set `DB_PASSWORD` in `.env` to a local database password and `DEMO_PASSWORD` to a separate local password of 12–128 characters. When reusing the Assignment 4 volume, keep the database password you already configured. Then run these commands in PowerShell.

```powershell
npm.cmd ci
docker compose up -d --wait
npm.cmd run setup:demo
npm.cmd start
```

Open the [sign-in page](http://127.0.0.1:3104/sign-in). All three accounts use the `DEMO_PASSWORD` from your local `.env`.

| Account | Role | Company |
|---|---|---|
| `contractor@example.test` | Contractor | Riverside Contractor |
| `supplier-a@example.test` | Supplier | Harbor Materials |
| `supplier-b@example.test` | Supplier | Summit Supply |

The app binds to `127.0.0.1`. The Compose project and MySQL database retain their Assignment 4 names so existing draft records remain available to the demo Contractor. `npm run setup` applies the schema and additive migrations. `npm run setup:demo` also seeds the three review accounts and updates their passwords. `.env` stays local. The Docker volume keeps data across restarts.

## Load the prepared walkthrough

After `npm run setup:demo`, run `npm.cmd run seed:workflow`. It creates two RFQs for the demo Contractor.

- **`RFQ-DEMO-DRAFT`** appears in **Draft RFQs**. Add a `Bag` of Portland cement with a specification and quantity, then invite a supplier. Its live position changes as the request is sent and answered.
- **`RFQ-DEMO-COMPARE`** appears in **Quotes ready to review**. Harbor Materials quotes a delivered total of `TWD 1050.00` within the requested window. Summit Supply lists a lower material subtotal, with unknown freight and a later delivery window.

Rerunning the seed command leaves both prepared RFQs and any progress in them intact. For a clean walkthrough later, start a review database with a separate Compose project and volume. Both dashboards list actual records, so the Contractor sees only RFQs within their scope and the Supplier sees only its own invitations and submissions.

## Review the workflow

1. **Create a request.** Sign in as the Contractor, open **Requests for quotation**, and select **Create RFQ**. Select `Riverside Renovation` and enter a future morning delivery window. Save, then add `Portland cement`, specification `Type I`, quantity `10`, and unit `Bag`.
2. **Send an invitation.** Select Harbor Materials and Summit Supply and click **Send RFQ**. The detail page should show both companies and status `SENT`. Try sending a separate incomplete draft to see the field requirements.
3. **Submit the first offer.** Sign out and sign in as Harbor Materials. Open **RFQ invitations**, select the RFQ, and click **Create quotation**. For the example line use a unit price of `100`. Enter freight `50`, tax `0`, the requested morning delivery window, and a future validity date. Submit the offer.
4. **Submit an alternative.** Sign in as Summit Supply and quote the same item at `95`, with a later delivery window. Leave freight blank and enter tax `0`. Submit. Each Supplier sees its own quote and version history.
5. **Compare and select.** Sign back in as the Contractor and open the request under **Quotes ready to review**. Harbor Materials should show `TWD 1050.00`. Summit Supply should show **Incomplete costs** and an out-of-window warning. Open Harbor Materials' **View quotation**, enter a selection reason, and click **Select this quotation**. The RFQ shows the selected supplier and exact version.
6. **Prepare a purchase order.** Click **Prepare Purchase Order** on the RFQ detail. The draft opens with its own PO number, the source RFQ and quote version, the selected supplier, jobsite, promised delivery window, material lines, and delivered total. Open the same draft again from **Purchase orders** or from **Selected quotes** on the dashboard.
7. **Verify the snapshot.** As Harbor Materials, submit a revision with a different price. Sign back in as the Contractor and reopen the PO. The earlier source version and amounts remain on the draft. Try preparing a draft from a superseded selection on an RFQ that has no draft yet. The app asks you to review and select the current quote first.

To test invitation privacy manually, send a separate RFQ only to Harbor Materials and check that Summit Supply cannot see it in **RFQ invitations**.

## Data model and behavior

- An empty RFQ can be saved as a draft. Sending requires an authorized jobsite, a delivery window, and a complete material list. The send transaction locks the draft and creates one invitation per chosen supplier before setting the RFQ to `SENT`. Sent RFQs and their materials are read-only.
- A Supplier can open only active invitations for its company. The review workflow uses in-app invitations that expire after seven days. The supplier key matches the Assignment 3 `company_id` (`CHAR(8)`). RFQ edits remain scoped to the Contractor who created the draft and the jobsites assigned to that account.
- Each submission creates an immutable quote version with material lines and freight and tax charges. Comparison uses the latest offer per supplier and shows unavailable costs, changed specifications or quantities, and delivery outside the request window. Calculations use MySQL decimal arithmetic. The review uses TWD, delivery times in the jobsite's local time, and a UTC validity date.
- The Contractor can select the latest available version of an offer with complete charges and record a reason. Preparing the draft copies the selected version's commercial terms into PO revision 1. One RFQ has one PO. Repeated requests reopen that PO, and later quote changes leave its snapshot intact. Approval, issue, supplier acknowledgement, delivery, and payment are subsequent workflow stages.

## Verify and stop

Run `npm.cmd test` after setup. The tests use temporary accounts and RFQs in the dedicated local MySQL database. They cover both RFQ CRUD workflows, authenticated role boundaries, dashboard queue updates, invitation privacy, duplicate sends, quote validation and revisions, comparison, exact-version selection, duplicate PO preparation, retained PO terms, and sign-out.

Stop the app with `Ctrl+C` in the terminal that started it. Use `docker compose stop` to stop MySQL while retaining the volume.

Course references are Lecture 10, pages 4–7 (`10_Web-3.pdf`), and Labs 5–7, pages 20–35 (`lab-1104.pdf`).
