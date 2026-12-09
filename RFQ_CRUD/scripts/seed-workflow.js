const { createPool } = require('../db');

async function seedWorkflow(pool) {
    const connection = await pool.getConnection();
    async function execute(sql, params = []) {
        const [result] = await connection.execute(sql, params);
        return result;
    }

    async function createFixture(key, number, buyerId, siteId, start, end, populate) {
        const [existing] = await execute(`SELECT r.rfq_number, r.created_by_user_id FROM demo_rfq AS d
            JOIN rfq AS r ON r.rfq_id = d.rfq_id WHERE d.fixture_key = ?`, [key]);
        if (existing) {
            if (existing.rfq_number !== number || existing.created_by_user_id !== buyerId) {
                throw new Error(`The ${key} fixture belongs to a different record.`);
            }
            return false;
        }
        const rfq = await execute(`INSERT INTO rfq (rfq_number, jobsite_id, created_by_user_id, delivery_address_text,
            requested_delivery_start, requested_delivery_end) VALUES (?, ?, ?, ?, ?, ?)`,
        [number, siteId, buyerId, 'Riverside Renovation, north gate', start, end]);
        await execute(`INSERT INTO rfq_organization (rfq_id, organization_id)
            SELECT ?, organization_id FROM organization_jobsite WHERE jobsite_id = ?`, [rfq.insertId, siteId]);
        await populate?.(rfq.insertId);
        await execute('INSERT INTO demo_rfq (fixture_key, rfq_id) VALUES (?, ?)', [key, rfq.insertId]);
        return true;
    }

    try {
        await connection.beginTransaction();
        // Serialize seed runs for the same review database using the demo account row.
        const [buyer] = await execute(`SELECT user_id FROM app_user
            WHERE email = 'contractor@example.test' AND role = 'CONTRACTOR' FOR UPDATE`);
        const suppliers = await execute(`SELECT user_id, supplier_company_id FROM app_user
            WHERE role = 'SUPPLIER' AND ((email = 'supplier-a@example.test' AND supplier_company_id = 'DEMO0001')
                OR (email = 'supplier-b@example.test' AND supplier_company_id = 'DEMO0002'))
            ORDER BY supplier_company_id`);
        if (!buyer || suppliers.length !== 2) throw new Error('Run npm run setup:demo to create the review accounts first.');
        const [site] = await execute(`SELECT j.jobsite_id FROM jobsite AS j JOIN buyer_jobsite AS b ON b.jobsite_id = j.jobsite_id
            WHERE j.site_name = 'Riverside Renovation' AND b.buyer_id = ?`, [buyer.user_id]);
        const [unit] = await execute("SELECT unit_id FROM unit WHERE unit_code = 'Bag'");
        if (!site || !unit) throw new Error('The review jobsite or Bag unit is missing. Run npm run setup:demo first.');
        const [dates] = await execute(`SELECT
            ADDTIME(CAST(DATE_ADD(UTC_DATE(), INTERVAL 14 DAY) AS DATETIME), '09:00:00') AS starts,
            ADDTIME(CAST(DATE_ADD(UTC_DATE(), INTERVAL 14 DAY) AS DATETIME), '12:00:00') AS ends,
            ADDTIME(CAST(DATE_ADD(UTC_DATE(), INTERVAL 14 DAY) AS DATETIME), '13:00:00') AS late_start,
            ADDTIME(CAST(DATE_ADD(UTC_DATE(), INTERVAL 14 DAY) AS DATETIME), '15:00:00') AS late_end`);
        const draft = await createFixture('walkthrough-draft', 'RFQ-DEMO-DRAFT', buyer.user_id, site.jobsite_id, dates.starts, dates.ends);
        const comparison = await createFixture('walkthrough-comparison', 'RFQ-DEMO-COMPARE', buyer.user_id, site.jobsite_id,
            dates.starts, dates.ends, async (rfqId) => {
                const item = await execute(`INSERT INTO rfq_item (rfq_id, line_no, material_name, specification_text, requested_quantity, unit_id)
                    VALUES (?, 1, 'Portland cement', 'Type I', 10, ?)`, [rfqId, unit.unit_id]);
                for (const [index, supplier] of suppliers.entries()) {
                    const alternative = index === 1;
                    const invite = await execute(`INSERT INTO invitation (rfq_id, supplier_company_id, sent_by_user_id, first_sent_at, expires_at)
                        VALUES (?, ?, ?, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 DAY))`,
                    [rfqId, supplier.supplier_company_id, buyer.user_id]);
                    const quote = await execute(`INSERT INTO quote_version (invitation_id, version_no, submitted_by_user_id, tax_basis_text,
                        valid_through, promised_delivery_start, promised_delivery_end, submitted_at)
                        VALUES (?, 1, ?, 'Zero tax for the review example', DATE_ADD(UTC_DATE(), INTERVAL 30 DAY), ?, ?, UTC_TIMESTAMP())`,
                    [invite.insertId, supplier.user_id, alternative ? dates.late_start : dates.starts, alternative ? dates.late_end : dates.ends]);
                    await execute(`INSERT INTO quote_line (quote_version_id, rfq_item_id, offered_specification, quoted_quantity, unit_id, unit_price)
                        VALUES (?, ?, 'Type I', 10, ?, ?)`, [quote.insertId, item.insertId, unit.unit_id, alternative ? 95 : 100]);
                    await execute(`INSERT INTO quote_charge (quote_version_id, charge_type, amount)
                        VALUES (?, 'FREIGHT', ?), (?, 'TAX', 0)`, [quote.insertId, alternative ? null : 50, quote.insertId]);
                    await execute(`INSERT INTO quote_commercial_terms (quote_version_id, other_charge, commercial_terms)
                        VALUES (?, 0, 'Walkthrough example')`, [quote.insertId]);
                }
                await execute("UPDATE rfq SET status = 'SENT', lock_version = 2 WHERE rfq_id = ?", [rfqId]);
            });
        // Older walkthroughs used the same known charges before commercial terms had their own table.
        await execute(`INSERT IGNORE INTO quote_commercial_terms (quote_version_id, other_charge, commercial_terms)
            SELECT q.quote_version_id, 0, 'Walkthrough example' FROM demo_rfq AS demo JOIN invitation AS i ON i.rfq_id = demo.rfq_id
            JOIN quote_version AS q ON q.invitation_id = i.invitation_id
            WHERE demo.fixture_key = 'walkthrough-comparison' AND q.version_no = 1 AND q.tax_basis_text = 'Zero tax for the review example'`);
        await connection.commit();
        return Number(draft) + Number(comparison);
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function main() {
    const pool = createPool();
    try {
        const created = await seedWorkflow(pool);
        console.log(`Created ${created} demo RFQ records. Look for RFQ-DEMO-DRAFT and RFQ-DEMO-COMPARE.`);
    } finally {
        await pool.end();
    }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { seedWorkflow };
