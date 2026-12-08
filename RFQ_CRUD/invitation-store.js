function createInvitationStore(pool) {
    async function list(companyId) {
        const [rows] = await pool.execute(`SELECT i.invitation_id, r.rfq_number, j.site_name,
                r.requested_delivery_start, r.requested_delivery_end
            FROM invitation AS i JOIN rfq AS r ON r.rfq_id = i.rfq_id
            LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
            WHERE i.supplier_company_id = ? AND i.revoked_at IS NULL AND i.expires_at > UTC_TIMESTAMP()
            ORDER BY i.first_sent_at DESC, i.invitation_id DESC`, [companyId]);
        return rows;
    }

    async function get(companyId, invitationId, connection = pool, lock = false) {
        const [[invitation]] = await connection.execute(`SELECT i.invitation_id, i.rfq_id, i.expires_at,
                r.rfq_number, r.delivery_address_text, r.requested_delivery_start, r.requested_delivery_end,
                j.site_name
            FROM invitation AS i JOIN rfq AS r ON r.rfq_id = i.rfq_id
            LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
            WHERE i.invitation_id = ? AND i.supplier_company_id = ? AND i.revoked_at IS NULL
              AND i.expires_at > UTC_TIMESTAMP() ${lock ? 'FOR UPDATE OF i' : ''}`, [invitationId, companyId]);
        return invitation;
    }

    async function listDashboardInvitations(companyId) {
        const [rows] = await pool.execute(`SELECT i.invitation_id, r.rfq_number, j.site_name,
                i.revoked_at IS NULL AND i.expires_at > UTC_TIMESTAMP() AS is_active,
                (SELECT MAX(q.version_no) FROM quote_version AS q WHERE q.invitation_id = i.invitation_id) AS latest_version
            FROM invitation AS i JOIN rfq AS r ON r.rfq_id = i.rfq_id
            LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
            WHERE i.supplier_company_id = ? AND ((i.revoked_at IS NULL AND i.expires_at > UTC_TIMESTAMP()) OR
                EXISTS (SELECT 1 FROM quote_version AS q WHERE q.invitation_id = i.invitation_id))
            ORDER BY i.first_sent_at DESC, i.invitation_id DESC`, [companyId]);
        return rows;
    }

    async function getSubmittedInvitation(companyId, invitationId) {
        const [[row]] = await pool.execute(`SELECT i.invitation_id, r.rfq_number, j.site_name
            FROM invitation AS i JOIN rfq AS r ON r.rfq_id = i.rfq_id
            LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
            WHERE i.invitation_id = ? AND i.supplier_company_id = ?
              AND EXISTS (SELECT 1 FROM quote_version AS q WHERE q.invitation_id = i.invitation_id)`, [invitationId, companyId]);
        return row;
    }

    async function listItems(rfqId, connection = pool) {
        const [items] = await connection.execute(`SELECT i.rfq_item_id, i.line_no, i.material_name, i.specification_text,
                i.requested_quantity, i.unit_id, u.unit_code
            FROM rfq_item AS i JOIN unit AS u ON u.unit_id = i.unit_id
            WHERE i.rfq_id = ? ORDER BY i.line_no`, [rfqId]);
        return items;
    }

    return { list, get, listItems, listDashboardInvitations, getSubmittedInvitation };
}

module.exports = { createInvitationStore };
