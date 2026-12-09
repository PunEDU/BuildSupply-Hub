const { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { provisionOrganization } = require('./organization-store');
const { inTransaction } = require('./db');
const { demoAdminEmail, demoWorkspaces } = require('./demo-workspaces');

const derive = promisify(scrypt);
const cookieName = 'buildsupply_session';
const sessionHours = 8;
const cookieOptions = { httpOnly: true, sameSite: 'strict', path: '/' };
const tokenPattern = /^[a-f0-9]{64}$/;
const tokenHash = token => createHash('sha256').update(token).digest('hex');

async function hashPassword(password) {
    const salt = randomBytes(16).toString('hex');
    const hash = await derive(password, salt, 64);
    return `${salt}:${hash.toString('base64url')}`;
}

function readToken(req) {
    const value = req.get('cookie')?.split(';').map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    return tokenPattern.test(value || '') ? value : null;
}

async function issueSession(connection, userId) {
    const token = randomBytes(32).toString('hex');
    await connection.execute(`INSERT INTO app_session (token_hash, user_id, expires_at)
        VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR))`, [tokenHash(token), userId]);
    return token;
}

function finishSignIn(res, role, token, demoAdmin = false) {
    res.cookie(cookieName, token, { ...cookieOptions, maxAge: sessionHours * 3600_000 });
    return res.redirect(303, demoAdmin ? '/admin' : role === 'CONTRACTOR' ? '/contractor' : '/supplier');
}

async function createCompany(connection, name) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const id = randomInt(36 ** 8).toString(36).toUpperCase().padStart(8, '0');
        try {
            await connection.execute('INSERT INTO supplier (company_id, supplier_name) VALUES (?, ?)', [id, name]);
            return id;
        } catch (error) {
            if (error.code !== 'ER_DUP_ENTRY') throw error;
        }
    }
    throw new Error('Could not allocate a company reference.');
}

async function createPrivateJobsite(connection, userId, name) {
    let result;
    try {
        [result] = await connection.execute('INSERT INTO jobsite (site_name) VALUES (?)', [name]);
    } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        // Retain the requested label and distinguish it from existing private jobsites.
        const reference = ` (${randomBytes(6).toString('hex').toUpperCase()})`;
        const uniqueName = [...name].slice(0, 120 - reference.length).join('') + reference;
        [result] = await connection.execute('INSERT INTO jobsite (site_name) VALUES (?)', [uniqueName]);
    }
    await connection.execute('INSERT INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?)', [userId, result.insertId]);
    return result.insertId;
}

