const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const { createApp } = require('../app');
const { createPool } = require('../db');
const { hashPassword } = require('../accounts');
const { demoAdminEmail } = require('../demo-workspaces');

test('Demo Admin sessions require explicit authorization and remain inside demo mode', async () => {
    const pool = createPool();
    const servers = [];
    const users = [];
    const nonce = randomBytes(8).toString('hex');
    const password = `test-admin-${nonce}`;
    const makeUser = async name => {
        const email = `${name}-${nonce}@example.test`;
        const [inserted] = await pool.execute(`INSERT INTO app_user (role, email, display_name, password_hash)
            VALUES ('CONTRACTOR', ?, ?, ?)`, [email, name, await hashPassword(password)]);
        users.push(inserted.insertId);
        return { id: inserted.insertId, email };
    };
    const startServer = async demoProvider => {
        const server = createApp(pool, { demoProvider }).listen(0, '127.0.0.1');
        servers.push(server);
        await once(server, 'listening');
        return server.address().port;
    };
    const request = (port, path, { cookie, body } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
        redirect: 'manual', method: body ? 'POST' : 'GET', body: body && new URLSearchParams(body), headers: cookie && { Cookie: cookie },
    });
    try {
        const admin = await makeUser('demo-admin');
        const regular = await makeUser('regular-contractor');
        await pool.execute('INSERT INTO demo_administrator (user_id) VALUES (?)', [admin.id]);
        const [demo, plain] = await Promise.all([startServer(true), startServer(false)]);
        assert.equal((await request(demo, '/register/contractor', { body: { email: demoAdminEmail,
            display_name: 'Unprivileged registrant', workspace_name: 'Private test site', password, password_confirmation: password } })).status, 409);
        const login = (port, user) => request(port, '/sign-in', { body: { email: user.email, password } });
        assert.equal((await login(plain, admin)).status, 401);
        const webAdmin = await login(demo, admin);
        assert.equal(webAdmin.status, 303);
        assert.equal(webAdmin.headers.get('location'), '/admin');
        const cookie = webAdmin.headers.get('set-cookie').split(';')[0];
        assert.match(await (await request(demo, '/admin', { cookie })).text(), /Demo Admin/);
        assert.equal((await request(plain, '/admin', { cookie })).headers.get('location'), '/sign-in');
        assert.equal((await request(demo, '/contractor', { cookie })).headers.get('location'), '/admin');
        assert.equal((await request(demo, '/admin/workspace', { cookie, body: { workspace: regular.id } })).status, 422);
        const standard = (await login(demo, regular)).headers.get('set-cookie').split(';')[0];
        assert.equal((await request(demo, '/admin', { cookie: standard })).status, 403);
        assert.equal((await request(demo, '/admin/workspace', { cookie: standard, body: { workspace: 'operator' } })).status, 403);
        await request(demo, '/sign-out', { cookie, body: {} });
        assert.equal((await request(demo, '/admin', { cookie })).headers.get('location'), '/sign-in');
    } finally {
        for (const server of servers) await new Promise(resolve => server.close(resolve));
        for (const id of users) await pool.execute('DELETE FROM app_user WHERE user_id = ?', [id]);
        await pool.end();
    }
});
