// @ts-nocheck — large SQLite bootstrap script; TS misparses SQL inside template literals.
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');
const pii = require('./pii-crypto');

const dbPath = path.join(__dirname, 'eyup_portal.db');
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');

db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT,
        role TEXT NOT NULL CHECK(role IN ('customer','dj','admin')),
        first_name TEXT,
        last_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        email_verified_at TEXT
    );

    CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT NOT NULL,
        venue TEXT NOT NULL DEFAULT '',
        service TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('confirmed','pending','cancelled')),
        reference TEXT NOT NULL UNIQUE,
        contact_name TEXT NOT NULL DEFAULT '',
        notes_from_company TEXT,
        dj_briefing TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_bookings_customer_start ON bookings(customer_id, start_datetime);
    CREATE INDEX IF NOT EXISTS idx_bookings_start ON bookings(start_datetime);

    CREATE TABLE IF NOT EXISTS booking_assignments (
        booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        dj_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (booking_id, dj_user_id)
    );

    CREATE TABLE IF NOT EXISTS customer_booking_preferences (
        customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        hidden_from_dashboard INTEGER NOT NULL DEFAULT 0 CHECK(hidden_from_dashboard IN (0,1)),
        PRIMARY KEY (customer_id, booking_id)
    );

    CREATE TABLE IF NOT EXISTS booking_customer_notes (
        customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        body TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (customer_id, booking_id)
    );

    CREATE TABLE IF NOT EXISTS customer_account_notes (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_account_notes_customer ON customer_account_notes(customer_id, sort_order);

    CREATE TABLE IF NOT EXISTS music_plans (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        booking_id TEXT REFERENCES bookings(id) ON DELETE CASCADE,
        payload TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS booking_crew_notes (
        booking_id TEXT PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
        author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        body TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS booking_dj_tracks (
        booking_id TEXT PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
        author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        tracks TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
`);

// Partial uniques for music_plans (one default + one per booking)
try {
    db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_music_plan_customer_default
        ON music_plans(customer_id) WHERE booking_id IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_music_plan_customer_booking
        ON music_plans(customer_id, booking_id) WHERE booking_id IS NOT NULL;
    `);
} catch (e) {
    /* indexes may exist */
}

// Booking deposit & extensions (SQLite ALTER IF NOT EXISTS pattern)
try {
    db.exec(`ALTER TABLE bookings ADD COLUMN deposit_paid INTEGER NOT NULL DEFAULT 0`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE bookings ADD COLUMN deposit_amount REAL`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE bookings ADD COLUMN deposit_currency TEXT DEFAULT 'GBP'`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE bookings ADD COLUMN deposit_paid_at TEXT`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE bookings ADD COLUMN deposit_note TEXT`);
} catch (e) {
    /* exists */
}

db.exec(`
    CREATE TABLE IF NOT EXISTS booking_payments (
        id TEXT PRIMARY KEY,
        booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('deposit','balance','full','other')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','paid','failed','refunded','cancelled')),
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'GBP',
        stripe_checkout_session_id TEXT,
        stripe_payment_intent_id TEXT,
        stripe_payment_link_id TEXT,
        paid_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        metadata TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_booking_payments_customer ON booking_payments(customer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_booking_payments_booking ON booking_payments(booking_id, created_at DESC);
`);

try {
    db.exec(`ALTER TABLE booking_payments ADD COLUMN payment_email_sent_at TEXT`);
} catch (e) {
    /* exists */
}

try {
    db.exec(`ALTER TABLE users ADD COLUMN require_password_setup INTEGER NOT NULL DEFAULT 0`);
} catch (e) {
    /* exists */
}

/** Spec v1.1 — users (contact parity, roster, admins) */
const userExtCols = [
    'ALTER TABLE users ADD COLUMN phone TEXT',
    'ALTER TABLE users ADD COLUMN capabilities TEXT',
    'ALTER TABLE users ADD COLUMN account_manager_user_id TEXT REFERENCES users(id)',
    'ALTER TABLE users ADD COLUMN disabled_at TEXT',
    'ALTER TABLE users ADD COLUMN allow_photos_social_media INTEGER',
    'ALTER TABLE users ADD COLUMN allow_videos_social_media INTEGER'
];
for (const stmt of userExtCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

/** Booking contact-form parity + lead fields */
const bookingExtCols = [
    'ALTER TABLE bookings ADD COLUMN guest_count_range TEXT',
    'ALTER TABLE bookings ADD COLUMN event_type TEXT',
    'ALTER TABLE bookings ADD COLUMN services_required TEXT',
    'ALTER TABLE bookings ADD COLUMN enquiry_message TEXT',
    'ALTER TABLE bookings ADD COLUMN hear_about TEXT',
    'ALTER TABLE bookings ADD COLUMN newsletter_opt_in INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE bookings ADD COLUMN lead_metadata TEXT'
];
for (const stmt of bookingExtCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

try {
    db.exec(`ALTER TABLE bookings ADD COLUMN requests_event_slug TEXT`);
} catch (e) {
    /* exists */
}

/** Crew assignment labels (spec §4.3) */
const assignExtCols = [
    'ALTER TABLE booking_assignments ADD COLUMN crew_role_label TEXT',
    'ALTER TABLE booking_assignments ADD COLUMN crew_capabilities TEXT'
];
for (const stmt of assignExtCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

try {
    db.exec(`ALTER TABLE users ADD COLUMN pii_ciphertext TEXT`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE bookings ADD COLUMN booking_pii_ciphertext TEXT`);
} catch (e) {
    /* exists */
}

try {
    db.exec(`ALTER TABLE bookings ADD COLUMN completed_at TEXT`);
} catch (e) {
    /* exists */
}

const zohoUserCols = [
    'ALTER TABLE users ADD COLUMN zoho_contact_id TEXT',
    'ALTER TABLE users ADD COLUMN zoho_contact_synced_at TEXT',
    'ALTER TABLE users ADD COLUMN zoho_contact_sync_error TEXT'
];
for (const stmt of zohoUserCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

const zohoBookingCols = [
    'ALTER TABLE bookings ADD COLUMN deposit_due_at TEXT',
    'ALTER TABLE bookings ADD COLUMN balance_due_at TEXT',
    'ALTER TABLE bookings ADD COLUMN zoho_deposit_invoice_id TEXT',
    'ALTER TABLE bookings ADD COLUMN zoho_balance_invoice_id TEXT',
    'ALTER TABLE bookings ADD COLUMN zoho_full_invoice_id TEXT',
    'ALTER TABLE bookings ADD COLUMN zoho_estimate_id TEXT',
    'ALTER TABLE bookings ADD COLUMN zoho_estimate_synced_at TEXT',
    'ALTER TABLE bookings ADD COLUMN zoho_estimate_sync_error TEXT'
];
for (const stmt of zohoBookingCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

const zohoPaymentCols = [
    'ALTER TABLE booking_payments ADD COLUMN zoho_invoice_id TEXT',
    'ALTER TABLE booking_payments ADD COLUMN zoho_payment_id TEXT',
    'ALTER TABLE booking_payments ADD COLUMN zoho_payment_synced_at TEXT',
    'ALTER TABLE booking_payments ADD COLUMN zoho_sync_error TEXT'
];
for (const stmt of zohoPaymentCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

const zohoCatalogCols = [
    'ALTER TABLE catalog_products ADD COLUMN zoho_item_id TEXT',
    'ALTER TABLE catalog_products ADD COLUMN zoho_item_synced_at TEXT',
    'ALTER TABLE catalog_products ADD COLUMN zoho_item_sync_error TEXT'
];
for (const stmt of zohoCatalogCols) {
    try {
        db.exec(stmt);
    } catch (e) {
        /* exists */
    }
}

db.exec(`
    CREATE TABLE IF NOT EXISTS portal_zoho_oauth (
        id TEXT PRIMARY KEY CHECK (id = 'default'),
        refresh_token TEXT,
        connected_at TEXT,
        connected_by_user_id TEXT REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS portal_oauth_states (
        id TEXT PRIMARY KEY,
        purpose TEXT NOT NULL,
        state_hash TEXT NOT NULL,
        admin_user_id TEXT NOT NULL REFERENCES users(id),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_portal_oauth_states_hash ON portal_oauth_states(purpose, state_hash);
    CREATE INDEX IF NOT EXISTS idx_portal_oauth_states_expires ON portal_oauth_states(expires_at);

    CREATE TABLE IF NOT EXISTS admin_audit_log (
        id TEXT PRIMARY KEY,
        admin_user_id TEXT NOT NULL REFERENCES users(id),
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT,
        details TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log(created_at);

    CREATE TABLE IF NOT EXISTS portal_magic_login_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_portal_magic_login_hash ON portal_magic_login_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_portal_magic_login_user ON portal_magic_login_tokens(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS portal_password_reset_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_portal_password_reset_hash ON portal_password_reset_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_portal_password_reset_user ON portal_password_reset_tokens(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS portal_site_settings (
        id TEXT PRIMARY KEY DEFAULT 'default' CHECK (id = 'default'),
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_by_user_id TEXT REFERENCES users(id)
    );
`);

db.prepare(`
    INSERT OR IGNORE INTO portal_site_settings (id, payload_json, updated_at)
    VALUES ('default', '{}', datetime('now'))
`).run();

db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_products (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        pricing_model TEXT NOT NULL DEFAULT 'hourly'
            CHECK(pricing_model IN ('hourly','flat','unit')),
        standalone_rate REAL NOT NULL DEFAULT 0,
        minimum_hours REAL,
        currency TEXT NOT NULL DEFAULT 'GBP',
        capability_code TEXT,
        allows_addons INTEGER NOT NULL DEFAULT 1 CHECK(allows_addons IN (0,1)),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
        addon_only INTEGER NOT NULL DEFAULT 0 CHECK(addon_only IN (0,1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        product_type TEXT NOT NULL DEFAULT 'general',
        image_url TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_catalog_products_active_sort ON catalog_products(is_active, sort_order, name);

    CREATE TABLE IF NOT EXISTS catalog_product_addons (
        parent_product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
        addon_product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
        addon_rate REAL NOT NULL DEFAULT 0,
        addon_pricing_model TEXT CHECK(
            addon_pricing_model IS NULL OR addon_pricing_model IN ('hourly','flat','unit')
        ),
        PRIMARY KEY (parent_product_id, addon_product_id),
        CHECK (parent_product_id != addon_product_id)
    );

    CREATE TABLE IF NOT EXISTS booking_line_items (
        id TEXT PRIMARY KEY,
        booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES catalog_products(id),
        parent_line_item_id TEXT REFERENCES booking_line_items(id) ON DELETE CASCADE,
        pricing_context TEXT NOT NULL DEFAULT 'standalone'
            CHECK(pricing_context IN ('standalone','addon')),
        quantity REAL NOT NULL DEFAULT 1,
        hours REAL,
        unit_rate REAL NOT NULL DEFAULT 0,
        discount_type TEXT NOT NULL DEFAULT 'none'
            CHECK(discount_type IN ('none','percent','fixed')),
        discount_value REAL NOT NULL DEFAULT 0,
        line_subtotal REAL NOT NULL DEFAULT 0,
        label TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_booking_line_items_booking ON booking_line_items(booking_id, sort_order);

    CREATE TABLE IF NOT EXISTS enquiries (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'new'
            CHECK(status IN ('new','read','quoted','converted','archived')),
        first_name TEXT NOT NULL,
        last_name TEXT NOT NULL,
        email TEXT NOT NULL COLLATE NOCASE,
        phone TEXT,
        event_type TEXT,
        event_date TEXT,
        guest_count_range TEXT,
        venue TEXT,
        message TEXT,
        hear_about TEXT,
        newsletter_opt_in INTEGER NOT NULL DEFAULT 0 CHECK(newsletter_opt_in IN (0,1)),
        services_required TEXT,
        quote_line_items TEXT,
        quote_subtotal REAL,
        quote_total REAL,
        lead_metadata TEXT,
        admin_notes TEXT,
        booking_id TEXT REFERENCES bookings(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_enquiries_status_created ON enquiries(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_enquiries_email ON enquiries(email);

    CREATE TABLE IF NOT EXISTS catalog_availability_blocks (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_catalog_availability_product ON catalog_availability_blocks(product_id, start_datetime);

    CREATE TABLE IF NOT EXISTS catalog_vouchers (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL COLLATE NOCASE,
        channel TEXT NOT NULL DEFAULT 'inflatables' CHECK(channel IN ('events','inflatables')),
        discount_percent REAL NOT NULL DEFAULT 0,
        product_ids_json TEXT,
        applies_to TEXT,
        invalid_message TEXT,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
        max_redemptions INTEGER,
        redemption_count INTEGER NOT NULL DEFAULT 0,
        customer_emails_json TEXT,
        valid_from TEXT,
        valid_until TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(code, channel)
    );

    CREATE TABLE IF NOT EXISTS site_media_assets (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL DEFAULT 'general'
            CHECK(category IN ('products','news','gallery','general')),
        title TEXT NOT NULL DEFAULT '',
        alt_text TEXT NOT NULL DEFAULT '',
        storage_path TEXT NOT NULL,
        byte_size INTEGER,
        mime_type TEXT,
        uploaded_by_user_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_site_media_category_created
        ON site_media_assets(category, created_at DESC);
`);

try {
    db.exec(`ALTER TABLE catalog_products ADD COLUMN minimum_hours REAL`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE catalog_products ADD COLUMN product_type TEXT NOT NULL DEFAULT 'general'`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE catalog_products ADD COLUMN image_url TEXT`);
} catch (e) {
    /* exists */
}
try {
    db.exec(
        `ALTER TABLE catalog_products ADD COLUMN addon_only INTEGER NOT NULL DEFAULT 0 CHECK(addon_only IN (0,1))`
    );
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE catalog_products ADD COLUMN additional_hourly_rate REAL`);
} catch (e) {
    /* exists */
}
try {
    db.exec(`ALTER TABLE catalog_products ADD COLUMN product_metadata_json TEXT`);
} catch (e) {
    /* exists */
}

function normalizeVoucherChannel(raw) {
    const s = String(raw || '')
        .trim()
        .toLowerCase();
    if (s === 'events' || s === 'eyup_events' || s === 'eyup_events_website') return 'events';
    return 'inflatables';
}

function migrateCatalogVouchersChannel() {
    try {
        db.exec(
            `ALTER TABLE catalog_vouchers ADD COLUMN channel TEXT NOT NULL DEFAULT 'inflatables'`
        );
    } catch (e) {
        /* exists */
    }
    const tableSql = db
        .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='catalog_vouchers'`)
        .get();
    if (!tableSql || !tableSql.sql) return;
    if (String(tableSql.sql).includes('UNIQUE(code, channel)')) return;
    if (!/code TEXT NOT NULL UNIQUE/i.test(String(tableSql.sql))) return;
    db.exec(`
        BEGIN;
        CREATE TABLE catalog_vouchers_migrate (
            id TEXT PRIMARY KEY,
            code TEXT NOT NULL COLLATE NOCASE,
            channel TEXT NOT NULL DEFAULT 'inflatables' CHECK(channel IN ('events','inflatables')),
            discount_percent REAL NOT NULL DEFAULT 0,
            product_ids_json TEXT,
            applies_to TEXT,
            invalid_message TEXT,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(code, channel)
        );
        INSERT INTO catalog_vouchers_migrate (
            id, code, channel, discount_percent, product_ids_json, applies_to, invalid_message, is_active, created_at, updated_at
        )
        SELECT id, code, COALESCE(channel, 'inflatables'), discount_percent, product_ids_json, applies_to, invalid_message, is_active, created_at, updated_at
        FROM catalog_vouchers;
        DROP TABLE catalog_vouchers;
        ALTER TABLE catalog_vouchers_migrate RENAME TO catalog_vouchers;
        COMMIT;
    `);
}

migrateCatalogVouchersChannel();

function migrateCatalogVouchersExtendedFields() {
    const columns = [
        ['max_redemptions', 'INTEGER'],
        ['redemption_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['customer_emails_json', 'TEXT'],
        ['valid_from', 'TEXT'],
        ['valid_until', 'TEXT']
    ];
    columns.forEach(([name, type]) => {
        try {
            db.exec(`ALTER TABLE catalog_vouchers ADD COLUMN ${name} ${type}`);
        } catch (e) {
            /* exists */
        }
    });
}

migrateCatalogVouchersExtendedFields();

function parseProductMetadataJson(raw) {
    if (raw == null || String(raw).trim() === '') return {};
    try {
        const o = JSON.parse(String(raw));
        return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch {
        return {};
    }
}

function normalizeProductMetadata(input) {
    const src = input && typeof input === 'object' ? input : {};
    const out = {};
    if (src.filter_group != null && String(src.filter_group).trim()) {
        out.filter_group = String(src.filter_group).trim().slice(0, 64);
    }
    if (Array.isArray(src.highlights)) {
        out.highlights = src.highlights
            .map((h) => String(h).trim())
            .filter(Boolean)
            .slice(0, 24);
    }
    if (src.specs && typeof src.specs === 'object' && !Array.isArray(src.specs)) {
        const specs = {};
        for (const [k, v] of Object.entries(src.specs)) {
            if (k == null || v == null) continue;
            const key = String(k).trim().slice(0, 64);
            if (!key) continue;
            specs[key] = String(v).trim().slice(0, 500);
        }
        if (Object.keys(specs).length) out.specs = specs;
    }
    if (src.pipa_hub_asset_id != null && String(src.pipa_hub_asset_id).trim()) {
        out.pipa_hub_asset_id = String(src.pipa_hub_asset_id).trim().slice(0, 128);
    }
    if (src.addon_selection != null && String(src.addon_selection).trim()) {
        const mode = String(src.addon_selection).trim().toLowerCase();
        if (mode === 'single' || mode === 'multi') out.addon_selection = mode;
    }
    if (src.extras_label != null && String(src.extras_label).trim()) {
        out.extras_label = String(src.extras_label).trim().slice(0, 120);
    }
    if (src.extras_note != null && String(src.extras_note).trim()) {
        out.extras_note = String(src.extras_note).trim().slice(0, 500);
    }
    return Object.keys(out).length ? out : null;
}

function additionalHourlyRateFromInput(raw) {
    if (raw == null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

function productMetadataJsonFromInput(row) {
    const meta = normalizeProductMetadata({
        filter_group: row.filter_group,
        highlights: row.highlights,
        specs: row.specs,
        pipa_hub_asset_id: row.pipa_hub_asset_id,
        addon_selection: row.addon_selection,
        extras_label: row.extras_label,
        extras_note: row.extras_note
    });
    return meta ? JSON.stringify(meta) : null;
}

function parseJsonStringArray(raw) {
    if (raw == null || String(raw).trim() === '') return [];
    try {
        const parsed = JSON.parse(String(raw));
        return Array.isArray(parsed) ? parsed.map((x) => String(x).trim()).filter(Boolean) : [];
    } catch {
        return [];
    }
}

function resolveCatalogProductIdRef(ref) {
    const key = String(ref || '').trim();
    if (!key) return null;
    const byId = db.prepare('SELECT id FROM catalog_products WHERE id = ?').get(key);
    if (byId) return byId.id;
    const byCode = db
        .prepare('SELECT id FROM catalog_products WHERE code = ? COLLATE NOCASE')
        .get(key.toLowerCase());
    return byCode ? byCode.id : null;
}

function resolveCatalogProductIdRefs(refs) {
    const out = [];
    const seen = new Set();
    (Array.isArray(refs) ? refs : []).forEach((ref) => {
        const id = resolveCatalogProductIdRef(ref);
        if (id && !seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    });
    return out;
}

function materializeAvailabilityBlockRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        product_id: row.product_id,
        start: row.start_datetime,
        end: row.end_datetime,
        reason: row.reason || null,
        start_datetime: row.start_datetime,
        end_datetime: row.end_datetime,
        created_at: row.created_at,
        updated_at: row.updated_at
    };
}

function parseCustomerEmailsJson(raw) {
    if (raw == null || String(raw).trim() === '') return [];
    try {
        const parsed = JSON.parse(String(raw));
        if (!Array.isArray(parsed)) return [];
        return parsed.map((e) => normalizeEmail(e)).filter(Boolean);
    } catch {
        return String(raw)
            .split(/[,;\n]+/)
            .map((e) => normalizeEmail(e))
            .filter(Boolean);
    }
}

function materializeCatalogVoucherRow(row) {
    if (!row) return null;
    const product_ids = parseJsonStringArray(row.product_ids_json);
    const customer_emails = parseCustomerEmailsJson(row.customer_emails_json);
    const maxRedemptions =
        row.max_redemptions != null && Number.isFinite(Number(row.max_redemptions))
            ? Number(row.max_redemptions)
            : null;
    return {
        id: row.id,
        code: row.code,
        channel: normalizeVoucherChannel(row.channel || 'inflatables'),
        discount_percent: Number(row.discount_percent) || 0,
        product_ids,
        applies_to: row.applies_to || null,
        invalid_message: row.invalid_message || null,
        is_active: row.is_active === 1,
        max_redemptions: maxRedemptions,
        redemption_count: Number(row.redemption_count) || 0,
        customer_emails,
        valid_from: row.valid_from || null,
        valid_until: row.valid_until || null,
        created_at: row.created_at,
        updated_at: row.updated_at
    };
}

function enrichCatalogProductFields(out, row) {
    const meta = parseProductMetadataJson(row.product_metadata_json);
    out.additional_hourly_rate = additionalHourlyRateFromInput(row.additional_hourly_rate);
    out.filter_group = meta.filter_group || null;
    out.highlights = Array.isArray(meta.highlights) ? meta.highlights : [];
    out.specs = meta.specs && typeof meta.specs === 'object' ? meta.specs : {};
    out.pipa_hub_asset_id = meta.pipa_hub_asset_id || null;
    out.addon_selection = meta.addon_selection || null;
    out.extras_label = meta.extras_label || null;
    out.extras_note = meta.extras_note || null;
    return out;
}

const {
    normalizeProductType,
    labelForProductType,
    sortOrderForProductType,
    listKnownProductTypes,
    resolveCatalogImageUrl,
    normalizeCatalogImageStorage,
    normalizeProductImageStorage,
    resolveProductImagePublicUrl,
    inferProductType,
    publicCatalogImageUrl
} = require('../portal/catalog-product-types');
const {
    resolveSiteMediaPublicUrl,
    normalizeSiteMediaStorage
} = require('../portal/site-media-urls');
const catalogPricing = require('../portal/catalog-pricing');

function repairStoredCatalogImageUrls() {
    try {
        const rows = db
            .prepare(
                `SELECT id, image_url FROM catalog_products WHERE image_url IS NOT NULL AND trim(image_url) != ''`
            )
            .all();
        const fix = db.prepare(`UPDATE catalog_products SET image_url = ? WHERE id = ?`);
        let changed = 0;
        for (const row of rows) {
            const normalized = normalizeCatalogImageStorage(row.image_url);
            if (normalized && normalized !== row.image_url) {
                fix.run(normalized, row.id);
                changed += 1;
            }
        }
        if (changed > 0) {
            console.log(`[portal] Normalized ${changed} catalog product image_url value(s) to /uploads/catalog/…`);
        }
    } catch (e) {
        console.warn('[portal] catalog image_url repair skipped', e.message);
    }
}

repairStoredCatalogImageUrls();

function clampHoursToProductMinimum(product, hours) {
    const min =
        product && product.minimum_hours != null && Number.isFinite(Number(product.minimum_hours))
            ? Number(product.minimum_hours)
            : 0;
    let h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) {
        h = min > 0 ? min : 0;
    } else if (min > 0 && h < min) {
        h = min;
    }
    return h;
}

function computeCatalogLineSubtotal(params, productRow = null) {
    if (productRow) {
        return catalogPricing.computeLineSubtotal(productRow, params);
    }
    return catalogPricing.computeLineSubtotal({}, params);
}

function materializeCatalogProduct(row, { addons = null, resolveImage = false } = {}) {
    if (!row) return row;
    const storedType = normalizeProductType(row.product_type);
    const effectiveType = inferProductType({
        product_type: row.product_type,
        capability_code: row.capability_code,
        code: row.code,
        name: row.name
    });
    const out = {
        ...row,
        product_type: storedType,
        product_type_effective: effectiveType,
        product_type_label: labelForProductType(
            storedType !== 'general' ? storedType : effectiveType
        ),
        allows_addons: row.allows_addons === 1,
        is_active: row.is_active === 1,
        addon_only: row.addon_only === 1,
        image_url: normalizeProductImageStorage(row.image_url),
        image_url_public: row.image_url ? resolveProductImagePublicUrl(row.image_url) : null
    };
    if (resolveImage && out.image_url) {
        out.image_url = out.image_url_public;
    }
    if (addons != null) out.addons = addons;
    enrichCatalogProductFields(out, row);
    return out;
}

function nowIso() {
    return new Date().toISOString();
}

function uuid() {
    return crypto.randomUUID();
}

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function permissionBoolFromDb(v) {
    if (v === null || v === undefined) return null;
    return v === 1 || v === true;
}

function customerMediaPermissionsFromUser(user) {
    if (!user) {
        return { allow_photos_social_media: null, allow_videos_social_media: null };
    }
    return {
        allow_photos_social_media: permissionBoolFromDb(user.allow_photos_social_media),
        allow_videos_social_media: permissionBoolFromDb(user.allow_videos_social_media),
    };
}

function getUserRawById(uid) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
}

function getBookingRawById(bookingId) {
    return db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
}

function materializeUser(row) {
    if (!row) return row;
    if (pii.isEnabled() && row.pii_ciphertext && String(row.pii_ciphertext).startsWith(pii.PREFIX)) {
        const d = pii.decryptUserBlob(row.pii_ciphertext);
        if (d) {
            return {
                ...row,
                email: d.email,
                first_name: d.first_name ?? null,
                last_name: d.last_name ?? null,
                phone: d.phone ?? null
            };
        }
    }
    return row;
}

function materializeBooking(row) {
    if (!row) return row;
    if (pii.isEnabled() && row.booking_pii_ciphertext && String(row.booking_pii_ciphertext).startsWith(pii.PREFIX)) {
        const d = pii.decryptBookingBlob(row.booking_pii_ciphertext);
        if (d) {
            return {
                ...row,
                contact_name: d.contact_name != null ? d.contact_name : row.contact_name,
                enquiry_message: d.enquiry_message != null ? d.enquiry_message : row.enquiry_message,
                hear_about: d.hear_about != null ? d.hear_about : row.hear_about
            };
        }
    }
    return row;
}

function emailStorageKey(normalizedEmail) {
    if (!pii.isEnabled()) return normalizedEmail;
    return pii.stableEmailId(normalizedEmail);
}

function migrateLegacyPortalPiiAtRest() {
    if (!pii.isEnabled()) return;
    const run = () => {
        const userRows = db
            .prepare(
                `SELECT id, email, first_name, last_name, phone, pii_ciphertext FROM users
                 WHERE (pii_ciphertext IS NULL OR trim(pii_ciphertext) = '') AND instr(email, '@') > 0`
            )
            .all();
        for (const r of userRows) {
            const em = String(r.email || '').trim();
            if (!em.includes('@')) continue;
            const norm = normalizeEmail(em);
            const sid = pii.stableEmailId(norm);
            const blob = pii.encryptUserBlob({
                email: norm,
                first_name: r.first_name,
                last_name: r.last_name,
                phone: r.phone != null ? String(r.phone).trim() : null
            });
            db.prepare(
                `UPDATE users SET email = ?, first_name = NULL, last_name = NULL, phone = NULL, pii_ciphertext = ?, updated_at = ? WHERE id = ?`
            ).run(sid, blob, nowIso(), r.id);
        }

        const bookingRows = db
            .prepare(
                `SELECT id, contact_name, enquiry_message, hear_about, booking_pii_ciphertext FROM bookings
                 WHERE booking_pii_ciphertext IS NULL OR trim(booking_pii_ciphertext) = ''`
            )
            .all();
        for (const r of bookingRows) {
            const cn = r.contact_name != null ? String(r.contact_name) : '';
            const en = r.enquiry_message != null ? String(r.enquiry_message) : '';
            const hb = r.hear_about != null ? String(r.hear_about) : '';
            if (!cn.trim() && !en.trim() && !hb.trim()) continue;
            const blob = pii.encryptBookingBlob({
                contact_name: cn,
                enquiry_message: en || null,
                hear_about: hb || null
            });
            db.prepare(
                `UPDATE bookings SET booking_pii_ciphertext = ?, contact_name = '', enquiry_message = NULL, hear_about = NULL, updated_at = ? WHERE id = ?`
            ).run(blob, nowIso(), r.id);
        }

        const notes = db.prepare(`SELECT customer_id, booking_id, body FROM booking_customer_notes`).all();
        for (const r of notes) {
            if (!r.body || String(r.body).startsWith(pii.PREFIX)) continue;
            db.prepare(`UPDATE booking_customer_notes SET body = ? WHERE customer_id = ? AND booking_id = ?`).run(
                pii.encryptString(r.body),
                r.customer_id,
                r.booking_id
            );
        }

        const accountNotes = db.prepare(`SELECT id, body FROM customer_account_notes`).all();
        for (const r of accountNotes) {
            if (!r.body || String(r.body).startsWith(pii.PREFIX)) continue;
            db.prepare(`UPDATE customer_account_notes SET body = ? WHERE id = ?`).run(pii.encryptString(r.body), r.id);
        }

        const plans = db.prepare(`SELECT id, payload FROM music_plans`).all();
        for (const r of plans) {
            if (!r.payload || String(r.payload).startsWith(pii.PREFIX)) continue;
            db.prepare(`UPDATE music_plans SET payload = ?, updated_at = ? WHERE id = ?`).run(
                pii.encryptString(r.payload),
                nowIso(),
                r.id
            );
        }
    };
    db.transaction(run)();
}

migrateLegacyPortalPiiAtRest();

if (process.env.NODE_ENV === 'production' && !pii.isEnabled()) {
    console.warn(
        '[portal] Production: PORTAL_PII_ENCRYPTION_KEY is unset — customer portal PII stays plaintext in SQLite. Set a 32-byte key (hex or base64).'
    );
}

function hashMagicLoginToken(plain) {
    return crypto.createHash('sha256').update(String(plain), 'utf8').digest('hex');
}

const portalDb = {
    db,

    createMagicLoginToken(userId, ttlMinutes) {
        const uid = String(userId || '').trim();
        if (!uid) return null;
        const rawTtl = ttlMinutes != null ? Number(ttlMinutes) : NaN;
        const envTtl = parseInt(process.env.PORTAL_MAGIC_LINK_TTL_MINUTES || '4320', 10);
        const ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : envTtl;
        const plain = crypto.randomBytes(32).toString('base64url');
        const id = uuid();
        const expiresAt = new Date(Date.now() + ttl * 60 * 1000).toISOString();
        db.prepare(
            `INSERT INTO portal_magic_login_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)`
        ).run(id, uid, hashMagicLoginToken(plain), expiresAt);
        return { token: plain, expires_at: expiresAt };
    },

    consumeMagicLoginToken(plainToken) {
        const plain = String(plainToken || '').trim();
        if (!plain) return null;
        const hash = hashMagicLoginToken(plain);
        const row = db
            .prepare(
                `SELECT id, user_id, expires_at, used_at FROM portal_magic_login_tokens WHERE token_hash = ?`
            )
            .get(hash);
        if (!row || row.used_at) return null;
        if (new Date(row.expires_at).getTime() < Date.now()) return null;
        db.prepare(`UPDATE portal_magic_login_tokens SET used_at = ? WHERE id = ?`).run(
            nowIso(),
            row.id
        );
        return { userId: row.user_id };
    },

    createPasswordResetToken(userId, ttlMinutes) {
        const uid = String(userId || '').trim();
        if (!uid) return null;
        const rawTtl = ttlMinutes != null ? Number(ttlMinutes) : NaN;
        const envTtl = parseInt(process.env.PORTAL_PASSWORD_RESET_TTL_MINUTES || '60', 10);
        const ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : envTtl;
        const now = nowIso();
        db.prepare(
            `UPDATE portal_password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL`
        ).run(now, uid);
        const plain = crypto.randomBytes(32).toString('base64url');
        const id = uuid();
        const expiresAt = new Date(Date.now() + ttl * 60 * 1000).toISOString();
        db.prepare(
            `INSERT INTO portal_password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)`
        ).run(id, uid, hashMagicLoginToken(plain), expiresAt);
        return { token: plain, expires_at: expiresAt };
    },

    consumePasswordResetToken(plainToken) {
        const plain = String(plainToken || '').trim();
        if (!plain) return null;
        const hash = hashMagicLoginToken(plain);
        const row = db
            .prepare(
                `SELECT id, user_id, expires_at, used_at FROM portal_password_reset_tokens WHERE token_hash = ?`
            )
            .get(hash);
        if (!row || row.used_at) return null;
        if (new Date(row.expires_at).getTime() < Date.now()) return null;
        db.prepare(`UPDATE portal_password_reset_tokens SET used_at = ? WHERE id = ?`).run(
            nowIso(),
            row.id
        );
        return { userId: row.user_id };
    },

    createUser({ email, passwordHash, role, firstName, lastName, phone, capabilities, accountManagerUserId }) {
        const id = uuid();
        const em = normalizeEmail(email);
        const capJson =
            capabilities != null ? (typeof capabilities === 'string' ? capabilities : JSON.stringify(capabilities)) : null;
        const tel = phone != null && String(phone).trim() ? String(phone).trim() : null;
        const key = emailStorageKey(em);
        if (pii.isEnabled()) {
            const blob = pii.encryptUserBlob({
                email: em,
                first_name: firstName || null,
                last_name: lastName || null,
                phone: tel
            });
            db.prepare(`
                INSERT INTO users (id, email, password_hash, role, first_name, last_name, phone, capabilities, account_manager_user_id, pii_ciphertext, updated_at)
                VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)
            `).run(id, key, passwordHash ?? null, role, capJson, accountManagerUserId || null, blob, nowIso());
        } else {
            db.prepare(`
                INSERT INTO users (id, email, password_hash, role, first_name, last_name, phone, capabilities, account_manager_user_id, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                id,
                key,
                passwordHash ?? null,
                role,
                firstName || null,
                lastName || null,
                tel,
                capJson,
                accountManagerUserId || null,
                nowIso()
            );
        }
        return id;
    },

    getUserByEmail(email) {
        const em = normalizeEmail(email);
        return materializeUser(db.prepare('SELECT * FROM users WHERE email = ?').get(emailStorageKey(em)));
    },

    getUserById(id) {
        return materializeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    },

    appendAudit(adminUserId, action, entityType, entityId, detailsObj) {
        db.prepare(`
            INSERT INTO admin_audit_log (id, admin_user_id, action, entity_type, entity_id, details, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            uuid(),
            adminUserId,
            action,
            entityType,
            entityId || null,
            JSON.stringify(detailsObj || {}),
            nowIso()
        );
    },

    getSiteSettingsRow() {
        return db
            .prepare(
                `SELECT payload_json, updated_at, updated_by_user_id FROM portal_site_settings WHERE id = 'default'`
            )
            .get();
    },

    saveSiteSettings(payloadJson, adminUserId) {
        db.prepare(`
            UPDATE portal_site_settings
            SET payload_json = ?, updated_at = datetime('now'), updated_by_user_id = ?
            WHERE id = 'default'
        `).run(payloadJson, adminUserId || null);
    },

    getZohoOAuthCredentials() {
        try {
            return db
                .prepare(
                    "SELECT refresh_token, connected_at, connected_by_user_id, updated_at FROM portal_zoho_oauth WHERE id = 'default'"
                )
                .get();
        } catch (err) {
            if (err && (err.code === 'SQLITE_ERROR' || String(err.message || '').includes('no such table'))) {
                return null;
            }
            throw err;
        }
    },

    saveZohoRefreshToken(refreshToken, adminUserId) {
        const now = nowIso();
        db.prepare(
            `INSERT INTO portal_zoho_oauth (id, refresh_token, connected_at, connected_by_user_id, updated_at)
             VALUES ('default', ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               refresh_token = excluded.refresh_token,
               connected_at = excluded.connected_at,
               connected_by_user_id = excluded.connected_by_user_id,
               updated_at = excluded.updated_at`
        ).run(refreshToken, now, adminUserId, now);
    },

    clearZohoRefreshToken() {
        const now = nowIso();
        try {
            return (
                db.prepare(
                    "UPDATE portal_zoho_oauth SET refresh_token = NULL, connected_at = NULL, connected_by_user_id = NULL, updated_at = ? WHERE id = 'default'"
                ).run(now).changes > 0
            );
        } catch (err) {
            if (err && (err.code === 'SQLITE_ERROR' || String(err.message || '').includes('no such table'))) {
                return false;
            }
            throw err;
        }
    },

    createOAuthState({ id, purpose, state_hash, admin_user_id, expires_at }) {
        db.prepare(
            'INSERT INTO portal_oauth_states (id, purpose, state_hash, admin_user_id, expires_at) VALUES (?, ?, ?, ?, ?)'
        ).run(id, purpose, state_hash, admin_user_id, expires_at);
    },

    getOAuthStateByHash(stateHash, purpose) {
        return db
            .prepare('SELECT * FROM portal_oauth_states WHERE state_hash = ? AND purpose = ?')
            .get(stateHash, purpose);
    },

    deleteOAuthState(id) {
        return db.prepare('DELETE FROM portal_oauth_states WHERE id = ?').run(id).changes > 0;
    },

    purgeExpiredOAuthStates() {
        return db.prepare('DELETE FROM portal_oauth_states WHERE expires_at < ?').run(nowIso()).changes;
    },

    countActiveAdmins() {
        return db.prepare(`
            SELECT COUNT(*) AS c FROM users
            WHERE role = 'admin' AND (disabled_at IS NULL OR trim(disabled_at) = '')
        `).get().c;
    },

    /**
     * Self-service portal account deletion after router-level password / confirmation checks.
     * — Customers with any booking row are rejected (preserve business records; contact support).
     * — DJs with a non-cancelled assignment on a booking ending in the future (or ongoing) are rejected.
     * — Last active admin cannot be removed.
     * — Clears `admin_audit_log` and `users.account_manager_user_id` references before DELETE.
     */
    deleteSelfServiceUser(userId) {
        const raw = getUserRawById(userId);
        if (!raw) return { error: 'not_found', message: 'User not found' };
        const user = materializeUser(raw);

        const isActiveAdmin =
            user.role === 'admin' && (user.disabled_at == null || String(user.disabled_at).trim() === '');
        if (isActiveAdmin && this.countActiveAdmins() <= 1) {
            return {
                error: 'last_admin',
                message: 'Cannot delete the last active admin account'
            };
        }

        if (user.role === 'customer') {
            const { c } = db.prepare(`SELECT COUNT(1) AS c FROM bookings WHERE customer_id = ?`).get(userId);
            if (c > 0) {
                return {
                    error: 'customer_has_bookings',
                    message:
                        'This account has booking history and cannot be deleted automatically. Contact support to close your account.'
                };
            }
        }

        if (user.role === 'dj') {
            const { c } = db.prepare(
                `SELECT COUNT(1) AS c FROM booking_assignments ba
                 JOIN bookings b ON b.id = ba.booking_id
                 WHERE ba.dj_user_id = ? AND b.end_datetime >= ? AND b.status != 'cancelled'`
            ).get(userId, nowIso());
            if (c > 0) {
                return {
                    error: 'dj_has_upcoming',
                    message:
                        'You have upcoming event assignments; contact your coordinator before deleting your account.'
                };
            }
        }

        const run = () => {
            db.prepare(`DELETE FROM admin_audit_log WHERE admin_user_id = ?`).run(userId);
            db.prepare(`UPDATE users SET account_manager_user_id = NULL WHERE account_manager_user_id = ?`).run(userId);
            db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
        };
        db.transaction(run)();

        return { ok: true };
    },

    listUsers({ role, q, limit = 50, offset = 0 }) {
        const lim = Math.min(Number(limit) || 50, 200);
        const off = Number(offset) || 0;
        const qTrim = q && String(q).trim() ? String(q).trim() : '';
        const baseSelect = `
            SELECT id, email, phone, role, first_name, last_name, capabilities, account_manager_user_id,
                   disabled_at, email_verified_at, created_at, updated_at, pii_ciphertext
            FROM users WHERE 1=1
        `;

        if (pii.isEnabled() && qTrim) {
            let sql = baseSelect;
            const params = [];
            if (role === 'crew') {
                sql += " AND role IN ('dj', 'admin')";
            } else if (role) {
                sql += ' AND role = ?';
                params.push(role);
            }
            sql += ' ORDER BY datetime(created_at) DESC LIMIT 3000';
            const needle = qTrim.toLowerCase();
            const rows = db.prepare(sql).all(...params);
            const filtered = rows
                .map((r) => materializeUser(r))
                .filter((u) => {
                    const em = String(u.email || '').toLowerCase();
                    const fn = String(u.first_name || '').toLowerCase();
                    const ln = String(u.last_name || '').toLowerCase();
                    const ph = String(u.phone || '').toLowerCase();
                    return em.includes(needle) || fn.includes(needle) || ln.includes(needle) || ph.includes(needle);
                });
            return filtered.slice(off, off + lim);
        }

        let sql = baseSelect;
        const params = [];
        if (role === 'crew') {
            sql += " AND role IN ('dj', 'admin')";
        } else if (role) {
            sql += ' AND role = ?';
            params.push(role);
        }
        if (qTrim && !pii.isEnabled()) {
            const like = `%${qTrim.toLowerCase()}%`;
            sql +=
                " AND (LOWER(email) LIKE ? OR IFNULL(LOWER(first_name), '') LIKE ? OR IFNULL(LOWER(last_name), '') LIKE ? OR IFNULL(LOWER(phone), '') LIKE ?)";
            params.push(like, like, like, like);
        }
        sql += ' ORDER BY datetime(created_at) DESC LIMIT ? OFFSET ?';
        params.push(lim, off);
        return db.prepare(sql).all(...params).map((r) => materializeUser(r));
    },

    updateUserPatch(userId, patch) {
        const allowed = [
            'first_name',
            'last_name',
            'phone',
            'email',
            'password_hash',
            'role',
            'capabilities',
            'account_manager_user_id',
            'disabled_at',
            'email_verified_at',
            'allow_photos_social_media',
            'allow_videos_social_media',
            'require_password_setup'
        ];
        const keys = Object.keys(patch).filter((k) => allowed.includes(k));
        if (keys.length === 0) return false;
        const raw = getUserRawById(userId);
        if (!raw) return false;

        if (!pii.isEnabled()) {
            const setClause = [];
            const values = [];
            const nextPatch = { ...patch };
            if (nextPatch.capabilities != null && typeof nextPatch.capabilities !== 'string') {
                nextPatch.capabilities = JSON.stringify(nextPatch.capabilities);
            }
            if (nextPatch.email != null) {
                nextPatch.email = normalizeEmail(nextPatch.email);
            }
            for (const [key, value] of Object.entries(nextPatch)) {
                if (!allowed.includes(key)) continue;
                setClause.push(`${key} = ?`);
                if (key === 'allow_photos_social_media' || key === 'allow_videos_social_media') {
                    values.push(
                        value === null || value === undefined
                            ? null
                            : value
                              ? 1
                              : 0
                    );
                } else if (key === 'require_password_setup') {
                    values.push(value ? 1 : 0);
                } else {
                    values.push(value === undefined ? null : value);
                }
            }
            if (setClause.length === 0) return false;
            setClause.push('updated_at = ?');
            values.push(nowIso());
            values.push(userId);
            const stmt = db.prepare(`UPDATE users SET ${setClause.join(', ')} WHERE id = ?`);
            return stmt.run(...values).changes > 0;
        }

        const u = materializeUser(raw);
        const nextCaps =
            patch.capabilities !== undefined
                ? patch.capabilities == null
                    ? null
                    : typeof patch.capabilities === 'string'
                      ? patch.capabilities
                      : JSON.stringify(patch.capabilities)
                : raw.capabilities;
        const nextEmail = patch.email !== undefined ? normalizeEmail(patch.email) : u.email;
        const nextPhotos =
            patch.allow_photos_social_media !== undefined
                ? patch.allow_photos_social_media === null
                    ? null
                    : patch.allow_photos_social_media
                      ? 1
                      : 0
                : raw.allow_photos_social_media ?? null;
        const nextVideos =
            patch.allow_videos_social_media !== undefined
                ? patch.allow_videos_social_media === null
                    ? null
                    : patch.allow_videos_social_media
                      ? 1
                      : 0
                : raw.allow_videos_social_media ?? null;
        const blob = pii.encryptUserBlob({
            email: nextEmail,
            first_name: patch.first_name !== undefined ? patch.first_name : u.first_name,
            last_name: patch.last_name !== undefined ? patch.last_name : u.last_name,
            phone:
                patch.phone !== undefined
                    ? patch.phone != null && String(patch.phone).trim()
                        ? String(patch.phone).trim()
                        : null
                    : u.phone != null
                      ? String(u.phone).trim()
                      : null
        });

        db.prepare(`
            UPDATE users SET
              email = ?,
              password_hash = ?,
              role = ?,
              capabilities = ?,
              account_manager_user_id = ?,
              disabled_at = ?,
              email_verified_at = ?,
              first_name = NULL,
              last_name = NULL,
              phone = NULL,
              allow_photos_social_media = ?,
              allow_videos_social_media = ?,
              pii_ciphertext = ?,
              updated_at = ?
            WHERE id = ?
        `).run(
            emailStorageKey(nextEmail),
            patch.password_hash !== undefined ? patch.password_hash : raw.password_hash,
            patch.role !== undefined ? patch.role : raw.role,
            nextCaps ?? null,
            patch.account_manager_user_id !== undefined ? patch.account_manager_user_id : raw.account_manager_user_id,
            patch.disabled_at !== undefined ? patch.disabled_at : raw.disabled_at,
            patch.email_verified_at !== undefined ? patch.email_verified_at : raw.email_verified_at,
            nextPhotos,
            nextVideos,
            blob,
            nowIso(),
            userId
        );
        return true;
    },

    /** Find or create customer by email for admin/internal booking flows */
    upsertCustomerForBooking({ email, first_name: firstName, last_name: lastName, phone, account_manager_user_id: am }) {
        const existing = portalDb.getUserByEmail(email);
        if (existing) {
            if (existing.role !== 'customer') {
                return { error: 'email_in_use_non_customer', user: existing };
            }
            return { error: null, user: existing, created: false };
        }
        const id = uuid();
        const em = normalizeEmail(email);
        const capJson = null;
        const tel = phone != null ? String(phone).trim() : null;
        const key = emailStorageKey(em);
        if (pii.isEnabled()) {
            const blob = pii.encryptUserBlob({
                email: em,
                first_name: firstName || null,
                last_name: lastName || null,
                phone: tel
            });
            db.prepare(`
                INSERT INTO users (id, email, password_hash, role, first_name, last_name, phone, capabilities, account_manager_user_id, pii_ciphertext, updated_at)
                VALUES (?, ?, NULL, 'customer', NULL, NULL, NULL, ?, ?, ?, ?)
            `).run(id, key, capJson, am || null, blob, nowIso());
        } else {
            db.prepare(`
                INSERT INTO users (id, email, password_hash, role, first_name, last_name, phone, capabilities, account_manager_user_id, updated_at)
                VALUES (?, ?, NULL, 'customer', ?, ?, ?, ?, ?, ?)
            `).run(id, key, firstName || null, lastName || null, tel, capJson, am || null, nowIso());
        }
        return { error: null, user: portalDb.getUserById(id), created: true };
    },

    updateUserZohoSync(userId, patch = {}) {
        const allowed = ['zoho_contact_id', 'zoho_contact_synced_at', 'zoho_contact_sync_error'];
        const setClause = [];
        const values = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
            setClause.push(`${key} = ?`);
            values.push(patch[key] === undefined ? null : patch[key]);
        }
        if (setClause.length === 0) return false;
        setClause.push('updated_at = ?');
        values.push(nowIso());
        values.push(userId);
        return db.prepare(`UPDATE users SET ${setClause.join(', ')} WHERE id = ?`).run(...values).changes > 0;
    },

    updateBookingZohoInvoice(bookingId, kind, invoiceId) {
        const col =
            kind === 'deposit'
                ? 'zoho_deposit_invoice_id'
                : kind === 'balance'
                  ? 'zoho_balance_invoice_id'
                  : kind === 'full'
                    ? 'zoho_full_invoice_id'
                    : null;
        if (!col) return false;
        return db
            .prepare(`UPDATE bookings SET ${col} = ?, updated_at = ? WHERE id = ?`)
            .run(invoiceId || null, nowIso(), bookingId).changes > 0;
    },

    getBookingZohoInvoiceId(booking, kind) {
        if (!booking) return null;
        if (kind === 'deposit') return booking.zoho_deposit_invoice_id || null;
        if (kind === 'balance') return booking.zoho_balance_invoice_id || null;
        if (kind === 'full') return booking.zoho_full_invoice_id || null;
        return null;
    },

    updateBookingZohoEstimate(bookingId, patch = {}) {
        const allowed = ['zoho_estimate_id', 'zoho_estimate_synced_at', 'zoho_estimate_sync_error'];
        const setClause = [];
        const values = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
            setClause.push(`${key} = ?`);
            values.push(patch[key] === undefined ? null : patch[key]);
        }
        if (setClause.length === 0) return false;
        setClause.push('updated_at = ?');
        values.push(nowIso());
        values.push(bookingId);
        return db
            .prepare(`UPDATE bookings SET ${setClause.join(', ')} WHERE id = ?`)
            .run(...values).changes > 0;
    },

    updateCatalogProductZoho(productId, patch = {}) {
        const allowed = ['zoho_item_id', 'zoho_item_synced_at', 'zoho_item_sync_error'];
        const setClause = [];
        const values = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
            setClause.push(`${key} = ?`);
            values.push(patch[key] === undefined ? null : patch[key]);
        }
        if (setClause.length === 0) return false;
        setClause.push('updated_at = ?');
        values.push(nowIso());
        values.push(productId);
        return db
            .prepare(`UPDATE catalog_products SET ${setClause.join(', ')} WHERE id = ?`)
            .run(...values).changes > 0;
    },

    listBookingsPendingZohoEstimate() {
        return db
            .prepare(
                `SELECT b.* FROM bookings b
                 WHERE b.status != 'cancelled'
                   AND (b.deposit_paid IS NULL OR b.deposit_paid = 0)
                   AND (b.zoho_estimate_id IS NULL OR trim(b.zoho_estimate_id) = '')
                   AND EXISTS (
                     SELECT 1 FROM booking_line_items li
                     WHERE li.booking_id = b.id AND li.line_subtotal > 0
                   )
                 ORDER BY b.created_at DESC`
            )
            .all()
            .map((row) => materializeBooking(row));
    },

    updateBookingPaymentZoho(paymentId, patch = {}) {
        const allowed = [
            'zoho_invoice_id',
            'zoho_payment_id',
            'zoho_payment_synced_at',
            'zoho_sync_error'
        ];
        const setClause = [];
        const values = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
            setClause.push(`${key} = ?`);
            values.push(patch[key] === undefined ? null : patch[key]);
        }
        if (setClause.length === 0) return false;
        setClause.push('updated_at = ?');
        values.push(nowIso());
        values.push(paymentId);
        return db
            .prepare(`UPDATE booking_payments SET ${setClause.join(', ')} WHERE id = ?`)
            .run(...values).changes > 0;
    },

    getCustomerMediaPermissions(customerId) {
        return customerMediaPermissionsFromUser(portalDb.getUserById(customerId));
    },

    updateUserTimestamp(id) {
        db.prepare('UPDATE users SET updated_at = ? WHERE id = ?').run(nowIso(), id);
    },

    /** @param {string} customerId */
    getCustomerBookingsUpcoming(customerId) {
        const now = nowIso();
        return db
            .prepare(`
            SELECT b.* FROM bookings b
            LEFT JOIN customer_booking_preferences p
              ON p.customer_id = b.customer_id AND p.booking_id = b.id
            WHERE b.customer_id = ?
              AND b.end_datetime >= ?
              AND b.status != 'cancelled'
              AND (p.hidden_from_dashboard IS NULL OR p.hidden_from_dashboard = 0)
            ORDER BY b.start_datetime ASC
        `)
            .all(customerId, now)
            .map((b) => materializeBooking(b));
    },

    /** Past bookings for customer portal history (ended by time, any status). */
    getCustomerBookingsPast(customerId) {
        const now = nowIso();
        return db
            .prepare(`
            SELECT b.* FROM bookings b
            WHERE b.customer_id = ?
              AND b.end_datetime < ?
            ORDER BY b.start_datetime DESC
        `)
            .all(customerId, now)
            .map((b) => materializeBooking(b));
    },

    getBookingById(id) {
        return materializeBooking(db.prepare('SELECT * FROM bookings WHERE id = ?').get(id));
    },

    isBookingHidden(customerId, bookingId) {
        const row = db.prepare(`
            SELECT hidden_from_dashboard FROM customer_booking_preferences
            WHERE customer_id = ? AND booking_id = ?
        `).get(customerId, bookingId);
        return row && row.hidden_from_dashboard === 1;
    },

    setBookingHidden(customerId, bookingId, hidden) {
        db.prepare(`
            INSERT INTO customer_booking_preferences (customer_id, booking_id, hidden_from_dashboard)
            VALUES (?, ?, ?)
            ON CONFLICT(customer_id, booking_id) DO UPDATE SET hidden_from_dashboard = excluded.hidden_from_dashboard
        `).run(customerId, bookingId, hidden ? 1 : 0);
    },

    getCustomerBookingNote(customerId, bookingId) {
        const row = db.prepare(`
            SELECT body, updated_at FROM booking_customer_notes WHERE customer_id = ? AND booking_id = ?
        `).get(customerId, bookingId);
        if (!row) return row;
        return { ...row, body: pii.decryptStringMaybe(row.body) };
    },

    upsertCustomerBookingNote(customerId, bookingId, body) {
        const t = nowIso();
        const storedBody = pii.isEnabled() ? pii.encryptString(body) : body;
        db.prepare(`
            INSERT INTO booking_customer_notes (customer_id, booking_id, body, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(customer_id, booking_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at
        `).run(customerId, bookingId, storedBody, t);
    },

    getAccountNotes(customerId) {
        const rows = db.prepare(`
            SELECT id, sort_order, body FROM customer_account_notes WHERE customer_id = ? ORDER BY sort_order ASC, id ASC
        `).all(customerId);
        return rows.map((r) => ({ ...r, body: pii.decryptStringMaybe(r.body) }));
    },

    replaceAccountNotes(customerId, lines) {
        const del = db.prepare('DELETE FROM customer_account_notes WHERE customer_id = ?');
        const ins = db.prepare(`
            INSERT INTO customer_account_notes (id, customer_id, sort_order, body) VALUES (?, ?, ?, ?)
        `);
        db.transaction(() => {
            del.run(customerId);
            lines.forEach((body, i) => {
                const line = String(body);
                const stored = pii.isEnabled() ? pii.encryptString(line) : line;
                ins.run(uuid(), customerId, i, stored);
            });
        })();
    },

    getMusicPlanRow(customerId, bookingIdNull) {
        let row = null;
        if (bookingIdNull == null) {
            row = db.prepare('SELECT * FROM music_plans WHERE customer_id = ? AND booking_id IS NULL').get(customerId);
        } else {
            row = db.prepare('SELECT * FROM music_plans WHERE customer_id = ? AND booking_id = ?').get(
                customerId,
                bookingIdNull
            );
        }
        if (!row) return row;
        return { ...row, payload: pii.decryptStringMaybe(row.payload) };
    },

    upsertMusicPlan(customerId, bookingIdNull, payloadObj) {
        const plainJson = JSON.stringify(payloadObj || {});
        const payload = pii.isEnabled() ? pii.encryptString(plainJson) : plainJson;
        const t = nowIso();
        const existing = bookingIdNull == null
            ? db.prepare('SELECT id FROM music_plans WHERE customer_id = ? AND booking_id IS NULL').get(customerId)
            : db.prepare('SELECT id FROM music_plans WHERE customer_id = ? AND booking_id = ?').get(customerId, bookingIdNull);
        if (existing) {
            db.prepare('UPDATE music_plans SET payload = ?, updated_at = ? WHERE id = ?').run(payload, t, existing.id);
            return existing.id;
        }
        const id = uuid();
        db.prepare(`
            INSERT INTO music_plans (id, customer_id, booking_id, payload, updated_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(id, customerId, bookingIdNull, payload, t);
        return id;
    },

    /** DJ: upcoming assigned bookings + this crew member's assignment row */
    getDjUpcomingBookings(djUserId) {
        const now = nowIso();
        return db.prepare(`
            SELECT b.*,
                   a.crew_role_label AS assignment_crew_role_label,
                   a.crew_capabilities AS assignment_crew_capabilities_json
            FROM bookings b
            INNER JOIN booking_assignments a ON a.booking_id = b.id AND a.dj_user_id = ?
            WHERE b.end_datetime >= ? AND b.status != 'cancelled'
            ORDER BY b.start_datetime ASC
        `).all(djUserId, now).map((row) => {
            const { assignment_crew_role_label: lab, assignment_crew_capabilities_json: caps, ...rest } = row;
            return {
                ...materializeBooking(rest),
                assignment_crew_role_label: lab,
                assignment_crew_capabilities_json: caps
            };
        });
    },

    getAssignmentForDj(bookingId, djUserId) {
        return db.prepare(
            `SELECT * FROM booking_assignments WHERE booking_id = ? AND dj_user_id = ?`
        ).get(bookingId, djUserId);
    },

    /** Mobile DJ app: slugs of guest request events linked to this DJ's assigned bookings. */
    getDjAssignedRequestsEventSlugs(djUserId) {
        const rows = db.prepare(`
            SELECT DISTINCT b.requests_event_slug AS slug
            FROM bookings b
            INNER JOIN booking_assignments a ON a.booking_id = b.id AND a.dj_user_id = ?
            WHERE b.status != 'cancelled'
              AND b.requests_event_slug IS NOT NULL
              AND TRIM(b.requests_event_slug) != ''
        `).all(djUserId);
        return rows
            .map((r) => String(r.slug || '').trim().toLowerCase())
            .filter(Boolean);
    },

    /** Partial update — DJ scope or full admin booking fields (+ JSON coercion). */
    updateBooking(bookingId, patch, { admin = false } = {}) {
        const djCols = [
            'status',
            'deposit_paid',
            'deposit_amount',
            'deposit_currency',
            'deposit_paid_at',
            'deposit_note'
        ];
        const adminCols = [
            ...djCols,
            'customer_id',
            'title',
            'start_datetime',
            'end_datetime',
            'venue',
            'service',
            'reference',
            'contact_name',
            'notes_from_company',
            'dj_briefing',
            'guest_count_range',
            'event_type',
            'services_required',
            'enquiry_message',
            'hear_about',
            'newsletter_opt_in',
            'lead_metadata',
            'booking_pii_ciphertext',
            'requests_event_slug',
            'completed_at',
            'deposit_due_at',
            'balance_due_at'
        ];
        const normalized = { ...patch };
        if (normalized.services_required != null && typeof normalized.services_required !== 'string') {
            normalized.services_required = JSON.stringify(normalized.services_required);
        }
        if (normalized.lead_metadata != null && typeof normalized.lead_metadata !== 'string') {
            normalized.lead_metadata = JSON.stringify(normalized.lead_metadata);
        }
        if (normalized.newsletter_opt_in !== undefined) {
            normalized.newsletter_opt_in = normalized.newsletter_opt_in ? 1 : 0;
        }
        if (normalized.deposit_paid !== undefined) {
            normalized.deposit_paid = normalized.deposit_paid ? 1 : 0;
        }
        if (Object.prototype.hasOwnProperty.call(normalized, 'requests_event_slug')) {
            const slugIn = normalized.requests_event_slug;
            normalized.requests_event_slug =
                slugIn == null || String(slugIn).trim() === ''
                    ? null
                    : String(slugIn).trim().toLowerCase();
        }

        if (admin && pii.isEnabled()) {
            const piiKeys = ['contact_name', 'enquiry_message', 'hear_about'];
            const touchesPii = piiKeys.some((k) => Object.prototype.hasOwnProperty.call(patch, k));
            const rawBk = getBookingRawById(bookingId);
            const hasBlob =
                rawBk &&
                rawBk.booking_pii_ciphertext &&
                String(rawBk.booking_pii_ciphertext).startsWith(pii.PREFIX);
            if (rawBk && (touchesPii || hasBlob)) {
                const prev = materializeBooking(rawBk);
                const merged = {
                    contact_name: patch.contact_name !== undefined ? patch.contact_name : prev.contact_name,
                    enquiry_message:
                        patch.enquiry_message !== undefined ? patch.enquiry_message : prev.enquiry_message,
                    hear_about: patch.hear_about !== undefined ? patch.hear_about : prev.hear_about
                };
                normalized.booking_pii_ciphertext = pii.encryptBookingBlob({
                    contact_name: merged.contact_name ?? '',
                    enquiry_message:
                        merged.enquiry_message != null && merged.enquiry_message !== ''
                            ? String(merged.enquiry_message)
                            : '',
                    hear_about:
                        merged.hear_about != null && merged.hear_about !== ''
                            ? String(merged.hear_about)
                            : ''
                });
                normalized.contact_name = '';
                normalized.enquiry_message = null;
                normalized.hear_about = null;
            }
        }

        const allowed = admin ? adminCols : djCols;
        const setClause = [];
        const values = [];
        for (const [key, value] of Object.entries(normalized)) {
            if (!allowed.includes(key)) continue;
            setClause.push(`${key} = ?`);
            values.push(value === undefined ? null : value);
        }
        if (setClause.length === 0) return false;
        setClause.push('updated_at = ?');
        values.push(nowIso());
        values.push(bookingId);
        const stmt = db.prepare(`UPDATE bookings SET ${setClause.join(', ')} WHERE id = ?`);
        return stmt.run(...values).changes > 0;
    },

    upsertBookingAssignment(bookingId, djUserId, opts = {}) {
        const lblIn = opts.crew_role_label;
        const lbl = lblIn !== undefined && lblIn !== null && String(lblIn).trim() !== '' ? String(lblIn).trim() : null;
        let capsJson = null;
        if (opts.crew_capabilities !== undefined && opts.crew_capabilities !== null) {
            capsJson =
                typeof opts.crew_capabilities === 'string'
                    ? opts.crew_capabilities
                    : JSON.stringify(opts.crew_capabilities);
        }
        db.prepare(`
            INSERT INTO booking_assignments (booking_id, dj_user_id, crew_role_label, crew_capabilities, assigned_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(booking_id, dj_user_id) DO UPDATE SET
                crew_role_label = COALESCE(excluded.crew_role_label, booking_assignments.crew_role_label),
                crew_capabilities = COALESCE(excluded.crew_capabilities, booking_assignments.crew_capabilities)
        `).run(bookingId, djUserId, lbl, capsJson, nowIso());
    },

    assignDj(bookingId, djUserId) {
        db.prepare(`
            INSERT INTO booking_assignments (booking_id, dj_user_id, crew_role_label, crew_capabilities, assigned_at)
            VALUES (?, ?, NULL, NULL, ?)
            ON CONFLICT(booking_id, dj_user_id) DO NOTHING
        `).run(bookingId, djUserId, nowIso());
    },

    deleteBookingAssignment(bookingId, djUserId) {
        return db.prepare('DELETE FROM booking_assignments WHERE booking_id = ? AND dj_user_id = ?').run(
            bookingId,
            djUserId
        ).changes > 0;
    },

    getAssignmentsWithUsers(bookingId) {
        const rows = db.prepare(`
            SELECT a.*
            FROM booking_assignments a
            WHERE a.booking_id = ?
            ORDER BY a.assigned_at ASC
        `).all(bookingId);
        return rows.map((a) => {
            const dj = portalDb.getUserById(a.dj_user_id);
            return {
                ...a,
                user_email: dj?.email ?? null,
                user_first_name: dj?.first_name ?? null,
                user_last_name: dj?.last_name ?? null,
                user_phone: dj?.phone ?? null,
                user_role: dj?.role ?? null
            };
        });
    },

    listBookingsAdmin(filters = {}) {
        const {
            customer_id: customerId,
            status,
            completed,
            start_from: startFrom,
            start_to: startTo,
            limit = 100,
            offset = 0
        } = filters;
        let sql = 'SELECT * FROM bookings WHERE 1=1';
        const params = [];
        if (customerId) {
            sql += ' AND customer_id = ?';
            params.push(customerId);
        }
        if (status === 'completed') {
            sql += ' AND completed_at IS NOT NULL AND TRIM(completed_at) != \'\'';
        } else if (status) {
            sql += ' AND status = ?';
            params.push(status);
        }
        if (completed === true || completed === '1' || completed === 1) {
            sql += ' AND completed_at IS NOT NULL AND TRIM(completed_at) != \'\'';
        } else if (completed === false || completed === '0' || completed === 0) {
            sql += ' AND (completed_at IS NULL OR TRIM(completed_at) = \'\')';
        }
        if (startFrom) {
            sql += ' AND start_datetime >= ?';
            params.push(startFrom);
        }
        if (startTo) {
            sql += ' AND start_datetime <= ?';
            params.push(startTo);
        }
        sql += ' ORDER BY start_datetime DESC LIMIT ? OFFSET ?';
        params.push(Math.min(Number(limit) || 100, 500), Number(offset) || 0);
        return db.prepare(sql).all(...params).map((row) => materializeBooking(row));
    },

    isDjAssigned(djUserId, bookingId) {
        const row = db.prepare(
            'SELECT 1 FROM booking_assignments WHERE dj_user_id = ? AND booking_id = ?'
        ).get(djUserId, bookingId);
        return !!row;
    },

    getCrewNote(bookingId) {
        return db.prepare('SELECT * FROM booking_crew_notes WHERE booking_id = ?').get(bookingId);
    },

    upsertCrewNote(bookingId, authorUserId, body) {
        const t = nowIso();
        const row = db.prepare('SELECT booking_id FROM booking_crew_notes WHERE booking_id = ?').get(bookingId);
        if (row) {
            db.prepare(
                'UPDATE booking_crew_notes SET body = ?, author_user_id = ?, updated_at = ? WHERE booking_id = ?'
            ).run(body, authorUserId, t, bookingId);
        } else {
            db.prepare(`
                INSERT INTO booking_crew_notes (booking_id, author_user_id, body, updated_at)
                VALUES (?, ?, ?, ?)
            `).run(bookingId, authorUserId, body, t);
        }
    },

    getDjTracks(bookingId) {
        const row = db.prepare('SELECT * FROM booking_dj_tracks WHERE booking_id = ?').get(bookingId);
        if (!row) {
            return { tracks: [], updated_at: null, author_user_id: null };
        }
        let tracks = [];
        try {
            const parsed = JSON.parse(row.tracks || '[]');
            if (Array.isArray(parsed)) {
                tracks = parsed
                    .map((t) => (t == null ? '' : String(t).trim()))
                    .filter(Boolean);
            }
        } catch {
            tracks = [];
        }
        return {
            tracks,
            updated_at: row.updated_at || null,
            author_user_id: row.author_user_id || null
        };
    },

    upsertDjTracks(bookingId, authorUserId, tracksIn) {
        const tracks = Array.isArray(tracksIn)
            ? tracksIn
                  .map((t) => (t == null ? '' : String(t).trim()))
                  .filter(Boolean)
                  .slice(0, 200)
            : [];
        const payload = JSON.stringify(tracks);
        const t = nowIso();
        const row = db.prepare('SELECT booking_id FROM booking_dj_tracks WHERE booking_id = ?').get(bookingId);
        if (row) {
            db.prepare(
                'UPDATE booking_dj_tracks SET tracks = ?, author_user_id = ?, updated_at = ? WHERE booking_id = ?'
            ).run(payload, authorUserId, t, bookingId);
        } else {
            db.prepare(`
                INSERT INTO booking_dj_tracks (booking_id, author_user_id, tracks, updated_at)
                VALUES (?, ?, ?, ?)
            `).run(bookingId, authorUserId, payload, t);
        }
        return this.getDjTracks(bookingId);
    },

    /** Admin/seed: create booking — contact-form parity fields optional */
    insertBooking(row) {
        const depositPaid = row.deposit_paid ? 1 : 0;
        const depositAmount =
            row.deposit_amount != null && row.deposit_amount !== ''
                ? Number(row.deposit_amount)
                : null;
        const depositCurrency =
            row.deposit_currency != null && String(row.deposit_currency).trim()
                ? String(row.deposit_currency).trim().toUpperCase()
                : 'GBP';
        const depositPaidAt = row.deposit_paid_at != null ? String(row.deposit_paid_at) : null;
        const depositNote =
            row.deposit_note != null && String(row.deposit_note).trim()
                ? String(row.deposit_note).trim()
                : null;

        const servicesRequired =
            row.services_required != null
                ? typeof row.services_required === 'string'
                    ? row.services_required
                    : JSON.stringify(row.services_required)
                : null;
        const leadMetadata =
            row.lead_metadata != null
                ? typeof row.lead_metadata === 'string'
                    ? row.lead_metadata
                    : JSON.stringify(row.lead_metadata)
                : null;
        const newsletter = row.newsletter_opt_in ? 1 : 0;

        let bookingPiiCipher = null;
        let contactOut =
            row.contact_name != null && String(row.contact_name).trim()
                ? String(row.contact_name)
                : '';
        let enquiryOut = row.enquiry_message != null ? String(row.enquiry_message) : null;
        let hearOut = row.hear_about != null ? String(row.hear_about) : null;
        if (pii.isEnabled()) {
            bookingPiiCipher = pii.encryptBookingBlob({
                contact_name: contactOut || '',
                enquiry_message: enquiryOut || '',
                hear_about: hearOut || ''
            });
            contactOut = '';
            enquiryOut = null;
            hearOut = null;
        }

        db.prepare(`
            INSERT INTO bookings (
                id, customer_id, title, start_datetime, end_datetime, venue, service, status, reference,
                contact_name, notes_from_company, dj_briefing,
                deposit_paid, deposit_amount, deposit_currency, deposit_paid_at, deposit_note,
                guest_count_range, event_type, services_required, enquiry_message, hear_about,
                newsletter_opt_in, lead_metadata,
                booking_pii_ciphertext,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            row.id,
            row.customer_id,
            row.title,
            row.start_datetime,
            row.end_datetime,
            row.venue,
            row.service,
            row.status,
            row.reference,
            contactOut,
            row.notes_from_company ?? null,
            row.dj_briefing ?? null,
            depositPaid,
            Number.isFinite(depositAmount) ? depositAmount : null,
            depositCurrency,
            depositPaidAt,
            depositNote,
            row.guest_count_range != null ? String(row.guest_count_range) : null,
            row.event_type != null ? String(row.event_type) : null,
            servicesRequired,
            enquiryOut,
            hearOut,
            newsletter,
            leadMetadata,
            bookingPiiCipher,
            nowIso()
        );
    },

    listCatalogProducts({ activeOnly = false } = {}) {
        let sql = 'SELECT * FROM catalog_products';
        if (activeOnly) sql += ' WHERE is_active = 1';
        sql += ' ORDER BY sort_order ASC, name ASC';
        return db.prepare(sql).all().map((r) => materializeCatalogProduct(r));
    },

    getCatalogProductById(id) {
        const row = db.prepare('SELECT * FROM catalog_products WHERE id = ?').get(id);
        if (!row) return null;
        const addons = db
            .prepare(
                `SELECT a.*, p.code AS addon_code, p.name AS addon_name, p.pricing_model AS addon_default_pricing_model
                 FROM catalog_product_addons a
                 INNER JOIN catalog_products p ON p.id = a.addon_product_id
                 WHERE a.parent_product_id = ? AND p.is_active = 1
                 ORDER BY p.sort_order ASC, p.name ASC`
            )
            .all(id)
            .map((a) => ({
                addon_product_id: a.addon_product_id,
                addon_code: a.addon_code,
                addon_name: a.addon_name,
                addon_rate: a.addon_rate,
                addon_pricing_model: a.addon_pricing_model,
                addon_default_pricing_model: a.addon_default_pricing_model
            }));
        return materializeCatalogProduct(row, { addons });
    },

    getCatalogProductByCode(code) {
        const row = db
            .prepare('SELECT * FROM catalog_products WHERE code = ? COLLATE NOCASE')
            .get(String(code || '').trim());
        return row ? materializeCatalogProduct(row) : null;
    },

    insertCatalogProduct(row) {
        const id = row.id || uuid();
        const t = nowIso();
        const metaJson =
            row.product_metadata_json != null && String(row.product_metadata_json).trim()
                ? String(row.product_metadata_json)
                : productMetadataJsonFromInput(row);
        db.prepare(`
            INSERT INTO catalog_products (
                id, code, name, description, pricing_model, standalone_rate, minimum_hours, currency,
                capability_code, allows_addons, is_active, addon_only, sort_order, product_type, image_url,
                additional_hourly_rate, product_metadata_json,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            String(row.code).trim().toLowerCase(),
            String(row.name).trim(),
            row.description != null ? String(row.description) : '',
            ['hourly', 'flat', 'unit'].includes(row.pricing_model) ? row.pricing_model : 'hourly',
            Number.isFinite(Number(row.standalone_rate)) ? Number(row.standalone_rate) : 0,
            row.minimum_hours != null && row.minimum_hours !== '' && Number.isFinite(Number(row.minimum_hours))
                ? Number(row.minimum_hours)
                : null,
            row.currency != null && String(row.currency).trim()
                ? String(row.currency).trim().toUpperCase()
                : 'GBP',
            row.capability_code != null && String(row.capability_code).trim()
                ? String(row.capability_code).trim().toLowerCase()
                : null,
            row.allows_addons === false || row.allows_addons === 0 ? 0 : 1,
            row.is_active === false || row.is_active === 0 ? 0 : 1,
            row.addon_only === true || row.addon_only === 1 || row.hire_only_addon === true ? 1 : 0,
            Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 0,
            normalizeProductType(row.product_type),
            normalizeProductImageStorage(row.image_url),
            additionalHourlyRateFromInput(row.additional_hourly_rate),
            metaJson,
            t,
            t
        );
        return portalDb.getCatalogProductById(id);
    },

    updateCatalogProduct(productId, patch) {
        const existing = db.prepare('SELECT id FROM catalog_products WHERE id = ?').get(productId);
        if (!existing) return null;
        const patchIn = { ...patch };
        const metaFieldKeys = ['filter_group', 'highlights', 'specs', 'pipa_hub_asset_id'];
        const hasMetaFieldPatch = metaFieldKeys.some((k) =>
            Object.prototype.hasOwnProperty.call(patchIn, k)
        );
        if (hasMetaFieldPatch) {
            const rowMeta = db
                .prepare('SELECT product_metadata_json FROM catalog_products WHERE id = ?')
                .get(productId);
            const merged = parseProductMetadataJson(rowMeta && rowMeta.product_metadata_json);
            if (Object.prototype.hasOwnProperty.call(patchIn, 'filter_group')) {
                merged.filter_group = patchIn.filter_group;
            }
            if (Object.prototype.hasOwnProperty.call(patchIn, 'highlights')) {
                merged.highlights = patchIn.highlights;
            }
            if (Object.prototype.hasOwnProperty.call(patchIn, 'specs')) {
                merged.specs = patchIn.specs;
            }
            if (Object.prototype.hasOwnProperty.call(patchIn, 'pipa_hub_asset_id')) {
                merged.pipa_hub_asset_id = patchIn.pipa_hub_asset_id;
            }
            const normalized = normalizeProductMetadata(merged);
            patchIn.product_metadata_json = normalized ? JSON.stringify(normalized) : null;
            for (const k of metaFieldKeys) delete patchIn[k];
        }
        const allowed = [
            'code',
            'name',
            'description',
            'pricing_model',
            'standalone_rate',
            'minimum_hours',
            'currency',
            'capability_code',
            'allows_addons',
            'is_active',
            'addon_only',
            'sort_order',
            'product_type',
            'image_url',
            'additional_hourly_rate',
            'product_metadata_json'
        ];
        const sets = [];
        const params = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patchIn, key)) continue;
            let val = patchIn[key];
            if (key === 'code') val = String(val).trim().toLowerCase();
            else if (key === 'name') val = String(val).trim();
            else if (key === 'description') val = String(val);
            else if (key === 'pricing_model') {
                if (!['hourly', 'flat', 'unit'].includes(val)) continue;
            } else if (key === 'standalone_rate') val = Number(val);
            else if (key === 'minimum_hours') {
                val =
                    val != null && val !== '' && Number.isFinite(Number(val)) ? Number(val) : null;
            } else if (key === 'additional_hourly_rate') {
                val = additionalHourlyRateFromInput(val);
            } else if (key === 'currency') val = String(val).trim().toUpperCase();
            else if (key === 'capability_code') {
                val =
                    val != null && String(val).trim() ? String(val).trim().toLowerCase() : null;
            } else if (key === 'allows_addons' || key === 'is_active' || key === 'addon_only') {
                val = val ? 1 : 0;
            } else if (key === 'sort_order') val = Number(val) || 0;
            else if (key === 'product_type') val = normalizeProductType(val);
            else if (key === 'image_url') {
                val = normalizeProductImageStorage(val);
            } else if (key === 'product_metadata_json') {
                val =
                    val != null && String(val).trim()
                        ? String(val)
                        : null;
            }
            sets.push(`${key} = ?`);
            params.push(val);
        }
        if (!sets.length) return portalDb.getCatalogProductById(productId);
        sets.push('updated_at = ?');
        params.push(nowIso());
        params.push(productId);
        db.prepare(`UPDATE catalog_products SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return portalDb.getCatalogProductById(productId);
    },

    deleteCatalogProduct(productId) {
        const used = db
            .prepare('SELECT 1 AS ok FROM booking_line_items WHERE product_id = ? LIMIT 1')
            .get(productId);
        if (used) {
            db.prepare('UPDATE catalog_products SET is_active = 0, updated_at = ? WHERE id = ?').run(
                nowIso(),
                productId
            );
            return { deactivated: true };
        }
        db.prepare('DELETE FROM catalog_products WHERE id = ?').run(productId);
        return { deleted: true };
    },

    upsertCatalogProductAddon(parentProductId, addonProductId, { addon_rate: addonRate, addon_pricing_model: addonPricingModel } = {}) {
        const rate = Number.isFinite(Number(addonRate)) ? Number(addonRate) : 0;
        const model =
            addonPricingModel && ['hourly', 'flat', 'unit'].includes(addonPricingModel)
                ? addonPricingModel
                : null;
        db.prepare(`
            INSERT INTO catalog_product_addons (parent_product_id, addon_product_id, addon_rate, addon_pricing_model)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(parent_product_id, addon_product_id) DO UPDATE SET
                addon_rate = excluded.addon_rate,
                addon_pricing_model = excluded.addon_pricing_model
        `).run(parentProductId, addonProductId, rate, model);
    },

    deleteCatalogProductAddon(parentProductId, addonProductId) {
        db.prepare(
            `DELETE FROM catalog_product_addons WHERE parent_product_id = ? AND addon_product_id = ?`
        ).run(parentProductId, addonProductId);
    },

    getBookingLineItems(bookingId) {
        const rows = db
            .prepare(
                `SELECT li.*, p.code AS product_code, p.pricing_model AS product_pricing_model, p.currency AS product_currency
                 FROM booking_line_items li
                 INNER JOIN catalog_products p ON p.id = li.product_id
                 WHERE li.booking_id = ?
                 ORDER BY li.sort_order ASC, li.created_at ASC`
            )
            .all(bookingId);
        return rows.map((r) => ({
            id: r.id,
            booking_id: r.booking_id,
            product_id: r.product_id,
            product_code: r.product_code,
            product_pricing_model: r.product_pricing_model,
            product_currency: r.product_currency,
            parent_line_item_id: r.parent_line_item_id,
            pricing_context: r.pricing_context,
            quantity: r.quantity,
            hours: r.hours,
            unit_rate: r.unit_rate,
            discount_type: r.discount_type,
            discount_value: r.discount_value,
            line_subtotal: r.line_subtotal,
            label: r.label,
            sort_order: r.sort_order
        }));
    },

    summarizeBookingQuote(lineItems) {
        const items = lineItems || [];
        const subtotal = items.reduce((s, li) => s + (Number(li.line_subtotal) || 0), 0);
        return {
            line_count: items.length,
            quote_subtotal: Math.round(subtotal * 100) / 100,
            quote_total: Math.round(subtotal * 100) / 100
        };
    },

    /** Replace all line items on a booking (admin). Items may use client_key / parent_client_key for new trees. */
    replaceBookingLineItems(bookingId, itemsIn) {
        const items = Array.isArray(itemsIn) ? itemsIn : [];
        const del = db.prepare('DELETE FROM booking_line_items WHERE booking_id = ?');
        const ins = db.prepare(`
            INSERT INTO booking_line_items (
                id, booking_id, product_id, parent_line_item_id, pricing_context,
                quantity, hours, unit_rate, discount_type, discount_value, line_subtotal,
                label, sort_order, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const keyToId = new Map();

        db.transaction(() => {
            del.run(bookingId);
            items.forEach((raw, index) => {
                const product = db.prepare('SELECT * FROM catalog_products WHERE id = ?').get(raw.product_id);
                if (!product) {
                    throw new Error(`Unknown product_id: ${raw.product_id}`);
                }
                const pricingContext =
                    raw.pricing_context === 'addon' ? 'addon' : 'standalone';
                let parentId = raw.parent_line_item_id || null;
                if (!parentId && raw.parent_client_key && keyToId.has(String(raw.parent_client_key))) {
                    parentId = keyToId.get(String(raw.parent_client_key));
                }
                if (pricingContext === 'addon' && !parentId) {
                    throw new Error('Add-on line items require a parent line');
                }

                let unitRate = Number(raw.unit_rate);
                if (!Number.isFinite(unitRate)) {
                    if (pricingContext === 'addon' && parentId) {
                        const parentLine = db
                            .prepare('SELECT product_id FROM booking_line_items WHERE id = ?')
                            .get(parentId);
                        if (parentLine) {
                            const link = db
                                .prepare(
                                    `SELECT addon_rate FROM catalog_product_addons
                                     WHERE parent_product_id = ? AND addon_product_id = ?`
                                )
                                .get(parentLine.product_id, product.id);
                            if (link) unitRate = Number(link.addon_rate);
                        }
                    }
                    if (!Number.isFinite(unitRate)) unitRate = Number(product.standalone_rate) || 0;
                }

                const pricingModel =
                    pricingContext === 'addon'
                        ? (() => {
                              if (parentId) {
                                  const parentLine = db
                                      .prepare('SELECT product_id FROM booking_line_items WHERE id = ?')
                                      .get(parentId);
                                  if (parentLine) {
                                      const link = db
                                          .prepare(
                                              `SELECT addon_pricing_model FROM catalog_product_addons
                                               WHERE parent_product_id = ? AND addon_product_id = ?`
                                          )
                                          .get(parentLine.product_id, product.id);
                                      if (link && link.addon_pricing_model) return link.addon_pricing_model;
                                  }
                              }
                              return product.pricing_model;
                          })()
                        : product.pricing_model;

                let hoursOut =
                    raw.hours != null && raw.hours !== '' ? Number(raw.hours) : null;
                if (pricingModel === 'hourly') {
                    hoursOut = clampHoursToProductMinimum(product, hoursOut);
                    if (!Number.isFinite(hoursOut) || hoursOut <= 0) hoursOut = null;
                }

                const lineSubtotal = computeCatalogLineSubtotal(
                    {
                        pricing_model: pricingModel,
                        quantity: raw.quantity,
                        hours: hoursOut,
                        unit_rate: unitRate,
                        discount_type: raw.discount_type,
                        discount_value: raw.discount_value
                    },
                    product
                );

                const lineId = raw.id && String(raw.id).trim() ? String(raw.id).trim() : uuid();
                const label =
                    raw.label != null && String(raw.label).trim()
                        ? String(raw.label).trim()
                        : String(product.name);
                ins.run(
                    lineId,
                    bookingId,
                    product.id,
                    parentId,
                    pricingContext,
                    Number.isFinite(Number(raw.quantity)) ? Number(raw.quantity) : 1,
                    hoursOut,
                    unitRate,
                    ['none', 'percent', 'fixed'].includes(raw.discount_type) ? raw.discount_type : 'none',
                    Number.isFinite(Number(raw.discount_value)) ? Number(raw.discount_value) : 0,
                    lineSubtotal,
                    label,
                    Number.isFinite(Number(raw.sort_order)) ? Number(raw.sort_order) : index,
                    nowIso()
                );
                if (raw.client_key) keyToId.set(String(raw.client_key), lineId);
            });
        })();

        return portalDb.getBookingLineItems(bookingId);
    },

    exportCatalogSnapshot() {
        const rows = portalDb.listCatalogProducts({ activeOnly: false });
        const products = rows.map((p) => {
            const full = portalDb.getCatalogProductById(p.id);
            const addons = (full.addons || []).map((a) => ({
                addon_code: a.addon_code,
                addon_rate: a.addon_rate,
                addon_pricing_model: a.addon_pricing_model || null
            }));
            return {
                code: full.code,
                name: full.name,
                description: full.description || '',
                pricing_model: full.pricing_model,
                standalone_rate: full.standalone_rate,
                minimum_hours: full.minimum_hours != null ? full.minimum_hours : null,
                currency: full.currency || 'GBP',
                capability_code: full.capability_code || null,
                product_type: full.product_type || 'general',
                image_url: full.image_url || null,
                allows_addons: full.allows_addons !== false,
                is_active: full.is_active !== false,
                addon_only: full.addon_only === true,
                sort_order: full.sort_order != null ? full.sort_order : 0,
                additional_hourly_rate: full.additional_hourly_rate,
                filter_group: full.filter_group || null,
                highlights: full.highlights || [],
                specs: full.specs || {},
                addons
            };
        });
        return {
            version: 1,
            exported_at: nowIso(),
            products
        };
    },

    importCatalogSnapshot(payload, { replaceAddonLinks = true } = {}) {
        const list = payload && Array.isArray(payload.products) ? payload.products : [];
        const stats = { created: 0, updated: 0, addons_linked: 0, errors: [] };

        const upsertOne = (row) => {
            const code = String(row.code || '').trim().toLowerCase();
            if (!code || !row.name) {
                stats.errors.push({ code: row.code || '', message: 'code and name required' });
                return null;
            }
            const existing = portalDb.getCatalogProductByCode(code);
            const fields = {
                name: String(row.name).trim(),
                description: row.description != null ? String(row.description) : '',
                pricing_model: ['hourly', 'flat', 'unit'].includes(row.pricing_model)
                    ? row.pricing_model
                    : 'hourly',
                standalone_rate: Number.isFinite(Number(row.standalone_rate))
                    ? Number(row.standalone_rate)
                    : 0,
                minimum_hours:
                    row.minimum_hours != null &&
                    row.minimum_hours !== '' &&
                    Number.isFinite(Number(row.minimum_hours))
                        ? Number(row.minimum_hours)
                        : null,
                currency:
                    row.currency != null && String(row.currency).trim()
                        ? String(row.currency).trim().toUpperCase()
                        : 'GBP',
                capability_code:
                    row.capability_code != null && String(row.capability_code).trim()
                        ? String(row.capability_code).trim().toLowerCase()
                        : null,
                product_type: normalizeProductType(row.product_type),
                image_url:
                    row.image_url != null && String(row.image_url).trim()
                        ? String(row.image_url).trim()
                        : null,
                allows_addons: !(row.allows_addons === false || row.allows_addons === 0),
                is_active: !(row.is_active === false || row.is_active === 0),
                addon_only:
                    row.addon_only === true ||
                    row.addon_only === 1 ||
                    row.hire_only_addon === true,
                sort_order: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 0,
                additional_hourly_rate: additionalHourlyRateFromInput(row.additional_hourly_rate),
                filter_group: row.filter_group,
                highlights: row.highlights,
                specs: row.specs
            };
            if (existing) {
                portalDb.updateCatalogProduct(existing.id, fields);
                stats.updated += 1;
                return portalDb.getCatalogProductById(existing.id);
            }
            const created = portalDb.insertCatalogProduct({ code, ...fields });
            stats.created += 1;
            return created;
        };

        db.transaction(() => {
            list.forEach((row) => upsertOne(row));
        })();

        const codeToId = new Map();
        portalDb.listCatalogProducts({ activeOnly: false }).forEach((p) => {
            codeToId.set(String(p.code).toLowerCase(), p.id);
        });

        list.forEach((row) => {
            const parentCode = String(row.code || '').trim().toLowerCase();
            const parentId = codeToId.get(parentCode);
            if (!parentId) return;
            const addons = Array.isArray(row.addons) ? row.addons : [];

            if (replaceAddonLinks) {
                const parentFull = portalDb.getCatalogProductById(parentId);
                (parentFull.addons || []).forEach((a) => {
                    portalDb.deleteCatalogProductAddon(parentId, a.addon_product_id);
                });
            }

            addons.forEach((a) => {
                const addonCode = String(a.addon_code || a.code || '').trim().toLowerCase();
                if (!addonCode) {
                    stats.errors.push({
                        code: parentCode,
                        message: 'addon missing addon_code'
                    });
                    return;
                }
                const addonId = codeToId.get(addonCode);
                if (!addonId) {
                    stats.errors.push({
                        code: parentCode,
                        message: 'unknown addon_code: ' + addonCode
                    });
                    return;
                }
                if (addonId === parentId) return;
                portalDb.upsertCatalogProductAddon(parentId, addonId, {
                    addon_rate: a.addon_rate,
                    addon_pricing_model: a.addon_pricing_model
                });
                stats.addons_linked += 1;
            });
        });

        return stats;
    },

    isCrewAssignableUser(u) {
        return !!u && (u.role === 'dj' || u.role === 'admin');
    },

    materializeBookingPayment(row) {
        if (!row) return null;
        let metadata = null;
        if (row.metadata != null && String(row.metadata).trim()) {
            try {
                metadata = JSON.parse(row.metadata);
            } catch {
                metadata = row.metadata;
            }
        }
        return {
            ...row,
            amount: Number(row.amount),
            metadata
        };
    },

    listBookingPaymentsForCustomer(customerId, filters = {}) {
        const limit = Math.min(Number(filters.limit) || 100, 500);
        const offset = Number(filters.offset) || 0;
        const rows = db
            .prepare(
                `SELECT * FROM booking_payments
                 WHERE customer_id = ?
                 ORDER BY COALESCE(paid_at, created_at) DESC, created_at DESC
                 LIMIT ? OFFSET ?`
            )
            .all(customerId, limit, offset);
        return rows.map((r) => portalDb.materializeBookingPayment(r));
    },

    listCustomerDepositSummaries(customerId) {
        const bookings = portalDb.listBookingsAdmin({ customer_id: customerId, limit: 500, offset: 0 });
        return bookings
            .filter(
                (b) =>
                    b.deposit_amount != null &&
                    Number.isFinite(Number(b.deposit_amount)) &&
                    Number(b.deposit_amount) > 0
            )
            .map((b) => ({
                source: 'booking_deposit',
                booking_id: b.id,
                reference: b.reference,
                title: b.title,
                deposit_amount: Number(b.deposit_amount),
                deposit_currency: b.deposit_currency || 'GBP',
                deposit_paid: !!b.deposit_paid,
                deposit_paid_at: b.deposit_paid_at || null,
                deposit_note: b.deposit_note || null
            }));
    },

    insertBookingPayment(row) {
        const meta =
            row.metadata != null && typeof row.metadata === 'object'
                ? JSON.stringify(row.metadata)
                : row.metadata != null
                  ? String(row.metadata)
                  : null;
        db.prepare(
            `INSERT INTO booking_payments (
                id, booking_id, customer_id, kind, status, amount, currency,
                stripe_checkout_session_id, stripe_payment_intent_id, stripe_payment_link_id,
                paid_at, created_at, updated_at, metadata
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            row.id,
            row.booking_id,
            row.customer_id,
            row.kind,
            row.status || 'pending',
            row.amount,
            row.currency || 'GBP',
            row.stripe_checkout_session_id || null,
            row.stripe_payment_intent_id || null,
            row.stripe_payment_link_id || null,
            row.paid_at || null,
            row.created_at || nowIso(),
            row.updated_at || nowIso(),
            meta
        );
        return portalDb.getBookingPaymentById(row.id);
    },

    getBookingPaymentById(id) {
        const row = db.prepare('SELECT * FROM booking_payments WHERE id = ?').get(id);
        return row ? portalDb.materializeBookingPayment(row) : null;
    },

    getBookingPaymentByCheckoutSessionId(sessionId) {
        const row = db
            .prepare('SELECT * FROM booking_payments WHERE stripe_checkout_session_id = ?')
            .get(sessionId);
        return row ? portalDb.materializeBookingPayment(row) : null;
    },

    updateBookingPayment(id, patch) {
        const allowed = [
            'status',
            'amount',
            'currency',
            'stripe_checkout_session_id',
            'stripe_payment_intent_id',
            'stripe_payment_link_id',
            'paid_at',
            'payment_email_sent_at',
            'metadata'
        ];
        const setClause = [];
        const values = [];
        for (const [key, value] of Object.entries(patch || {})) {
            if (!allowed.includes(key)) continue;
            if (key === 'metadata' && value != null && typeof value === 'object') {
                setClause.push('metadata = ?');
                values.push(JSON.stringify(value));
                continue;
            }
            setClause.push(`${key} = ?`);
            values.push(value === undefined ? null : value);
        }
        if (setClause.length === 0) return false;
        setClause.push('updated_at = ?');
        values.push(nowIso());
        values.push(id);
        const r = db
            .prepare(`UPDATE booking_payments SET ${setClause.join(', ')} WHERE id = ?`)
            .run(...values);
        return r.changes > 0;
    },

    listBookingPaymentsForBooking(bookingId, filters = {}) {
        const limit = Math.min(Number(filters.limit) || 50, 200);
        const rows = db
            .prepare(
                `SELECT * FROM booking_payments WHERE booking_id = ?
                 ORDER BY created_at DESC LIMIT ?`
            )
            .all(bookingId, limit);
        return rows.map((r) => portalDb.materializeBookingPayment(r));
    },

    sumPaidBookingPayments(bookingId, kinds) {
        const list = Array.isArray(kinds) ? kinds : [kinds];
        if (!list.length) return 0;
        const placeholders = list.map(() => '?').join(',');
        const row = db
            .prepare(
                `SELECT COALESCE(SUM(amount), 0) AS total FROM booking_payments
                 WHERE booking_id = ? AND status = 'paid' AND kind IN (${placeholders})`
            )
            .get(bookingId, ...list);
        return Math.round(Number(row && row.total ? row.total : 0) * 100) / 100;
    },

    /** Admin: record cash (or other manual) payment against a booking. */
    recordManualBookingPayment(bookingId, opts = {}) {
        const booking = portalDb.getBookingById(bookingId);
        if (!booking) return { error: 'not_found', message: 'Booking not found' };

        const settlement = portalDb.bookingSettlementSnapshot(booking);
        const currency =
            booking.deposit_currency != null && String(booking.deposit_currency).trim()
                ? String(booking.deposit_currency).trim().toUpperCase()
                : 'GBP';
        const now = nowIso();
        const kindRaw = opts.kind != null ? String(opts.kind).trim().toLowerCase() : 'balance';
        const kind = ['deposit', 'balance', 'full'].includes(kindRaw) ? kindRaw : 'balance';
        const note =
            opts.note != null && String(opts.note).trim()
                ? String(opts.note).trim()
                : 'Paid in cash';

        let amount =
            opts.amount != null && opts.amount !== '' ? Number(opts.amount) : null;

        if (kind === 'deposit') {
            if (amount == null || !Number.isFinite(amount)) {
                amount =
                    booking.deposit_amount != null && Number.isFinite(Number(booking.deposit_amount))
                        ? Number(booking.deposit_amount)
                        : 0;
            }
            if (amount <= 0.005) {
                return {
                    error: 'validation_error',
                    message: 'Set a deposit amount before recording a cash deposit'
                };
            }
            const depositPaid = booking.deposit_paid === 1 || booking.deposit_paid === true;
            if (depositPaid) {
                return { error: 'conflict', message: 'Deposit is already marked paid' };
            }
        } else if (kind === 'balance') {
            if (amount == null || !Number.isFinite(amount)) {
                amount = settlement.balance_remaining;
            }
            if (amount <= 0.005) {
                return { error: 'conflict', message: 'No balance remaining to record' };
            }
        } else if (kind === 'full') {
            if (amount == null || !Number.isFinite(amount)) {
                amount =
                    settlement.balance_remaining > 0.005
                        ? settlement.balance_remaining
                        : settlement.quote_total;
            }
            if (amount <= 0.005) {
                return {
                    error: 'validation_error',
                    message: 'Quote total is zero — add line items before recording payment'
                };
            }
        }

        amount = Math.round(amount * 100) / 100;
        const paymentId = uuid();
        const paymentKind = kind === 'full' ? 'full' : kind;

        const payment = db.transaction(() => {
            portalDb.insertBookingPayment({
                id: paymentId,
                booking_id: bookingId,
                customer_id: booking.customer_id,
                kind: paymentKind,
                status: 'paid',
                amount,
                currency,
                paid_at: now,
                metadata: {
                    method: 'cash',
                    note,
                    recorded_by: opts.adminUserId || null
                }
            });

            if (kind === 'deposit' || kind === 'full') {
                const depPatch = {
                    deposit_paid: 1,
                    deposit_paid_at: now,
                    deposit_note: note
                };
                if (
                    kind === 'deposit' &&
                    (booking.deposit_amount == null ||
                        booking.deposit_amount === '' ||
                        Number(booking.deposit_amount) <= 0)
                ) {
                    depPatch.deposit_amount = amount;
                }
                portalDb.updateBooking(bookingId, depPatch, { admin: true });
            }

            return portalDb.getBookingPaymentById(paymentId);
        })();

        const updatedBooking = portalDb.getBookingById(bookingId);
        return {
            payment,
            booking: updatedBooking,
            ...portalDb.bookingSettlementSnapshot(updatedBooking)
        };
    },

    /** Quote total, recorded payments, and balance for admin/calendar UI. */
    bookingSettlementSnapshot(booking) {
        if (!booking || !booking.id) {
            return {
                quote_total: 0,
                amount_paid: 0,
                balance_remaining: 0
            };
        }
        const lineItems = portalDb.getBookingLineItems(booking.id);
        const quote = portalDb.summarizeBookingQuote(lineItems);
        const quoteTotal = Math.round((Number(quote.quote_total) || 0) * 100) / 100;
        let amountPaid = portalDb.sumPaidBookingPayments(booking.id, ['deposit', 'balance', 'full']);
        const depositPaid = booking.deposit_paid === 1 || booking.deposit_paid === true;
        const depositAmount =
            booking.deposit_amount != null && Number.isFinite(Number(booking.deposit_amount))
                ? Number(booking.deposit_amount)
                : 0;
        const paidDepositStripe = portalDb.sumPaidBookingPayments(booking.id, ['deposit']);
        if (depositPaid && depositAmount > 0 && paidDepositStripe < depositAmount - 0.005) {
            amountPaid = Math.round((amountPaid + depositAmount - paidDepositStripe) * 100) / 100;
        }
        amountPaid = Math.round(amountPaid * 100) / 100;
        const balanceRemaining =
            quoteTotal > 0
                ? Math.max(0, Math.round((quoteTotal - amountPaid) * 100) / 100)
                : 0;
        return {
            quote_total: quoteTotal,
            amount_paid: amountPaid,
            balance_remaining: balanceRemaining
        };
    },

    completeBookingPayment(paymentId, patch) {
        const payment = portalDb.getBookingPaymentById(paymentId);
        if (!payment) return false;

        const apply = db.transaction(() => {
            portalDb.updateBookingPayment(paymentId, {
                status: patch.status || 'paid',
                paid_at: patch.paid_at || nowIso(),
                stripe_payment_intent_id: patch.stripe_payment_intent_id || null,
                stripe_checkout_session_id: patch.stripe_checkout_session_id || null
            });

            const updated = portalDb.getBookingPaymentById(paymentId);
            if (!updated || updated.status !== 'paid') return updated;

            const booking = portalDb.getBookingById(updated.booking_id);
            if (!booking) return updated;

            if (updated.kind === 'deposit') {
                portalDb.updateBooking(
                    updated.booking_id,
                    {
                        deposit_paid: 1,
                        deposit_paid_at: updated.paid_at,
                        deposit_amount: updated.amount,
                        deposit_currency: updated.currency || booking.deposit_currency || 'GBP'
                    },
                    { admin: true }
                );
            } else if (updated.kind === 'full') {
                const depAmt =
                    booking.deposit_amount != null && Number(booking.deposit_amount) > 0
                        ? Number(booking.deposit_amount)
                        : null;
                const depPatch = {
                    deposit_paid: 1,
                    deposit_paid_at: updated.paid_at
                };
                if (depAmt != null && !booking.deposit_paid) {
                    depPatch.deposit_amount = depAmt;
                }
                portalDb.updateBooking(updated.booking_id, depPatch, { admin: true });
            }
            return updated;
        });

        return apply();
    },

    markBookingPaymentEmailSent(paymentId, sentAt) {
        const at = sentAt || nowIso();
        const r = db
            .prepare(
                `UPDATE booking_payments SET payment_email_sent_at = ?, updated_at = ?
                 WHERE id = ? AND status = 'paid'
                   AND (payment_email_sent_at IS NULL OR payment_email_sent_at LIKE 'claim:%')`
            )
            .run(at, nowIso(), paymentId);
        return r.changes > 0;
    },

    tryClaimBookingPaymentEmailSend(paymentId) {
        const claimAt = `claim:${nowIso()}`;
        const r = db
            .prepare(
                `UPDATE booking_payments SET payment_email_sent_at = ?, updated_at = ?
                 WHERE id = ? AND status = 'paid' AND payment_email_sent_at IS NULL`
            )
            .run(claimAt, nowIso(), paymentId);
        return r.changes > 0;
    },

    releaseBookingPaymentEmailClaim(paymentId) {
        const r = db
            .prepare(
                `UPDATE booking_payments SET payment_email_sent_at = NULL, updated_at = ?
                 WHERE id = ? AND payment_email_sent_at LIKE 'claim:%'`
            )
            .run(nowIso(), paymentId);
        return r.changes > 0;
    },

    applyBookingPaymentRefund(paymentId, patch = {}) {
        const payment = portalDb.getBookingPaymentById(paymentId);
        if (!payment || payment.status !== 'paid') return null;

        const apply = db.transaction(() => {
            const meta = {
                ...(payment.metadata && typeof payment.metadata === 'object' ? payment.metadata : {}),
                refunded_at: patch.refunded_at || nowIso(),
                stripe_refund_id: patch.stripe_refund_id || null,
                refund_reason: patch.reason || null,
                refunded_by_admin_id: patch.admin_user_id || null
            };
            portalDb.updateBookingPayment(paymentId, {
                status: 'refunded',
                metadata: meta
            });

            const updated = portalDb.getBookingPaymentById(paymentId);
            const booking = portalDb.getBookingById(updated.booking_id);
            if (!booking) return updated;

            if (updated.kind === 'deposit') {
                const stillPaidDeposit = portalDb
                    .listBookingPaymentsForBooking(updated.booking_id, { limit: 50 })
                    .some((p) => p.id !== paymentId && p.status === 'paid' && p.kind === 'deposit');
                if (!stillPaidDeposit) {
                    portalDb.updateBooking(
                        updated.booking_id,
                        {
                            deposit_paid: 0,
                            deposit_paid_at: null
                        },
                        { admin: true }
                    );
                }
            }

            return updated;
        });

        return apply();
    },

    listAuditForCustomer(customerId, filters = {}) {
        const limit = Math.min(Number(filters.limit) || 100, 300);
        const offset = Number(filters.offset) || 0;
        const bookings = portalDb.listBookingsAdmin({
            customer_id: customerId,
            limit: 500,
            offset: 0
        });
        const bookingIds = bookings.map((b) => b.id).filter(Boolean);

        let rows;
        if (bookingIds.length === 0) {
            rows = db
                .prepare(
                    `SELECT * FROM admin_audit_log
                     WHERE entity_type = 'user' AND entity_id = ?
                     ORDER BY datetime(created_at) DESC
                     LIMIT ? OFFSET ?`
                )
                .all(customerId, limit, offset);
        } else {
            const placeholders = bookingIds.map(() => '?').join(',');
            rows = db
                .prepare(
                    `SELECT * FROM admin_audit_log
                     WHERE (entity_type = 'user' AND entity_id = ?)
                        OR (entity_type = 'booking' AND entity_id IN (${placeholders}))
                     ORDER BY datetime(created_at) DESC
                     LIMIT ? OFFSET ?`
                )
                .all(customerId, ...bookingIds, limit, offset);
        }

        return rows.map((r) => {
            let details = {};
            if (r.details != null && String(r.details).trim()) {
                try {
                    details = JSON.parse(r.details);
                } catch {
                    details = { raw: r.details };
                }
            }
            return { ...r, details };
        });
    },

    normalizeEnquiryQuoteLineItems(itemsIn, options) {
        const opts = options && typeof options === 'object' ? options : {};
        const eventDurationHours =
            opts.eventDurationHours != null && Number.isFinite(Number(opts.eventDurationHours))
                ? Number(opts.eventDurationHours)
                : null;
        const items = Array.isArray(itemsIn) ? itemsIn : [];
        const normalized = [];
        const keyToIndex = new Map();

        items.forEach((raw, index) => {
            const productId = raw && raw.product_id != null ? String(raw.product_id).trim() : '';
            if (!productId) return;
            const product = db.prepare('SELECT * FROM catalog_products WHERE id = ? AND is_active = 1').get(productId);
            if (!product) {
                throw new Error(`Unknown or inactive product: ${productId}`);
            }
            const pricingContext = raw.pricing_context === 'addon' ? 'addon' : 'standalone';
            const clientKey =
                raw.client_key != null && String(raw.client_key).trim()
                    ? String(raw.client_key).trim()
                    : `eq-${index}`;
            let parentClientKey =
                raw.parent_client_key != null && String(raw.parent_client_key).trim()
                    ? String(raw.parent_client_key).trim()
                    : null;
            if (pricingContext === 'addon' && !parentClientKey) {
                throw new Error('Add-on line items require a parent line');
            }
            if (pricingContext === 'addon' && parentClientKey && !keyToIndex.has(parentClientKey)) {
                throw new Error('Add-on parent line not found');
            }

            let unitRate = Number(raw.unit_rate);
            if (!Number.isFinite(unitRate)) {
                if (pricingContext === 'addon' && parentClientKey) {
                    const parentIdx = keyToIndex.get(parentClientKey);
                    const parentLine = normalized[parentIdx];
                    if (parentLine) {
                        const link = db
                            .prepare(
                                `SELECT addon_rate FROM catalog_product_addons
                                 WHERE parent_product_id = ? AND addon_product_id = ?`
                            )
                            .get(parentLine.product_id, product.id);
                        if (link) unitRate = Number(link.addon_rate);
                    }
                }
                if (!Number.isFinite(unitRate)) unitRate = Number(product.standalone_rate) || 0;
            }

            const pricingModel =
                pricingContext === 'addon'
                    ? (() => {
                          if (parentClientKey) {
                              const parentIdx = keyToIndex.get(parentClientKey);
                              const parentLine = normalized[parentIdx];
                              if (parentLine) {
                                  const link = db
                                      .prepare(
                                          `SELECT addon_pricing_model FROM catalog_product_addons
                                           WHERE parent_product_id = ? AND addon_product_id = ?`
                                      )
                                      .get(parentLine.product_id, product.id);
                                  if (link && link.addon_pricing_model) return link.addon_pricing_model;
                              }
                          }
                          return product.pricing_model;
                      })()
                    : product.pricing_model;

            let hoursOut = raw.hours != null && raw.hours !== '' ? Number(raw.hours) : null;
            if (pricingModel === 'hourly') {
                if (!Number.isFinite(hoursOut) || hoursOut <= 0) {
                    if (eventDurationHours != null && eventDurationHours > 0) {
                        hoursOut = eventDurationHours;
                    }
                }
                if (!catalogPricing.usesTieredHourly(product)) {
                    hoursOut = clampHoursToProductMinimum(product, hoursOut);
                }
                if (!Number.isFinite(hoursOut) || hoursOut <= 0) hoursOut = null;
            } else {
                hoursOut = null;
            }

            const lineSubtotal = computeCatalogLineSubtotal(
                {
                    pricing_model: pricingModel,
                    quantity: raw.quantity,
                    hours: hoursOut,
                    unit_rate: unitRate,
                    discount_type: raw.discount_type,
                    discount_value: raw.discount_value
                },
                product
            );

            const line = {
                client_key: clientKey,
                parent_client_key: parentClientKey,
                product_id: product.id,
                product_name: product.name,
                pricing_context: pricingContext,
                pricing_model: pricingModel,
                quantity: Number.isFinite(Number(raw.quantity)) ? Number(raw.quantity) : 1,
                hours: hoursOut,
                unit_rate: unitRate,
                discount_type: ['none', 'percent', 'fixed'].includes(raw.discount_type)
                    ? raw.discount_type
                    : 'none',
                discount_value: Number.isFinite(Number(raw.discount_value)) ? Number(raw.discount_value) : 0,
                line_subtotal: lineSubtotal,
                label:
                    raw.label != null && String(raw.label).trim()
                        ? String(raw.label).trim()
                        : String(product.name),
                sort_order: Number.isFinite(Number(raw.sort_order)) ? Number(raw.sort_order) : index
            };
            keyToIndex.set(clientKey, normalized.length);
            normalized.push(line);
        });

        const quote = portalDb.summarizeBookingQuote(
            normalized.map((l) => ({ line_subtotal: l.line_subtotal }))
        );
        return {
            quote_line_items: normalized,
            quote_subtotal: quote.quote_subtotal,
            quote_total: quote.quote_total
        };
    },

    materializeEnquiry(row) {
        if (!row) return null;
        let servicesRequired = null;
        if (row.services_required != null && String(row.services_required).trim()) {
            try {
                servicesRequired = JSON.parse(row.services_required);
            } catch {
                servicesRequired = row.services_required;
            }
        }
        let quoteLineItems = null;
        if (row.quote_line_items != null && String(row.quote_line_items).trim()) {
            try {
                quoteLineItems = JSON.parse(row.quote_line_items);
            } catch {
                quoteLineItems = null;
            }
        }
        let leadMetadata = null;
        if (row.lead_metadata != null && String(row.lead_metadata).trim()) {
            try {
                leadMetadata = JSON.parse(row.lead_metadata);
            } catch {
                leadMetadata = null;
            }
        }
        return {
            id: row.id,
            status: row.status || 'new',
            first_name: row.first_name,
            last_name: row.last_name,
            email: row.email,
            phone: row.phone || null,
            event_type: row.event_type || null,
            event_date: row.event_date || null,
            guest_count_range: row.guest_count_range || null,
            venue: row.venue || null,
            message: row.message || null,
            hear_about: row.hear_about || null,
            newsletter_opt_in: row.newsletter_opt_in === 1,
            services_required: servicesRequired,
            quote_line_items: quoteLineItems,
            quote_subtotal:
                row.quote_subtotal != null && Number.isFinite(Number(row.quote_subtotal))
                    ? Number(row.quote_subtotal)
                    : null,
            quote_total:
                row.quote_total != null && Number.isFinite(Number(row.quote_total))
                    ? Number(row.quote_total)
                    : null,
            lead_metadata: leadMetadata,
            admin_notes: row.admin_notes || null,
            booking_id: row.booking_id || null,
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    },

    insertEnquiry(row) {
        const id = row.id || uuid();
        const t = nowIso();
        const servicesJson =
            row.services_required != null
                ? JSON.stringify(
                      Array.isArray(row.services_required)
                          ? row.services_required
                          : row.services_required
                  )
                : null;
        const quoteItemsJson =
            row.quote_line_items != null ? JSON.stringify(row.quote_line_items) : null;
        const leadJson = row.lead_metadata != null ? JSON.stringify(row.lead_metadata) : null;
        db.prepare(`
            INSERT INTO enquiries (
                id, status, first_name, last_name, email, phone, event_type, event_date,
                guest_count_range, venue, message, hear_about, newsletter_opt_in,
                services_required, quote_line_items, quote_subtotal, quote_total,
                lead_metadata, admin_notes, booking_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            row.status && ['new', 'read', 'quoted', 'converted', 'archived'].includes(row.status)
                ? row.status
                : 'new',
            String(row.first_name || '').trim(),
            String(row.last_name || '').trim(),
            normalizeEmail(row.email),
            row.phone != null ? String(row.phone) : null,
            row.event_type != null ? String(row.event_type) : null,
            row.event_date != null ? String(row.event_date) : null,
            row.guest_count_range != null ? String(row.guest_count_range) : null,
            row.venue != null ? String(row.venue) : null,
            row.message != null ? String(row.message) : null,
            row.hear_about != null ? String(row.hear_about) : null,
            row.newsletter_opt_in ? 1 : 0,
            servicesJson,
            quoteItemsJson,
            row.quote_subtotal != null && Number.isFinite(Number(row.quote_subtotal))
                ? Number(row.quote_subtotal)
                : null,
            row.quote_total != null && Number.isFinite(Number(row.quote_total))
                ? Number(row.quote_total)
                : null,
            leadJson,
            row.admin_notes != null ? String(row.admin_notes) : null,
            row.booking_id != null ? String(row.booking_id) : null,
            t,
            t
        );
        return portalDb.getEnquiryById(id);
    },

    getEnquiryById(id) {
        const row = db.prepare('SELECT * FROM enquiries WHERE id = ?').get(id);
        return row ? portalDb.materializeEnquiry(row) : null;
    },

    getAdminDashboardBookingCounts() {
        return (
            db
                .prepare(
                    `SELECT
                        SUM(CASE WHEN completed_at IS NOT NULL AND TRIM(completed_at) != '' THEN 1 ELSE 0 END) AS completed_total,
                        SUM(
                            CASE
                                WHEN completed_at IS NOT NULL AND TRIM(completed_at) != ''
                                AND datetime(completed_at) >= datetime('now', '-30 days')
                                THEN 1
                                ELSE 0
                            END
                        ) AS completed_last_30_days,
                        SUM(
                            CASE
                                WHEN status = 'confirmed'
                                AND (completed_at IS NULL OR TRIM(completed_at) = '')
                                THEN 1
                                ELSE 0
                            END
                        ) AS confirmed_active,
                        SUM(
                            CASE
                                WHEN status = 'pending'
                                AND (completed_at IS NULL OR TRIM(completed_at) = '')
                                THEN 1
                                ELSE 0
                            END
                        ) AS pending_bookings,
                        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_total,
                        SUM(
                            CASE
                                WHEN status = 'confirmed'
                                AND (completed_at IS NULL OR TRIM(completed_at) = '')
                                AND datetime(start_datetime) >= datetime('now')
                                AND datetime(start_datetime) <= datetime('now', '+7 days')
                                THEN 1
                                ELSE 0
                            END
                        ) AS events_next_7_days,
                        SUM(
                            CASE
                                WHEN status = 'confirmed'
                                AND (completed_at IS NULL OR TRIM(completed_at) = '')
                                AND datetime(start_datetime) >= datetime('now')
                                AND datetime(start_datetime) <= datetime('now', '+30 days')
                                THEN 1
                                ELSE 0
                            END
                        ) AS events_next_30_days
                     FROM bookings`
                )
                .get() || {}
        );
    },

    countBookingPaymentsPending() {
        const row = db
            .prepare(
                `SELECT COUNT(*) AS n FROM booking_payments WHERE status IN ('pending', 'processing')`
            )
            .get();
        return row && row.n != null ? Number(row.n) : 0;
    },

    countActiveCustomers() {
        const row = db
            .prepare(
                `SELECT COUNT(*) AS n FROM users
                 WHERE role = 'customer'
                   AND (disabled_at IS NULL OR TRIM(disabled_at) = '')`
            )
            .get();
        return row && row.n != null ? Number(row.n) : 0;
    },

    getEnquiryChannelStats() {
        const rows = db
            .prepare(
                `SELECT status,
                    CASE
                        WHEN json_extract(lead_metadata, '$.form_source') = 'eyup_inflatables_website'
                          OR json_extract(lead_metadata, '$.site') = 'eyupinflatables'
                        THEN 'inflatables'
                        ELSE 'events'
                    END AS channel,
                    COUNT(*) AS count
                 FROM enquiries
                 GROUP BY status, channel`
            )
            .all();
        const emptyBucket = () => ({
            total: 0,
            new: 0,
            read: 0,
            quoted: 0,
            converted: 0,
            archived: 0
        });
        const out = {
            events: emptyBucket(),
            inflatables: emptyBucket(),
            generated_at: nowIso()
        };
        rows.forEach((row) => {
            const channel = row.channel === 'inflatables' ? 'inflatables' : 'events';
            const n = Number(row.count) || 0;
            const status = row.status || 'new';
            out[channel].total += n;
            if (Object.prototype.hasOwnProperty.call(out[channel], status)) {
                out[channel][status] += n;
            }
        });
        out.total = out.events.total + out.inflatables.total;
        out.new = out.events.new + out.inflatables.new;
        return out;
    },

    listEnquiries({ status, q, channel, limit = 100, offset = 0 } = {}) {
        const clauses = [];
        const params = [];
        if (status && ['new', 'read', 'quoted', 'converted', 'archived'].includes(status)) {
            clauses.push('status = ?');
            params.push(status);
        }
        const channelNorm =
            channel != null ? String(channel).trim().toLowerCase() : '';
        if (channelNorm === 'inflatables') {
            clauses.push(`(
                json_extract(lead_metadata, '$.form_source') = 'eyup_inflatables_website'
                OR json_extract(lead_metadata, '$.site') = 'eyupinflatables'
            )`);
        } else if (channelNorm === 'events') {
            clauses.push(`(
                lead_metadata IS NULL OR TRIM(lead_metadata) = ''
                OR (
                    COALESCE(json_extract(lead_metadata, '$.form_source'), '') != 'eyup_inflatables_website'
                    AND COALESCE(json_extract(lead_metadata, '$.site'), '') != 'eyupinflatables'
                )
            )`);
        }
        if (q && String(q).trim()) {
            const like = `%${String(q).trim()}%`;
            clauses.push(
                `(first_name LIKE ? OR last_name LIKE ? OR email LIKE ? OR venue LIKE ? OR message LIKE ?)`
            );
            params.push(like, like, like, like, like);
        }
        let sql = 'SELECT * FROM enquiries';
        if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
        sql += ' ORDER BY datetime(created_at) DESC LIMIT ? OFFSET ?';
        params.push(Number(limit) || 100, Number(offset) || 0);
        return db.prepare(sql).all(...params).map((r) => portalDb.materializeEnquiry(r));
    },

    updateEnquiry(id, patch) {
        const existing = db.prepare('SELECT id FROM enquiries WHERE id = ?').get(id);
        if (!existing) return null;
        const allowed = [
            'status',
            'admin_notes',
            'booking_id',
            'first_name',
            'last_name',
            'email',
            'phone',
            'event_type',
            'event_date',
            'guest_count_range',
            'venue',
            'message',
            'hear_about',
            'newsletter_opt_in'
        ];
        const sets = [];
        const params = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
            let val = patch[key];
            if (key === 'status') {
                if (!['new', 'read', 'quoted', 'converted', 'archived'].includes(val)) continue;
            } else if (key === 'newsletter_opt_in') {
                val = val ? 1 : 0;
            } else if (key === 'email') {
                val = normalizeEmail(val);
            } else if (val != null) {
                val = String(val);
            }
            sets.push(`${key} = ?`);
            params.push(val);
        }
        if (!sets.length) return portalDb.getEnquiryById(id);
        sets.push('updated_at = ?');
        params.push(nowIso());
        params.push(id);
        db.prepare(`UPDATE enquiries SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return portalDb.getEnquiryById(id);
    },

    listPublicQuoteCatalogProducts() {
        const products = portalDb
            .listCatalogProducts({ activeOnly: true })
            .filter((p) => !p.addon_only);
        return products.map((p) => portalDb.materializePublicQuoteProduct(p.id));
    },

    materializePublicQuoteProduct(productId) {
        const full = portalDb.getCatalogProductById(productId);
        if (!full) return null;
        const productType = inferProductType(full);
        const meta = parseProductMetadataJson(full.product_metadata_json);
        const addonRows = full.addons || [];
        let addonSelection = meta.addon_selection || null;
        if (!addonSelection && full.allows_addons && addonRows.length) {
            addonSelection = 'single';
        }
        return {
            id: full.id,
            code: full.code || null,
            name: full.name,
            description: full.description || '',
            product_type: productType,
            product_type_label: labelForProductType(productType),
            pricing_model: full.pricing_model,
            standalone_rate: Number(full.standalone_rate) || 0,
            minimum_hours:
                full.minimum_hours != null && Number.isFinite(Number(full.minimum_hours))
                    ? Number(full.minimum_hours)
                    : null,
            additional_hourly_rate: additionalHourlyRateFromInput(full.additional_hourly_rate),
            filter_group: meta.filter_group || null,
            highlights: Array.isArray(meta.highlights) ? meta.highlights : [],
            specs: meta.specs && typeof meta.specs === 'object' ? meta.specs : {},
            hire_only_addon: !!full.addon_only,
            currency: full.currency || 'GBP',
            allows_addons: !!full.allows_addons,
            addon_selection: addonSelection,
            extras_label: meta.extras_label || null,
            extras_note: meta.extras_note || null,
            image_url: publicCatalogImageUrl(full),
            addons: addonRows.map((a) => ({
                addon_product_id: a.addon_product_id,
                addon_name: a.addon_name,
                addon_rate: Number(a.addon_rate) || 0,
                addon_pricing_model: a.addon_pricing_model || a.addon_default_pricing_model || null
            }))
        };
    },

    listPublicQuoteCatalogGrouped(options) {
        const opts = options && typeof options === 'object' ? options : {};
        let productTypeFilter = null;
        if (opts.productTypeFilter != null && String(opts.productTypeFilter).trim() !== '') {
            productTypeFilter = normalizeProductType(opts.productTypeFilter);
        }
        let products = portalDb.listPublicQuoteCatalogProducts().filter(Boolean);
        if (productTypeFilter) {
            products = products.filter(
                (p) => normalizeProductType(p.product_type) === productTypeFilter
            );
        }
        products = products.sort((a, b) => {
                const typeDiff = sortOrderForProductType(a.product_type) - sortOrderForProductType(b.product_type);
                if (typeDiff !== 0) return typeDiff;
                return String(a.name).localeCompare(String(b.name));
            });
        const groupMap = new Map();
        products.forEach((p) => {
            const code = p.product_type || 'general';
            if (!groupMap.has(code)) {
                groupMap.set(code, {
                    code,
                    label: labelForProductType(code),
                    sort_order: sortOrderForProductType(code),
                    products: []
                });
            }
            groupMap.get(code).products.push(p);
        });
        const groups = [...groupMap.values()].sort((a, b) => a.sort_order - b.sort_order);
        return { products, groups };
    },

    listCatalogProductTypes() {
        const rows = db
            .prepare(
                `SELECT DISTINCT product_type FROM catalog_products
                 WHERE product_type IS NOT NULL AND TRIM(product_type) != ''`
            )
            .all();
        const seen = new Set();
        const out = [];
        listKnownProductTypes().forEach((t) => {
            seen.add(t.code);
            out.push({ ...t });
        });
        rows.forEach((r) => {
            const code = normalizeProductType(r.product_type);
            if (seen.has(code)) return;
            seen.add(code);
            out.push({
                code,
                label: labelForProductType(code),
                sort_order: sortOrderForProductType(code)
            });
        });
        return out.sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label));
    },

    listPublicInflatablesAvailabilityBlocks() {
        const rows = db
            .prepare(
                `SELECT b.* FROM catalog_availability_blocks b
                 INNER JOIN catalog_products p ON p.id = b.product_id
                 WHERE p.is_active = 1
                 ORDER BY datetime(b.start_datetime) ASC`
            )
            .all();
        return rows.map((row) => {
            const m = materializeAvailabilityBlockRow(row);
            return {
                product_id: m.product_id,
                start: m.start,
                end: m.end,
                reason: m.reason
            };
        });
    },

    listCatalogAvailabilityBlocks() {
        return db
            .prepare(
                `SELECT b.*, p.code AS product_code, p.name AS product_name
                 FROM catalog_availability_blocks b
                 INNER JOIN catalog_products p ON p.id = b.product_id
                 ORDER BY datetime(b.start_datetime) DESC`
            )
            .all()
            .map((row) => ({
                ...materializeAvailabilityBlockRow(row),
                product_code: row.product_code,
                product_name: row.product_name
            }));
    },

    insertCatalogAvailabilityBlock(row) {
        const productId = resolveCatalogProductIdRef(row.product_id || row.product_code);
        if (!productId) throw new Error('Unknown catalog product for availability block');
        const start = String(row.start_datetime || row.start || '').trim();
        const end = String(row.end_datetime || row.end || '').trim();
        if (!start || !end) throw new Error('start and end are required');
        const id = row.id || uuid();
        const t = nowIso();
        db.prepare(
            `INSERT INTO catalog_availability_blocks (id, product_id, start_datetime, end_datetime, reason, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
            id,
            productId,
            start,
            end,
            row.reason != null ? String(row.reason) : null,
            t,
            t
        );
        return materializeAvailabilityBlockRow(
            db.prepare('SELECT * FROM catalog_availability_blocks WHERE id = ?').get(id)
        );
    },

    updateCatalogAvailabilityBlock(blockId, patch) {
        const existing = db.prepare('SELECT * FROM catalog_availability_blocks WHERE id = ?').get(blockId);
        if (!existing) return null;
        const sets = [];
        const params = [];
        if (patch.product_id != null || patch.product_code != null) {
            const productId = resolveCatalogProductIdRef(patch.product_id || patch.product_code);
            if (!productId) throw new Error('Unknown catalog product');
            sets.push('product_id = ?');
            params.push(productId);
        }
        if (patch.start_datetime != null || patch.start != null) {
            sets.push('start_datetime = ?');
            params.push(String(patch.start_datetime || patch.start).trim());
        }
        if (patch.end_datetime != null || patch.end != null) {
            sets.push('end_datetime = ?');
            params.push(String(patch.end_datetime || patch.end).trim());
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'reason')) {
            sets.push('reason = ?');
            params.push(patch.reason != null ? String(patch.reason) : null);
        }
        if (!sets.length) return materializeAvailabilityBlockRow(existing);
        sets.push('updated_at = ?');
        params.push(nowIso());
        params.push(blockId);
        db.prepare(`UPDATE catalog_availability_blocks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return materializeAvailabilityBlockRow(
            db.prepare('SELECT * FROM catalog_availability_blocks WHERE id = ?').get(blockId)
        );
    },

    deleteCatalogAvailabilityBlock(blockId) {
        const r = db.prepare('DELETE FROM catalog_availability_blocks WHERE id = ?').run(blockId);
        return r.changes > 0;
    },

    listCatalogVouchers({ channel } = {}) {
        const channelNorm =
            channel != null && String(channel).trim() !== ''
                ? normalizeVoucherChannel(channel)
                : null;
        let sql = 'SELECT * FROM catalog_vouchers';
        const params = [];
        if (channelNorm) {
            sql += ' WHERE channel = ?';
            params.push(channelNorm);
        }
        sql += ' ORDER BY channel ASC, code COLLATE NOCASE ASC';
        return db
            .prepare(sql)
            .all(...params)
            .map(materializeCatalogVoucherRow);
    },

    getActiveCatalogVoucherByCode(code, channel) {
        const channelNorm = normalizeVoucherChannel(channel || 'inflatables');
        const row = db
            .prepare(
                `SELECT * FROM catalog_vouchers WHERE code = ? COLLATE NOCASE AND channel = ? AND is_active = 1`
            )
            .get(normalizeVoucherCodeForDb(code), channelNorm);
        return materializeCatalogVoucherRow(row);
    },

    insertCatalogVoucher(row) {
        const code = normalizeVoucherCodeForDb(row.code);
        if (!code) throw new Error('Voucher code is required');
        const channel = normalizeVoucherChannel(row.channel || 'inflatables');
        const productIds = resolveCatalogProductIdRefs(
            row.product_ids || row.product_codes || parseJsonStringArray(row.product_ids_json)
        );
        const id = row.id || uuid();
        const t = nowIso();
        let customerEmails = serializeVoucherCustomerEmailsInput(row);
        if (customerEmails === undefined) customerEmails = null;
        const maxRedemptions = parseVoucherMaxRedemptionsInput(row);
        const validFrom = normalizeVoucherDateTimeInput(row.valid_from);
        const validUntil = normalizeVoucherDateTimeInput(row.valid_until);
        db.prepare(
            `INSERT INTO catalog_vouchers (
                id, code, channel, discount_percent, product_ids_json, applies_to, invalid_message, is_active,
                max_redemptions, redemption_count, customer_emails_json, valid_from, valid_until, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
        ).run(
            id,
            code,
            channel,
            Number.isFinite(Number(row.discount_percent)) ? Number(row.discount_percent) : 0,
            productIds.length ? JSON.stringify(productIds) : null,
            row.applies_to != null ? String(row.applies_to) : null,
            row.invalid_message != null ? String(row.invalid_message) : null,
            row.is_active === false || row.is_active === 0 ? 0 : 1,
            maxRedemptions,
            customerEmails,
            validFrom,
            validUntil,
            t,
            t
        );
        return materializeCatalogVoucherRow(db.prepare('SELECT * FROM catalog_vouchers WHERE id = ?').get(id));
    },

    updateCatalogVoucher(voucherId, patch) {
        const existing = db.prepare('SELECT * FROM catalog_vouchers WHERE id = ?').get(voucherId);
        if (!existing) return null;
        const sets = [];
        const params = [];
        if (patch.code != null) {
            sets.push('code = ?');
            params.push(normalizeVoucherCodeForDb(patch.code));
        }
        if (patch.channel != null) {
            sets.push('channel = ?');
            params.push(normalizeVoucherChannel(patch.channel));
        }
        if (patch.discount_percent != null) {
            sets.push('discount_percent = ?');
            params.push(Number(patch.discount_percent) || 0);
        }
        if (
            patch.product_ids != null ||
            patch.product_codes != null ||
            patch.product_ids_json != null
        ) {
            const productIds = resolveCatalogProductIdRefs(
                patch.product_ids ||
                    patch.product_codes ||
                    parseJsonStringArray(patch.product_ids_json)
            );
            sets.push('product_ids_json = ?');
            params.push(productIds.length ? JSON.stringify(productIds) : null);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'applies_to')) {
            sets.push('applies_to = ?');
            params.push(patch.applies_to != null ? String(patch.applies_to) : null);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'invalid_message')) {
            sets.push('invalid_message = ?');
            params.push(patch.invalid_message != null ? String(patch.invalid_message) : null);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'is_active')) {
            sets.push('is_active = ?');
            params.push(patch.is_active ? 1 : 0);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'max_redemptions')) {
            sets.push('max_redemptions = ?');
            params.push(parseVoucherMaxRedemptionsInput(patch));
        }
        if (
            Object.prototype.hasOwnProperty.call(patch, 'customer_emails') ||
            Object.prototype.hasOwnProperty.call(patch, 'customer_emails_json')
        ) {
            sets.push('customer_emails_json = ?');
            params.push(serializeVoucherCustomerEmailsInput(patch));
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'valid_from')) {
            sets.push('valid_from = ?');
            params.push(normalizeVoucherDateTimeInput(patch.valid_from));
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'valid_until')) {
            sets.push('valid_until = ?');
            params.push(normalizeVoucherDateTimeInput(patch.valid_until));
        }
        if (!sets.length) return materializeCatalogVoucherRow(existing);
        sets.push('updated_at = ?');
        params.push(nowIso());
        params.push(voucherId);
        db.prepare(`UPDATE catalog_vouchers SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return materializeCatalogVoucherRow(
            db.prepare('SELECT * FROM catalog_vouchers WHERE id = ?').get(voucherId)
        );
    },

    incrementCatalogVoucherRedemption(voucherId) {
        const r = db
            .prepare(
                `UPDATE catalog_vouchers SET redemption_count = redemption_count + 1, updated_at = ? WHERE id = ?`
            )
            .run(nowIso(), voucherId);
        return r.changes > 0;
    },

    deleteCatalogVoucher(voucherId) {
        const r = db.prepare('DELETE FROM catalog_vouchers WHERE id = ?').run(voucherId);
        return r.changes > 0;
    },

    listSiteMediaAssets({ category } = {}) {
        let sql = 'SELECT * FROM site_media_assets';
        const params = [];
        if (category != null && String(category).trim() !== '') {
            sql += ' WHERE category = ?';
            params.push(String(category).trim().toLowerCase());
        }
        sql += ' ORDER BY created_at DESC';
        return db
            .prepare(sql)
            .all(...params)
            .map(materializeSiteMediaRow);
    },

    getSiteMediaAssetById(assetId) {
        const row = db.prepare('SELECT * FROM site_media_assets WHERE id = ?').get(assetId);
        return row ? materializeSiteMediaRow(row) : null;
    },

    insertSiteMediaAsset(row) {
        const id = row.id || uuid();
        const t = nowIso();
        const filename = String(row.filename || '').trim();
        if (!filename) throw new Error('filename is required');
        const storagePath =
            row.storage_path != null && String(row.storage_path).trim()
                ? String(row.storage_path).trim()
                : `/uploads/site-media/${filename}`;
        const category = normalizeSiteMediaCategoryDb(row.category);
        db.prepare(
            `INSERT INTO site_media_assets (
                id, filename, category, title, alt_text, storage_path,
                byte_size, mime_type, uploaded_by_user_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            id,
            filename,
            category,
            row.title != null ? String(row.title).trim().slice(0, 200) : '',
            row.alt_text != null ? String(row.alt_text).trim().slice(0, 500) : '',
            storagePath,
            row.byte_size != null && Number.isFinite(Number(row.byte_size))
                ? Number(row.byte_size)
                : null,
            row.mime_type != null ? String(row.mime_type).slice(0, 64) : null,
            row.uploaded_by_user_id != null ? String(row.uploaded_by_user_id) : null,
            t,
            t
        );
        return materializeSiteMediaRow(
            db.prepare('SELECT * FROM site_media_assets WHERE id = ?').get(id)
        );
    },

    updateSiteMediaAsset(assetId, patch) {
        const existing = db.prepare('SELECT id FROM site_media_assets WHERE id = ?').get(assetId);
        if (!existing) return null;
        const allowed = ['category', 'title', 'alt_text'];
        const sets = [];
        const params = [];
        for (const key of allowed) {
            if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
            if (key === 'category') {
                sets.push('category = ?');
                params.push(normalizeSiteMediaCategoryDb(patch.category));
            } else if (key === 'title') {
                sets.push('title = ?');
                params.push(String(patch.title || '').trim().slice(0, 200));
            } else if (key === 'alt_text') {
                sets.push('alt_text = ?');
                params.push(String(patch.alt_text || '').trim().slice(0, 500));
            }
        }
        if (!sets.length) return portalDb.getSiteMediaAssetById(assetId);
        sets.push('updated_at = ?');
        params.push(nowIso());
        params.push(assetId);
        db.prepare(`UPDATE site_media_assets SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return portalDb.getSiteMediaAssetById(assetId);
    },

    deleteSiteMediaAsset(assetId) {
        const r = db.prepare('DELETE FROM site_media_assets WHERE id = ?').run(assetId);
        return r.changes > 0;
    },

    listCatalogProductMediaForGallery() {
        const rows = db
            .prepare(
                `SELECT id, code, name, image_url FROM catalog_products
                 WHERE image_url IS NOT NULL AND trim(image_url) != ''`
            )
            .all();
        return rows
            .map((row) => {
                const storage = normalizeCatalogImageStorage(row.image_url);
                if (!storage) return null;
                const filename = storage.replace(/^\/uploads\/catalog\//i, '');
                return {
                    id: `catalog-product:${row.id}`,
                    source: 'catalog_product',
                    category: 'products',
                    title: row.name || row.code,
                    alt_text: row.name || '',
                    filename,
                    storage_path: storage,
                    product_id: row.id,
                    product_code: row.code,
                    readonly: true,
                    created_at: null,
                    updated_at: null
                };
            })
            .filter(Boolean);
    }
};

function normalizeSiteMediaCategoryDb(raw) {
    const s = String(raw || '')
        .trim()
        .toLowerCase();
    if (s === 'products' || s === 'news' || s === 'gallery' || s === 'general') return s;
    return 'general';
}

function materializeSiteMediaRow(row) {
    if (!row) return null;
    const storage = row.storage_path || `/uploads/site-media/${row.filename}`;
    return {
        id: row.id,
        source: 'site_media',
        filename: row.filename,
        category: normalizeSiteMediaCategoryDb(row.category),
        title: row.title || '',
        alt_text: row.alt_text || '',
        storage_path: storage,
        byte_size: row.byte_size != null ? Number(row.byte_size) : null,
        mime_type: row.mime_type || null,
        uploaded_by_user_id: row.uploaded_by_user_id || null,
        readonly: false,
        created_at: row.created_at,
        updated_at: row.updated_at,
        image_url: normalizeSiteMediaStorage(storage),
        image_url_public: resolveSiteMediaPublicUrl(storage)
    };
}

function normalizeVoucherCodeForDb(code) {
    return String(code || '')
        .trim()
        .toUpperCase();
}

function parseVoucherMaxRedemptionsInput(row) {
    if (row == null || typeof row !== 'object') return null;
    if (!Object.prototype.hasOwnProperty.call(row, 'max_redemptions')) return null;
    const raw = row.max_redemptions;
    if (raw === '' || raw == null) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.floor(n);
}

function serializeVoucherCustomerEmailsInput(row) {
    if (row == null || typeof row !== 'object') return null;
    let list = [];
    if (Array.isArray(row.customer_emails)) {
        list = row.customer_emails.map((e) => normalizeEmail(e)).filter(Boolean);
    } else if (row.customer_emails_json != null) {
        list = parseCustomerEmailsJson(row.customer_emails_json);
    } else if (typeof row.customer_emails === 'string') {
        list = String(row.customer_emails)
            .split(/[,;\n]+/)
            .map((e) => normalizeEmail(e))
            .filter(Boolean);
    } else if (Object.prototype.hasOwnProperty.call(row, 'customer_emails')) {
        return null;
    } else {
        return undefined;
    }
    return list.length ? JSON.stringify(list) : null;
}

function normalizeVoucherDateTimeInput(value) {
    if (value == null || String(value).trim() === '') return null;
    const s = String(value).trim();
    const d = new Date(s);
    if (isNaN(d.getTime())) return s;
    return d.toISOString();
}

module.exports = { portalDb, uuid, normalizeEmail, nowIso };