function createAccounts(pool, { demoAdminEnabled = false } = {}) {
    return {
        async attachUser(req, res, next) {
            const token = readToken(req);
            if (token) {
                const [[session]] = await pool.execute(`SELECT u.user_id, u.display_name, u.role, u.supplier_company_id,
                        admin.user_id AS admin_id, ctx.actor_user_id AS acting_id,
                        EXISTS (SELECT 1 FROM organization_member AS m WHERE m.user_id = u.user_id AND m.is_admin) AS is_org_admin,
                        EXISTS (SELECT 1 FROM platform_operator AS o WHERE o.user_id = u.user_id) AS is_operator
                    FROM app_session AS s LEFT JOIN demo_administrator AS admin ON admin.user_id = s.user_id
                    LEFT JOIN demo_admin_context AS ctx ON ctx.token_hash = s.token_hash AND admin.user_id IS NOT NULL
                    JOIN app_user AS u ON u.user_id = COALESCE(ctx.actor_user_id, s.user_id)
                    WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP() AND (? OR admin.user_id IS NULL)`, [tokenHash(token), demoAdminEnabled]);
                const { admin_id, acting_id, ...user } = session || {};
                req.demoAdmin = admin_id;
                req.demoActor = acting_id;
                res.locals.demoAdmin = admin_id;
                res.locals.demoActor = acting_id;
                req.user = session ? user : undefined;
                res.locals.user = req.user;
                res.locals.isContractor = user.role === 'CONTRACTOR';
                res.locals.isSupplier = user.role === 'SUPPLIER';
            }
            res.set('Cache-Control', 'no-store');
            next();
        },
        async signIn(req, res) {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            const password = req.body?.password;
            if (!email || email.length > 254 || typeof password !== 'string' || !password || password.length > 128) {
                return res.status(422).render('sign-in', { title: 'Sign in', email, error: 'Enter your email and password.' });
            }
            const [[user]] = await pool.execute(`SELECT u.user_id, u.role, u.password_hash, (a.user_id IS NOT NULL) AS is_demo_admin
                FROM app_user AS u LEFT JOIN demo_administrator AS a ON a.user_id = u.user_id WHERE u.email = ?`, [email]);
            const [salt, expected] = user?.password_hash.split(':') || ['0'.repeat(32), Buffer.alloc(64).toString('base64url')];
            const calculated = await derive(password, salt, 64);
            const stored = Buffer.from(expected, 'base64url');
            if (stored.length !== calculated.length || !timingSafeEqual(stored, calculated) || !user || (user.is_demo_admin && !demoAdminEnabled)) {
                return res.status(401).render('sign-in', { title: 'Sign in', email, error: 'The email or password is incorrect.' });
            }
            const previous = readToken(req);
            if (previous) await pool.execute('DELETE FROM app_session WHERE token_hash = ?', [tokenHash(previous)]);
            return finishSignIn(res, user.role, await issueSession(pool, user.user_id), user.is_demo_admin);
        },
        async demoWorkspaceList(req, res) {
            if (!req.user) return res.redirect(303, '/sign-in');
            if (!req.demoAdmin) return res.status(403).render('message', { title: 'Demo Admin access required' });
            const [rows] = await pool.execute('SELECT workspace_key, user_id FROM demo_workspace');
            const actors = new Map(rows.map(row => [row.workspace_key, row.user_id]));
            const workspaces = demoWorkspaces.filter(workspace => actors.has(workspace.key)).map(workspace => ({
                ...workspace, active: actors.get(workspace.key) === req.demoActor,
            }));
            return res.render('demo-admin', { title: 'Demo Admin', workspaces });
        },
        async switchDemoWorkspace(req, res) {
            if (!req.demoAdmin) return res.status(403).render('message', { title: 'Demo Admin access required' });
            const workspace = demoWorkspaces.find(option => option.key === req.body?.workspace);
            if (!workspace) return res.status(422).render('message', { title: 'Choose an available demo workspace' });
            const hash = tokenHash(readToken(req));
            const switched = await inTransaction(pool, async connection => {
                const [[session]] = await connection.execute(`SELECT s.token_hash FROM app_session AS s
                    JOIN demo_administrator AS a ON a.user_id = s.user_id
                    WHERE s.token_hash = ? AND s.user_id = ? AND s.expires_at > UTC_TIMESTAMP() FOR UPDATE OF s`, [hash, req.demoAdmin]);
                if (!session) return false;
                const [[actor]] = await connection.execute('SELECT user_id FROM demo_workspace WHERE workspace_key = ?', [workspace.key]);
                if (!actor) return false;
                await connection.execute(`INSERT INTO demo_admin_context (token_hash, actor_user_id) VALUES (?, ?) AS choice
                    ON DUPLICATE KEY UPDATE actor_user_id = choice.actor_user_id`, [hash, actor.user_id]);
                return true;
            });
            return res.redirect(303, switched ? workspace.href : '/admin');
        },
        async register(role, { email, display_name, password, workspace_name }) {
            if (email === demoAdminEmail || demoWorkspaces.some(workspace => workspace.email === email)) return null;
            const passwordHash = await hashPassword(password);
            const connection = await pool.getConnection();
            let token;
            try {
                await connection.beginTransaction();
                const companyId = role === 'SUPPLIER' ? await createCompany(connection, workspace_name) : null;
                let account;
                try {
                    [account] = await connection.execute(`INSERT INTO app_user (email, display_name, password_hash, role, supplier_company_id)
                        VALUES (?, ?, ?, ?, ?)`, [email, display_name, passwordHash, role, companyId]);
                } catch (error) {
                    if (error.code !== 'ER_DUP_ENTRY') throw error;
                    await connection.rollback();
                    return null;
                }
                const userId = account.insertId;
                if (userId < 4) throw new Error('Run npm run setup to reserve the demo account IDs before registering.');
                if (role === 'CONTRACTOR') {
                    const siteId = await createPrivateJobsite(connection, userId, workspace_name);
                    await provisionOrganization(connection, userId, display_name, siteId);
                }
                token = await issueSession(connection, userId);
                await connection.commit();
            } catch (error) {
                await connection.rollback();
                throw error;
            } finally {
                connection.release();
            }
            return token;
        },
        async signOut(req, res) {
            const token = readToken(req);
            if (token) await pool.execute('DELETE FROM app_session WHERE token_hash = ?', [tokenHash(token)]);
            res.clearCookie(cookieName, cookieOptions);
            return res.redirect(303, '/sign-in');
        },
    };
}

function requireRole(role) {
    return (req, res, next) => {
        if (!req.user) return res.redirect(303, '/sign-in');
        if (req.demoAdmin && !req.demoActor) return res.redirect(303, '/admin');
        if (req.user.role !== role) return res.status(403).render('message', { title: 'Access denied', message: 'Your account cannot open this page.' });
        next();
    };
}

module.exports = { createAccounts, requireRole, hashPassword, finishSignIn };
