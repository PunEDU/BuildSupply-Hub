const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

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

function createAccounts(pool) {
    return {
        async attachUser(req, res, next) {
            const token = readToken(req);
            if (token) {
                const [[user]] = await pool.execute(`SELECT u.user_id, u.display_name, u.role, u.supplier_company_id
                    FROM app_session AS s JOIN app_user AS u ON u.user_id = s.user_id
                    WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()`, [tokenHash(token)]);
                req.user = user;
                res.locals.user = user;
                res.locals.isContractor = user?.role === 'CONTRACTOR';
                res.locals.isSupplier = user?.role === 'SUPPLIER';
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
            const [[user]] = await pool.execute('SELECT user_id, role, password_hash FROM app_user WHERE email = ?', [email]);
            const [salt, expected] = user?.password_hash.split(':') || ['0'.repeat(32), Buffer.alloc(64).toString('base64url')];
            const calculated = await derive(password, salt, 64);
            const stored = Buffer.from(expected, 'base64url');
            if (stored.length !== calculated.length || !timingSafeEqual(stored, calculated) || !user) {
                return res.status(401).render('sign-in', { title: 'Sign in', email, error: 'The email or password is incorrect.' });
            }
            const previous = readToken(req);
            if (previous) await pool.execute('DELETE FROM app_session WHERE token_hash = ?', [tokenHash(previous)]);
            const token = randomBytes(32).toString('hex');
            await pool.execute(`INSERT INTO app_session (token_hash, user_id, expires_at)
                VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR))`, [tokenHash(token), user.user_id]);
            res.cookie(cookieName, token, { ...cookieOptions, maxAge: sessionHours * 3600_000 });
            return res.redirect(303, user.role === 'CONTRACTOR' ? '/contractor' : '/supplier');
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
        if (req.user.role !== role) return res.status(403).render('message', { title: 'Access denied', message: 'Your account cannot open this page.' });
        next();
    };
}

module.exports = { createAccounts, requireRole, hashPassword };
