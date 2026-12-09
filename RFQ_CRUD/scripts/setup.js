const fs = require('node:fs/promises');
const path = require('node:path');
const { createPool } = require('../db');
const { hashPassword } = require('../accounts');
const { provisionOrganization } = require('../organization-store');
const { demoAdminEmail, demoWorkspaces } = require('../demo-workspaces');

async function setup() {
    const demo = process.argv.includes('--demo');
    const password = process.env.DEMO_PASSWORD;
    const adminPassword = process.env.DEMO_ADMIN_PASSWORD;
    if (demo && (!password || password.length < 12 || password.length > 128)) {
        throw new Error('Set DEMO_PASSWORD to 12–128 characters before loading the demo accounts.');
    }
    if (demo && adminPassword && (adminPassword.length < 16 || adminPassword.length > 128 || adminPassword === password)) {
        throw new Error('Set a separate DEMO_ADMIN_PASSWORD of 16–128 characters for the demo administrator.');
    }
    const pool = createPool(process.env, { multipleStatements: true });
    try {
        const sqlDir = path.join(__dirname, '..', 'sql');
        await pool.query(await fs.readFile(path.join(sqlDir, 'schema.sql'), 'utf8'));
        const migrations = path.join(sqlDir, 'migrations');
        const filenames = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
        for (const filename of filenames) await pool.query(await fs.readFile(path.join(migrations, filename), 'utf8'));
        await backfillOrganizations(pool);
        await pool.execute(`INSERT IGNORE INTO rfq_organization (rfq_id, organization_id)
            SELECT r.rfq_id, j.organization_id FROM rfq AS r JOIN organization_jobsite AS j ON j.jobsite_id = r.jobsite_id
            JOIN buyer_organization AS org ON org.organization_id = j.organization_id AND org.owner_user_id = r.created_by_user_id`);
        if (demo) await seedDemo(pool, password, adminPassword);
        console.log(demo ? 'Database and demo accounts are ready.' : 'Database is ready.');
    } finally {
        await pool.end();
    }
}

