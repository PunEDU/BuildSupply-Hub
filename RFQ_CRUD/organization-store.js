async function provisionOrganization(connection, ownerId, name, jobsiteId) {
    await connection.execute('INSERT IGNORE INTO buyer_organization (organization_name, owner_user_id) VALUES (?, ?)', [name, ownerId]);
    const [[org]] = await connection.execute('SELECT organization_id FROM buyer_organization WHERE owner_user_id = ?', [ownerId]);
    await connection.execute('INSERT IGNORE INTO organization_member (organization_id, user_id, is_admin) VALUES (?, ?, TRUE)', [org.organization_id, ownerId]);
    await connection.execute('INSERT IGNORE INTO organization_jobsite (jobsite_id, organization_id) VALUES (?, ?)', [jobsiteId, org.organization_id]);
    const [[site]] = await connection.execute('SELECT organization_id FROM organization_jobsite WHERE jobsite_id = ?', [jobsiteId]);
    if (site.organization_id === org.organization_id) await connection.execute(`INSERT IGNORE INTO jobsite_role (jobsite_id, user_id, capability)
        SELECT jobsite_id, buyer_id, 'PURCHASER' FROM buyer_jobsite WHERE jobsite_id = ? AND buyer_id = ?`, [jobsiteId, ownerId]);
    return org.organization_id;
}

async function hasOrderCapability(connection, userId, orderId, capability) {
    const [[role]] = await connection.execute(`SELECT 1 FROM jobsite_role AS g
        JOIN organization_jobsite AS j ON j.jobsite_id = g.jobsite_id
        JOIN organization_member AS m ON m.organization_id = j.organization_id AND m.user_id = g.user_id
        JOIN purchase_order AS po ON po.jobsite_id = j.jobsite_id
        JOIN rfq_organization AS o ON o.rfq_id = po.rfq_id AND o.organization_id = j.organization_id
        WHERE po.po_id = ? AND g.user_id = ? AND g.capability = ?`, [orderId, userId, capability]);
    return Boolean(role);
}

function createOrganizationStore(pool) {
    return {
        async settings(userId) {
            const [sites] = await pool.execute(`SELECT j.jobsite_id, j.site_name, o.organization_name
                FROM organization_member AS m JOIN buyer_organization AS o ON o.organization_id = m.organization_id
                JOIN organization_jobsite AS managed ON managed.organization_id = o.organization_id
                JOIN jobsite AS j ON j.jobsite_id = managed.jobsite_id
                WHERE m.user_id = ? AND m.is_admin = TRUE ORDER BY o.organization_name, j.site_name`, [userId]);
            const [grants] = await pool.execute(`SELECT g.jobsite_id, j.site_name, g.user_id, a.email, g.capability
                FROM jobsite_role AS g JOIN organization_jobsite AS managed ON managed.jobsite_id = g.jobsite_id
                JOIN organization_member AS m ON m.organization_id = managed.organization_id
                JOIN app_user AS a ON a.user_id = g.user_id JOIN jobsite AS j ON j.jobsite_id = g.jobsite_id
                WHERE m.user_id = ? AND m.is_admin = TRUE ORDER BY j.site_name, a.email, g.capability`, [userId]);
            return { sites, grants };
        },
        async changeRole(adminId, jobsiteId, capability, { email, userId }) {
            const connection = await pool.getConnection();
            try {
                await connection.beginTransaction();
                const [[site]] = await connection.execute(`SELECT j.organization_id FROM organization_jobsite AS j
                    JOIN organization_member AS m ON m.organization_id = j.organization_id
                    WHERE j.jobsite_id = ? AND m.user_id = ? AND m.is_admin = TRUE FOR UPDATE OF j, m`, [jobsiteId, adminId]);
                if (!site) {
                    await connection.rollback();
                    return false;
                }
                if (email) {
                    const [[account]] = await connection.execute("SELECT user_id FROM app_user WHERE email = ? AND role = 'CONTRACTOR'", [email]);
                    if (!account) {
                        await connection.rollback();
                        return false;
                    }
                    await connection.execute('INSERT IGNORE INTO organization_member (organization_id, user_id) VALUES (?, ?)', [site.organization_id, account.user_id]);
                    if (capability === 'PURCHASER') await connection.execute('INSERT IGNORE INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?)', [account.user_id, jobsiteId]);
                    await connection.execute('INSERT IGNORE INTO jobsite_role (jobsite_id, user_id, capability) VALUES (?, ?, ?)', [jobsiteId, account.user_id, capability]);
                } else {
                    await connection.execute('DELETE FROM jobsite_role WHERE jobsite_id = ? AND user_id = ? AND capability = ?', [jobsiteId, userId, capability]);
                    if (capability === 'PURCHASER') await connection.execute('DELETE FROM buyer_jobsite WHERE jobsite_id = ? AND buyer_id = ?', [jobsiteId, userId]);
                }
                await connection.commit();
                return true;
            } catch (error) {
                await connection.rollback();
                throw error;
            } finally {
                connection.release();
            }
        },
    };
}

module.exports = { createOrganizationStore, provisionOrganization, hasOrderCapability };
