const shelfPhotos = require('./shelf-photos.json');
const catalog = require('./scripts/demo-hardware-catalog.json');
const { inTransaction } = require('./db');

const catalogSources = new Map(catalog.flatMap(supplier => supplier.items.map(item => [item.key,
    { name: item.sourceName, url: item.sourceUrl },
])));

function attachPhoto(row) {
    const photo = row.has_upload
        ? { path: `/shelf/images/${row.listing_id}`, alt: row.title }
        : shelfPhotos[row.photo_key];
    return { ...row, photo, catalogSource: catalogSources.get(row.photo_key) };
}

function createShelfStore(pool) {
    const saveListing = (image, write) => {
        if (!image) return write(pool);
        return inTransaction(pool, async connection => {
            const id = await write(connection);
            if (id) await connection.execute(`INSERT INTO supplier_listing_image (listing_id, image_bytes)
                VALUES (?, ?) ON DUPLICATE KEY UPDATE image_bytes = ?`, [id, image, image]);
            return id;
        });
    };

    return {
        async listOwned(companyId) {
            const [rows] = await pool.execute(`SELECT l.*, d.fixture_key AS photo_key, i.listing_id IS NOT NULL AS has_upload
                FROM supplier_listing AS l
                LEFT JOIN demo_supplier_listing AS d ON d.listing_id = l.listing_id
                LEFT JOIN archived_demo_supplier_listing AS a ON a.listing_id = l.listing_id
                LEFT JOIN supplier_listing_image AS i ON i.listing_id = l.listing_id
                WHERE l.supplier_company_id = ? AND a.listing_id IS NULL ORDER BY l.updated_at DESC, l.listing_id DESC`, [companyId]);
            return rows.map(attachPhoto);
        },
        async listPublished() {
            const [rows] = await pool.execute(`SELECT l.listing_id, l.kind, l.title, l.description, l.unit_label, l.indicative_price,
                    l.availability, l.updated_at, s.supplier_name, d.fixture_key AS photo_key, i.listing_id IS NOT NULL AS has_upload
                FROM supplier_listing AS l JOIN supplier AS s ON s.company_id = l.supplier_company_id
                LEFT JOIN demo_supplier_listing AS d ON d.listing_id = l.listing_id
                LEFT JOIN archived_demo_supplier_listing AS a ON a.listing_id = l.listing_id
                LEFT JOIN supplier_listing_image AS i ON i.listing_id = l.listing_id
                WHERE l.is_published = TRUE AND a.listing_id IS NULL ORDER BY l.kind, l.title, l.listing_id`);
            return rows.map(attachPhoto);
        },
        async getOwned(companyId, id) {
            const [[row]] = await pool.execute(`SELECT l.*, d.fixture_key AS photo_key, i.listing_id IS NOT NULL AS has_upload
                FROM supplier_listing AS l
                LEFT JOIN demo_supplier_listing AS d ON d.listing_id = l.listing_id
                LEFT JOIN archived_demo_supplier_listing AS a ON a.listing_id = l.listing_id
                LEFT JOIN supplier_listing_image AS i ON i.listing_id = l.listing_id
                WHERE l.supplier_company_id = ? AND l.listing_id = ? AND a.listing_id IS NULL`, [companyId, id]);
            return row && attachPhoto(row);
        },
        async getImage(id, viewer) {
            const [[row]] = await pool.execute(`SELECT i.image_bytes FROM supplier_listing_image AS i
                JOIN supplier_listing AS l ON l.listing_id = i.listing_id
                LEFT JOIN archived_demo_supplier_listing AS a ON a.listing_id = l.listing_id
                WHERE l.listing_id = ? AND a.listing_id IS NULL AND (
                    (? = 'CONTRACTOR' AND l.is_published = TRUE) OR (? = 'SUPPLIER' AND l.supplier_company_id = ?)
                )`, [id, viewer.role, viewer.role, viewer.supplier_company_id ?? null]);
            return row?.image_bytes;
        },
        create(companyId, fields, image) {
            return saveListing(image, async connection => {
                const [result] = await connection.execute(`INSERT INTO supplier_listing
                    (supplier_company_id, kind, title, description, unit_label, indicative_price, availability)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`, [companyId, ...fields]);
                return result.insertId;
            });
        },
        async update(companyId, id, version, fields, image) {
            return Boolean(await saveListing(image, async connection => {
                const [result] = await connection.execute(`UPDATE supplier_listing SET kind = ?, title = ?, description = ?,
                        unit_label = ?, indicative_price = ?, availability = ?, lock_version = lock_version + 1
                    WHERE supplier_company_id = ? AND listing_id = ? AND lock_version = ?`, [...fields, companyId, id, version]);
                return result.affectedRows === 1 ? id : null;
            }));
        },
        async setPublished(companyId, id, version, published) {
            const [result] = await pool.execute(`UPDATE supplier_listing SET is_published = ?, lock_version = lock_version + 1
                WHERE supplier_company_id = ? AND listing_id = ? AND lock_version = ? AND is_published <> ?`,
            [published, companyId, id, version, published]);
            return result.affectedRows === 1;
        },
        async deleteDraft(companyId, id, version) {
            const [result] = await pool.execute(`DELETE FROM supplier_listing
                WHERE supplier_company_id = ? AND listing_id = ? AND lock_version = ? AND is_published = FALSE`, [companyId, id, version]);
            return result.affectedRows === 1;
        },
    };
}

module.exports = { createShelfStore };