async function backfillOrganizations(pool) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        // A pre-existing private site can be assigned to its existing purchaser. Shared legacy sites retain their current access.
        const [sites] = await connection.query(`SELECT b.jobsite_id, b.buyer_id, a.display_name FROM buyer_jobsite AS b
            JOIN app_user AS a ON a.user_id = b.buyer_id AND a.role = 'CONTRACTOR'
            LEFT JOIN organization_jobsite AS j ON j.jobsite_id = b.jobsite_id
            WHERE j.jobsite_id IS NULL AND (b.buyer_id = 1 OR NOT EXISTS (
                SELECT 1 FROM buyer_jobsite AS other WHERE other.jobsite_id = b.jobsite_id AND other.buyer_id <> b.buyer_id
            ))`);
        for (const site of sites) await provisionOrganization(connection, site.buyer_id, site.display_name, site.jobsite_id);
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function seedDemo(pool, password, adminPassword) {
    const accounts = [
        [1, 'contractor@example.test', 'Riverside Contractor', 'CONTRACTOR', null],
        [2, 'supplier-a@example.test', 'Harbor Materials', 'SUPPLIER', 'DEMO0001'],
        [3, 'supplier-b@example.test', 'Summit Supply', 'SUPPLIER', 'DEMO0002'],
    ];
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        await connection.execute("INSERT IGNORE INTO supplier (company_id, supplier_name) VALUES ('DEMO0001', 'Harbor Materials'), ('DEMO0002', 'Summit Supply')");
        for (const [id, email, displayName, role, companyId] of accounts) {
            const [existing] = await connection.execute('SELECT user_id, email, role, supplier_company_id FROM app_user WHERE user_id = ? OR email = ? FOR UPDATE', [id, email]);
            const [account] = existing;
            if (existing.length && (existing.length !== 1 || account.user_id !== id || account.email !== email ||
                account.role !== role || account.supplier_company_id !== companyId)) {
                throw new Error('A demo account ID or email already belongs to another user. Use a dedicated demo database.');
            }
            const hash = await hashPassword(password);
            if (account) await connection.execute('UPDATE app_user SET password_hash = ? WHERE user_id = ?', [hash, id]);
            else await connection.execute(`INSERT INTO app_user (user_id, email, display_name, password_hash, role, supplier_company_id)
                VALUES (?, ?, ?, ?, ?, ?)`, [id, email, displayName, hash, role, companyId]);
        }
        const [sites] = await connection.execute('SELECT jobsite_id FROM buyer_jobsite WHERE buyer_id = 1');
        for (const site of sites) {
            const [[registered]] = await connection.execute('SELECT jobsite_id FROM organization_jobsite WHERE jobsite_id = ?', [site.jobsite_id]);
            if (!registered) await provisionOrganization(connection, 1, 'Riverside Contractor', site.jobsite_id);
        }
        const [[organization]] = await connection.execute('SELECT organization_id FROM buyer_organization WHERE owner_user_id = 1');
        for (const [email, label, capability] of [
            ['approver@example.test', 'Riverside Purchase Approver', 'APPROVER'],
            ['receiver@example.test', 'Riverside Site Receiver', 'RECEIVER'],
            ['operator@example.test', 'BuildSupply Demo Operator', null],
        ]) {
            const [[account]] = await connection.execute('SELECT user_id, display_name, role FROM app_user WHERE email = ? FOR UPDATE', [email]);
            if (account && (account.display_name !== label || account.role !== 'CONTRACTOR')) throw new Error(`The demo email ${email} is already in use.`);
            const hash = await hashPassword(password);
            let actorId = account?.user_id;
            if (actorId) await connection.execute('UPDATE app_user SET password_hash = ? WHERE user_id = ?', [hash, actorId]);
            else {
                const [inserted] = await connection.execute(`INSERT INTO app_user (email, display_name, role, password_hash)
                    VALUES (?, ?, 'CONTRACTOR', ?)`, [email, label, hash]);
                actorId = inserted.insertId;
            }
            if (capability) {
                if (organization) {
                    await connection.execute('INSERT IGNORE INTO organization_member (organization_id, user_id) VALUES (?, ?)', [organization.organization_id, actorId]);
                    await connection.execute(`INSERT IGNORE INTO jobsite_role (jobsite_id, user_id, capability)
                        SELECT jobsite_id, ?, ? FROM organization_jobsite WHERE organization_id = ?`, [actorId, capability, organization.organization_id]);
                }
            } else await connection.execute('INSERT IGNORE INTO platform_operator (user_id) VALUES (?)', [actorId]);
        }
        await connection.execute(`INSERT IGNORE INTO provider_order_limit (provider_code, account_reference, currency_code,
                gross_order_limit, hub_fee_rate, valid_from, confirmed_at, evidence_reference, is_demo)
            VALUES ('DEMO', 'LOCAL-REVIEW', 'TWD', 100000, 0.025000, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 'LOCAL-DEMO-LIMIT', TRUE)`);
        for (const workspace of demoWorkspaces) {
            await connection.execute(`INSERT IGNORE INTO demo_workspace (workspace_key, user_id)
                SELECT ?, user_id FROM app_user WHERE email = ?`, [workspace.key, workspace.email]);
        }
        if (adminPassword) {
            const [[account]] = await connection.execute(`SELECT u.user_id, (a.user_id IS NOT NULL) AS is_demo_admin
                FROM app_user AS u LEFT JOIN demo_administrator AS a ON a.user_id = u.user_id WHERE u.email = ? FOR UPDATE OF u`, [demoAdminEmail]);
            if (account && !account.is_demo_admin) throw new Error('The demo administrator email is already in use.');
            const hash = await hashPassword(adminPassword);
            if (account) {
                await connection.execute('UPDATE app_user SET password_hash = ? WHERE user_id = ?', [hash, account.user_id]);
                await connection.execute('DELETE FROM app_session WHERE user_id = ?', [account.user_id]);
            } else {
                const [inserted] = await connection.execute(`INSERT INTO app_user (email, display_name, role, password_hash)
                    VALUES (?, 'Demo Admin', 'CONTRACTOR', ?)`, [demoAdminEmail, hash]);
                await connection.execute('INSERT INTO demo_administrator (user_id) VALUES (?)', [inserted.insertId]);
            }
        }
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

setup().catch(error => { console.error(error.message); process.exitCode = 1; });
