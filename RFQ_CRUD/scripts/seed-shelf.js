const { createPool, inTransaction } = require('../db');
const catalog = require('./demo-hardware-catalog.json');
const legacyCatalog = require('./demo-shelf-items');
const photos = require('../shelf-photos.json');

const legacyKeys = legacyCatalog.flatMap(supplier => supplier.items.map(([key]) => key));

async function seedShelf(pool) {
    return inTransaction(pool, async connection => {
        if (catalog.some(supplier => supplier.items.some(item => !photos[item.key]))) {
            throw new Error('The replacement catalog is missing product photos.');
        }
        const [suppliers] = await connection.execute(`SELECT s.company_id FROM supplier AS s
            JOIN app_user AS u ON u.supplier_company_id = s.company_id AND u.role = 'SUPPLIER'
            JOIN demo_workspace AS w ON w.user_id = u.user_id
            WHERE (s.company_id = ? AND w.workspace_key = ?) OR (s.company_id = ? AND w.workspace_key = ?)
            ORDER BY s.company_id FOR UPDATE OF s`, catalog.flatMap(supplier => [supplier.company, supplier.workspace]));
        if (suppliers.length !== catalog.length) throw new Error('Run npm run setup:demo to provision the demo suppliers.');

        const [existing] = await connection.execute('SELECT fixture_key FROM demo_supplier_listing');
        const seeded = new Set(existing.map(row => row.fixture_key));
        let added = 0;
        for (const { company, items } of catalog) {
            for (const { key, title, description, unit } of items) {
                if (seeded.has(key)) continue;
                const [listing] = await connection.execute(`INSERT INTO supplier_listing
                    (supplier_company_id, kind, title, description, unit_label, indicative_price, availability, is_published)
                    VALUES (?, 'GOODS', ?, ?, ?, NULL, 'Catalog example', TRUE)`, [company, title, description, unit]);
                await connection.execute('INSERT INTO demo_supplier_listing VALUES (?, ?)', [key, listing.insertId]);
                added++;
            }
        }
        const [archived] = await connection.query(`INSERT IGNORE INTO archived_demo_supplier_listing (listing_id, previously_published)
            SELECT l.listing_id, l.is_published FROM demo_supplier_listing AS seeded
            JOIN supplier_listing AS l ON l.listing_id = seeded.listing_id
            WHERE seeded.fixture_key IN (?)`, [legacyKeys]);
        await connection.query(`UPDATE supplier_listing AS l JOIN demo_supplier_listing AS seeded ON seeded.listing_id = l.listing_id
            JOIN archived_demo_supplier_listing AS a ON a.listing_id = l.listing_id
            SET l.is_published = FALSE, l.lock_version = l.lock_version + 1
            WHERE seeded.fixture_key IN (?) AND l.is_published = TRUE`, [legacyKeys]);
        return { added, archived: archived.affectedRows };
    });
}

async function main() {
    const pool = createPool();
    try {
        const { added, archived } = await seedShelf(pool);
        console.log(`Published ${added} catalog products and archived ${archived} previous demo listings.`);
    } finally {
        await pool.end();
    }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
