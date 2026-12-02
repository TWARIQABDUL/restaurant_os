// db/seeds/admin.ts
//
// Cleans all operational/user/store records from the database (preserving
// migration-owned reference & configuration tables) and seeds exactly ONE
// platform super_admin account.
//
// Usage (via wrapper):
//   npm run db:seed:admin
//   npm run db:seed:admin -- --email=you@domain.com --password=secret --name="Your Name"
//   npm run db:seed:admin -- --dry-run
//   npm run db:seed:admin -- --yes

import { hostname, userInfo } from 'node:os';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { Client } from 'pg';
import bcrypt from 'bcryptjs';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(moduleDir, '..', 'migrations');

const DEFAULT_ADMIN_EMAIL = 'admin@vendlyfy.example';
const DEFAULT_ADMIN_NAME = 'Platform Admin';
const DEFAULT_ADMIN_PASSWORD = 'vendlyfy-admin';

// All operational/user/store tables in dependency order (children before parents).
// Truncated WITHOUT CASCADE so Postgres refuses if a referencing table is missing.
//
// Migration-owned tables intentionally NOT in this list:
//   schema_migrations, role_permissions, modules, product_flags,
//   industry_templates, industry_template_versions,
//   industry_template_version_modules, industry_template_version_product_flags,
//   order_status_transitions, complaint_status_transitions, kyc_status_transitions,
//   currencies, countries, payment_methods, payment_method_countries,
//   payment_method_currencies, plan_features, plans, plan_feature_grants,
//   notification_types, platform_settings
const CLEAN_TABLES = [
  // Archive & outbox
  'legacy_rows',
  'message_outbox',

  // Support, audit, notifications, reviews, complaints, KYC
  'audit_log',
  'notification_reads',
  'notification_inbox_state',
  'notification_devices',
  'notifications',
  'review_reports',
  'review_replies',
  'reviews',
  'complaint_evidence',
  'complaint_events',
  'complaints',
  'kyc_extracted_fields',
  'kyc_checks',
  'kyc_documents',
  'kyc_submissions',

  // Money
  'wallet_ledger',
  'withdrawals',
  'refunds',
  'momo_transactions',
  'wallets',

  // Orders
  'order_discounts',
  'order_events',
  'order_item_option_values',
  'order_items',
  'orders',
  'store_order_counters',

  // Carts
  'cart_item_option_values',
  'cart_items',
  'carts',

  // Promotions
  'promotions',

  // Store look & config
  'store_designs',
  'store_themes',
  'store_hours',

  // Fulfilment
  'rider_cash_settlements',
  'rider_cash_handovers',
  'rider_profiles',
  'store_payout_settings',
  'store_payment_methods',
  'store_pickup_settings',
  'delivery_zone_areas',
  'delivery_zones',

  // Catalogue
  'product_variant_values',
  'product_variants',
  'product_option_groups',
  'option_values',
  'option_groups',
  'product_product_flags',
  'product_images',
  'product_categories',
  'products',
  'categories',

  // Customer & auth satellite tables
  'customer_notes',
  'customer_addresses',
  'staff_invites',
  'auth_codes',

  // Memberships
  'platform_members',
  'store_members',
] as const;

// Deleted rather than truncated because migration-owned tables (`industry_template_versions`,
// `platform_settings`) have `ON DELETE SET NULL` FKs pointing to `users`, and `users.store_id`
// references `stores`.
const DELETE_LAST = ['users', 'stores'] as const;

const OLD_SYSTEM_TABLES = ['menu_items', 'tenants', 'menu_item_addons', 'add_ons'];
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

function fail(message: string, hint?: string): never {
  process.stderr.write(`\nFAIL: ${message}\n`);
  if (hint) process.stderr.write(`      ${hint}\n`);
  process.exit(1);
}

const out = (s = '') => process.stdout.write(`${s}\n`);
const step = (s: string) => out(`\n${s}`);
const info = (s: string) => out(`  ${s}`);
const ok = (s: string) => out(`  [ok]   ${s}`);

type Target = { url: URL; host: string; port: string; database: string; user: string };

function resolveTarget(): Target {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    fail(
      'DATABASE_URL is not set.',
      'Run through npm run db:seed:admin, or set DATABASE_URL explicitly.',
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('DATABASE_URL is not a valid URL.');
  }

  const host = url.hostname;
  const database = url.pathname.replace(/^\//, '');
  if (!database) fail('DATABASE_URL names no database.');

  return {
    url,
    host,
    port: url.port || '5432',
    database,
    user: url.username || userInfo().username,
  };
}

async function assertNotTheOldSystem(client: Client): Promise<void> {
  const { rows } = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY ($1)
      ORDER BY table_name`,
    [OLD_SYSTEM_TABLES],
  );
  if (rows.length > 0) {
    fail(
      `this database has the old system's tables in it: ${rows.map((r) => r.table_name).join(', ')}.`,
      'Nothing was written.',
    );
  }
}

