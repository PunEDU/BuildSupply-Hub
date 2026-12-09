const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { positiveId, readFields } = require('../rfq-input');

const shelfPath = '/supplier/shelf';
const fields = ['kind', 'title', 'description', 'unit_label', 'indicative_price', 'availability'];
const maxImageBytes = 5 * 1024 * 1024;
const receiveImage = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxImageBytes, files: 1, fields: 8, parts: 10, fieldSize: 4096, fieldNameSize: 40, fieldNestingDepth: 0 },
}).single('image');

async function normalizeImage(buffer) {
    if (buffer.length < 12) return null;
    const jpeg = buffer.subarray(0, 3).toString('hex') === 'ffd8ff';
    const png = buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    const webp = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
    if (!jpeg && !png && !webp) return null;
    try {
        return await sharp(buffer, { limitInputPixels: 25_000_000, failOn: 'error' })
            .autoOrient().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toBuffer();
    } catch {
        return null;
    }
}

function listingInput(body) {
    const values = readFields(body, fields);
    const errors = {};
    if (!['GOODS', 'SERVICE'].includes(values.kind)) errors.kind = 'Choose goods or service.';
    if (!values.title || [...values.title].length > 120) errors.title = 'Enter a listing name of up to 120 characters.';
    if (!values.description || [...values.description].length > 1000) errors.description = 'Enter a description of up to 1,000 characters.';
    if ([...values.unit_label].length > 40) errors.unit_label = 'Use at most 40 characters for the pricing unit.';
    if ([...values.availability].length > 160) errors.availability = 'Use at most 160 characters for availability.';
    if (values.indicative_price && !/^\d{1,10}(\.\d{1,4})?$/.test(values.indicative_price)) {
        errors.indicative_price = 'Enter a non-negative price with up to 10 whole digits and 4 decimal places.';
    }
    return { values, errors, params: fields.map(key => values[key] || null) };
}

function createSupplierShelfRouter(store) {
    const router = express.Router();
    const conflict = res => res.status(409).render('message', {
        title: 'Listing changed', message: 'Return to My Shelf and reload the listing before trying again.',
    });
    router.param('listingId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.listing = id && await store.getOwned(req.user.supplier_company_id, id);
        if (!req.listing) return res.status(404).render('message', { title: 'Listing not found' });
        next();
    });

    function renderForm(res, { listing, values = listing || {}, errors = {}, status = 200, reselectImage = false } = {}) {
        return res.status(status).render('shelf-form', {
            title: listing ? 'Edit listing' : 'Add a listing',
            action: listing ? `${shelfPath}/${listing.listing_id}/edit` : shelfPath, listing, values, errors, reselectImage,
        });
    }

    function parseUpload(req, res, next) {
        receiveImage(req, res, error => {
            if (!error) return next();
            const tooLarge = error.code === 'LIMIT_FILE_SIZE';
            return renderForm(res, {
                listing: req.listing, values: readFields(req.body, fields), status: tooLarge ? 413 : 422,
                errors: { image: tooLarge ? 'Choose an image that is 5 MB or smaller.' : 'Submit the listing with a single image file.' },
            });
        });
    }

    router.get('/', async (req, res) => {
        res.render('supplier-shelf', { title: 'My Shelf', listings: await store.listOwned(req.user.supplier_company_id) });
    });
    router.get('/new', (_req, res) => renderForm(res));
    router.get('/:listingId/edit', (req, res) => renderForm(res, { listing: req.listing }));

    async function save(req, res) {
        const listing = req.listing;
        const version = positiveId(req.body?.lock_version);
        if (listing && version !== listing.lock_version) return conflict(res);
        const { values, errors, params } = listingInput(req.body);
        if (Object.keys(errors).length) return renderForm(res, { listing, values, errors, status: 422, reselectImage: Boolean(req.file) });
        const image = req.file && await normalizeImage(req.file.buffer);
        if (req.file && !image) return renderForm(res, { listing, values, status: 422,
            errors: { image: 'Choose a valid JPEG, PNG, or WebP image with at most 25 megapixels.' },
        });
        const companyId = req.user.supplier_company_id;
        if (listing) {
            if (!await store.update(companyId, listing.listing_id, version, params, image)) return conflict(res);
            return res.redirect(303, shelfPath);
        }
        const id = await store.create(companyId, params, image);
        return res.redirect(303, `${shelfPath}#listing-${id}`);
    }

    router.post('/', parseUpload, save);
    router.post('/:listingId/edit', parseUpload, save);
    router.post('/:listingId/visibility', async (req, res) => {
        const action = req.body?.action;
        if (!['publish', 'unpublish'].includes(action)) return res.status(422).render('message', { title: 'Invalid listing action' });
        const { listing_id: id } = req.listing;
        const stored = await store.setPublished(req.user.supplier_company_id, id, positiveId(req.body?.lock_version), action === 'publish');
        if (!stored) return conflict(res);
        return res.redirect(303, `${shelfPath}#listing-${id}`);
    });
    router.post('/:listingId/delete', async (req, res) => {
        const removed = await store.deleteDraft(req.user.supplier_company_id, req.listing.listing_id, positiveId(req.body?.lock_version));
        if (!removed) return conflict(res);
        return res.redirect(303, shelfPath);
    });

    return router;
}

function serveShelfImage(store) {
    return async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const id = positiveId(req.params.listingId);
        if (!id || !req.user) return res.sendStatus(404);
        const image = await store.getImage(id, req.user);
        if (!image) return res.sendStatus(404);
        return res.set('X-Content-Type-Options', 'nosniff').type('image/webp').send(image);
    };
}

module.exports = { createSupplierShelfRouter, serveShelfImage };
