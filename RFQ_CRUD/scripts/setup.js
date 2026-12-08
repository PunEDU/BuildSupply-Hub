const fs = require('node:fs/promises');
const path = require('node:path');
const { createPool } = require('../db');
const { hashPassword } = require('../accounts');

async function setup() {
    const demo = process.argv.includes('--demo');
    const password = process.env.DEMO_PASSWORD;
    if (demo && (!password || password.length < 12 || password.length > 128)) {
        throw new Error('Set DEMO_PASSWORD to 12–128 characters before loading the demo accounts.');
    }
    const pool = createPool(process.env, { multipleStatements: true });
    try {
        const sqlDir = path.join(__dirname, '..', 'sql');
        await pool.query(await fs.readFile(path.join(sqlDir, 'schema.sql'), 'utf8'));
        const migrations = path.join(sqlDir, 'migrations');
        const filenames = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
        for (const filename of filenames) await pool.query(await fs.readFile(path.join(migrations, filename), 'utf8'));
        if (demo) await seedDemo(pool, password);
        console.log(demo ? 'Database and demo accounts are ready.' : 'Database is ready.');
    } finally {
        await pool.end();
    }
}

async function seedDemo(pool, password) {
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
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

setup().catch(error => { console.error(error.message); process.exitCode = 1; });