async function assertFullyMigrated(client: Client): Promise<number> {
  const exists = await client.query<{ present: boolean }>(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`,
  );
  if (!exists.rows[0]?.present) {
    fail('this database has no schema_migrations table.', 'Run: npm run db:migrate');
  }

  const applied = await client.query<{ version: string }>(
    `SELECT version::text FROM schema_migrations ORDER BY version`,
  );
  const appliedSet = new Set(applied.rows.map((r) => r.version));

  const files = (await readdir(migrationsDir)).filter((f) => /^V\d+_.+\.sql$/.test(f));
  const pending = files.filter((f) => !appliedSet.has(String(Number(f.slice(1).split('_')[0]))));

  if (pending.length > 0) {
    fail(
      `${pending.length} migration(s) have not been applied: ${pending.sort().join(', ')}.`,
      'Run: npm run db:migrate',
    );
  }

  return appliedSet.size;
}

async function countRowsAtRisk(client: Client): Promise<number> {
  const unions = [...CLEAN_TABLES, ...DELETE_LAST]
    .map((t) => `SELECT count(*) AS n FROM ${t}`)
    .join(' UNION ALL ');
  const { rows } = await client.query<{ total: string }>(
    `SELECT COALESCE(sum(n), 0)::text AS total FROM (${unions}) counts`,
  );
  return Number(rows[0]?.total ?? 0);
}

async function confirm(t: Target, assumeYes: boolean, rowsAtRisk: number): Promise<void> {
  if (assumeYes) return;

  if (!process.stdin.isTTY) {
    fail(
      'refusing to clean database without a terminal to confirm at.',
      'Pass --yes (or -y), or set SEED_YES=1.',
    );
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `\n  This DELETES ${rowsAtRisk.toLocaleString()} existing row(s) in ${t.host}:${t.port}/${t.database}` +
        ` and seeds 1 platform super_admin.\n  Type the database name (${t.database}) to continue: `,
    );
    if (answer.trim() !== t.database) fail('aborted — nothing was written.');
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let assumeYes = process.env.SEED_YES === '1';
  let dryRun = false;
  let email = process.env.ADMIN_EMAIL ?? DEFAULT_ADMIN_EMAIL;
  let password = process.env.ADMIN_PASSWORD ?? DEFAULT_ADMIN_PASSWORD;
  let name = process.env.ADMIN_NAME ?? DEFAULT_ADMIN_NAME;
  let phone: string | null = process.env.ADMIN_PHONE ?? null;

  for (const arg of args) {
    if (arg === '-y' || arg === '--yes') assumeYes = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--email=')) email = arg.slice('--email='.length).trim();
    else if (arg.startsWith('--password=')) password = arg.slice('--password='.length);
    else if (arg.startsWith('--name=')) name = arg.slice('--name='.length).trim();
    else if (arg.startsWith('--phone=')) phone = arg.slice('--phone='.length).trim() || null;
    else {
      fail(
        `unknown argument: ${arg}`,
        'Accepts --yes, --dry-run, --email=..., --password=..., --name=..., --phone=...',
      );
    }
  }

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    fail(`invalid admin email: "${email}"`);
  }
  if (!password || password.length < 6) {
    fail('admin password must be at least 6 characters.');
  }
  if (!name) {
    fail('admin name cannot be empty.');
  }

  const target = resolveTarget();

  step('Target');
  info(`database   : ${target.host}:${target.port}/${target.database}`);
  info(`as         : ${target.user}`);
  info(`from       : ${userInfo().username}@${hostname()}`);
  info(`admin      : ${name} <${email}> (role: super_admin)`);

  if (!LOOPBACK.has(target.host) && password === DEFAULT_ADMIN_PASSWORD) {
    info('WARNING    : using default password against a non-loopback database; pass --password=... or ADMIN_PASSWORD.');
  }

  const client = new Client({ connectionString: target.url.toString() });
  await client.connect();

  try {
    step('Checks');
    await assertNotTheOldSystem(client);
    ok("this is not the old system's database");

    const migrations = await assertFullyMigrated(client);
    ok(`${migrations} migrations applied, none pending`);

    const rowsAtRisk = await countRowsAtRisk(client);
    ok(
      `${CLEAN_TABLES.length + DELETE_LAST.length} tables in the clear list, ` +
        `holding ${rowsAtRisk.toLocaleString()} row(s)`,
    );

    if (dryRun) {
      step('Dry run — nothing was written');
      info('Every check passed. Re-run without --dry-run to clean and seed.');
      return;
    }

    await confirm(target, assumeYes, rowsAtRisk);

    step('Hashing admin password');
    const passwordHash = await bcrypt.hash(password, 12);
    ok('bcrypt cost 12');

    step('Cleaning & seeding');
    await client.query('BEGIN');

    await client.query(`TRUNCATE TABLE ${CLEAN_TABLES.join(', ')} RESTART IDENTITY`);
    ok(`${CLEAN_TABLES.length} tables truncated`);

    for (const table of DELETE_LAST) {
      await client.query(`DELETE FROM ${table}`);
    }
    ok(`${DELETE_LAST.join(' and ')} cleared`);

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO users (scope, email, phone, password_hash, name)
       VALUES ('platform', $1, $2, $3, $4)
       RETURNING id`,
      [email, phone, passwordHash, name],
    );
    const adminId = rows[0]?.id;
    if (!adminId) throw new Error('Failed to insert admin user');

    await client.query(
      `INSERT INTO platform_members (user_id, role)
       VALUES ($1, 'super_admin')`,
      [adminId],
    );

    await client.query('COMMIT');
    ok(`seeded 1 platform super_admin (id: ${adminId})`);

    step('Analysing');
    await client.query('ANALYZE');
    ok('planner statistics refreshed');

    step('Done');
    info(`Email    : ${email}`);
    info(`Password : ${password}`);
    info('Role     : super_admin');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`\nFAIL: ${message}\n`);
  if (error instanceof Error && 'detail' in error && error.detail) {
    process.stderr.write(`      ${String(error.detail)}\n`);
  }
  if (error instanceof Error && 'hint' in error && error.hint) {
    process.stderr.write(`      ${String(error.hint)}\n`);
  }
  process.exitCode = 1;
});

