const { buyerScope } = require('./rfq-store');

const recommendations = Object.freeze({ PREFER: 'Prefer', NEUTRAL: 'Neutral', AVOID: 'Avoid' });
const scope = `r.buyer_user_id = ? AND EXISTS (SELECT 1 FROM buyer_jobsite AS access
    WHERE access.buyer_id = r.buyer_user_id AND access.jobsite_id = r.jobsite_id)`;

function createSupplierRatingsStore(pool) {
    return {
        async list(buyerId) {
            const [rows] = await pool.execute(`SELECT r.*, s.supplier_name, j.site_name
                FROM supplier_rating AS r JOIN supplier AS s ON s.company_id = r.supplier_company_id
                JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
                WHERE ${scope} ORDER BY r.completed_on DESC, r.rating_id DESC`, [buyerId]);
            return rows.map(row => ({ ...row, recommendation_label: recommendations[row.recommendation] }));
        },
        async get(buyerId, id) {
            const [[row]] = await pool.execute(`SELECT r.* FROM supplier_rating AS r WHERE ${scope} AND r.rating_id = ?`, [buyerId, id]);
            return row;
        },
        async latest(buyerId) {
            const [rows] = await pool.execute(`SELECT supplier_company_id, score, recommendation FROM (
                    SELECT r.supplier_company_id, r.score, r.recommendation, ROW_NUMBER() OVER (
                        PARTITION BY r.supplier_company_id ORDER BY r.completed_on DESC, r.rating_id DESC
                    ) AS rating_rank FROM supplier_rating AS r WHERE ${scope}
                ) AS latest WHERE rating_rank = 1`, [buyerId]);
            return new Map(rows.map(row => [row.supplier_company_id, {
                score: row.score, recommendation: recommendations[row.recommendation],
            }]));
        },
        async orderReference(buyerId, reference) {
            const [[row]] = await pool.execute(`SELECT po.status, po.supplier_company_id, po.jobsite_id, completed.closed_at
                FROM purchase_order AS po JOIN rfq AS r ON r.rfq_id = po.rfq_id
                LEFT JOIN po_outcome AS completed ON completed.po_id = po.po_id
                WHERE ${buyerScope} AND po.po_number = ?`, [buyerId, reference]);
            return row;
        },
        async create(buyerId, choices, fields) {
            const [result] = await pool.execute(`INSERT INTO supplier_rating (buyer_user_id, supplier_company_id,
                    jobsite_id, purchase_reference, completed_on, score, recommendation, notes)
                SELECT access.buyer_id, s.company_id, access.jobsite_id, ?, ?, ?, ?, ?
                FROM buyer_jobsite AS access JOIN supplier AS s ON s.company_id = ?
                WHERE access.buyer_id = ? AND access.jobsite_id = ?`, [...fields, choices.companyId, buyerId, choices.siteId]);
            return result.affectedRows === 1;
        },
        async update(buyerId, id, version, choices, fields) {
            const [result] = await pool.execute(`UPDATE supplier_rating AS r JOIN supplier AS s ON s.company_id = ?
                JOIN buyer_jobsite AS new_site ON new_site.buyer_id = r.buyer_user_id AND new_site.jobsite_id = ?
                SET r.supplier_company_id = s.company_id, r.jobsite_id = new_site.jobsite_id, r.purchase_reference = ?,
                    r.completed_on = ?, r.score = ?, r.recommendation = ?, r.notes = ?, r.lock_version = r.lock_version + 1
                WHERE ${scope} AND r.rating_id = ? AND r.lock_version = ?`,
            [choices.companyId, choices.siteId, ...fields, buyerId, id, version]);
            return result.affectedRows === 1;
        },
    };
}

module.exports = { createSupplierRatingsStore, recommendations };
