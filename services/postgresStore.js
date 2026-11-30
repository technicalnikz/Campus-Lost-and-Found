const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { Pool } = require('pg');

const collections = {
  users: { table: 'app_users' },
  items: { table: 'app_items' },
  claims: { table: 'app_claims' },
  blockedEmails: { table: 'app_blocked_emails' },
  reviews: { table: 'app_reviews' },
};
const MESSENGER_CONFIG_TABLE = 'app_messenger_config';
const contextStorage = new AsyncLocalStorage();
let pool;

function getConfig() {
  const connectionString = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;
  if (!connectionString) return null;
  return {
    connectionString,
    ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };
}

function isConfigured() {
  return getConfig() !== null;
}

// host:port only (never the password) - included in connection error logs so a timeout
// in production logs shows which endpoint is unreachable, without a debugger attached.
function connectionTarget() {
  const connectionString = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;
  if (!connectionString) return 'unconfigured';
  try {
    const url = new URL(connectionString);
    return `${url.hostname}:${url.port || 5432}`;
  } catch {
    return 'unparseable connection string';
  }
}

function getPool() {
  const config = getConfig();
  if (!config) throw new Error('DATABASE_URL must be configured for Supabase PostgreSQL.');
  if (!pool) {
    pool = new Pool(config);
    // An idle client can be dropped by the network (e.g. Supabase connection blips) and pg
    // emits that as an 'error' event; without a listener here, Node crashes the whole process.
    pool.on('error', (error) =>
      console.error(`Postgres pool idle client error (${connectionTarget()}):`, error.message)
    );
  }
  return pool;
}

// A brief Supabase connection blip (seen in production as "timeout exceeded when trying to
// connect") is usually gone a few hundred milliseconds later; failing outright on the first
// attempt turns one slow handshake into a dropped request (an unanswered Messenger webhook,
// a failed sign-in) when a short retry would have gone through. Only used for read-mostly,
// safely-repeatable operations below - never for the multi-statement transaction body.
async function withConnectRetry(fn, attempts = 3, baseDelayMs = 300) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
}

// The connected Facebook Page's token, read/written directly against the pool rather than
// through the per-request transaction context: Messenger sends fire after a request's
// response has already ended (its transaction long since committed), so by the time the
// token is needed there is no transaction left to read it from.
async function getMessengerConfigDirect() {
  if (!isConfigured()) return null;
  const result = await withConnectRetry(() =>
    getPool().query(`SELECT payload FROM ${MESSENGER_CONFIG_TABLE} WHERE config_id = 1`)
  );
  return result.rows[0]?.payload || null;
}

async function saveMessengerConfigDirect(config) {
  if (!isConfigured()) throw new Error('DATABASE_URL must be configured for Supabase PostgreSQL.');
  await getPool().query(
    `INSERT INTO ${MESSENGER_CONFIG_TABLE} (config_id, payload) VALUES (1, $1::jsonb)
     ON CONFLICT (config_id) DO UPDATE SET payload = EXCLUDED.payload`,
    [JSON.stringify(config)]
  );
}

async function deleteMessengerConfigDirect() {
  if (!isConfigured()) return;
  await getPool().query(`DELETE FROM ${MESSENGER_CONFIG_TABLE} WHERE config_id = 1`);
}

function getCollectionName(filePath) {
  const name = path.basename(filePath, '.json');
  if (!collections[name]) throw new Error(`Unsupported persistent data file: ${name}.json`);
  return name;
}

function readCollection(filePath) {
  const context = contextStorage.getStore();
  if (!context) throw new Error('PostgreSQL data can only be accessed within a database transaction.');
  return context.data[getCollectionName(filePath)];
}

function writeCollection(filePath, value) {
  if (!Array.isArray(value)) throw new TypeError(`Expected an array for ${filePath}.`);
  const context = contextStorage.getStore();
  if (!context) throw new Error('PostgreSQL data can only be changed within a database transaction.');
  // After commitRequest() (or once the response has ended) nothing more can be saved;
  // failing loudly beats silently dropping the change.
  if (context.done) throw new Error("This request's database transaction has already been committed.");
  const name = getCollectionName(filePath);
  context.data[name] = value;
  context.dirty.add(name);
}

async function createTables(connection) {
  for (const definition of Object.values(collections)) {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS ${definition.table} (
        record_id VARCHAR(255) PRIMARY KEY,
        payload JSONB NOT NULL
      )
    `);
  }
  await connection.query(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      migration_key VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await connection.query(`
    CREATE TABLE IF NOT EXISTS app_store_lock (
      lock_id SMALLINT PRIMARY KEY
    )
  `);
  await connection.query('INSERT INTO app_store_lock (lock_id) VALUES (1) ON CONFLICT (lock_id) DO NOTHING');
  await connection.query(`
    CREATE TABLE IF NOT EXISTS ${MESSENGER_CONFIG_TABLE} (
      config_id SMALLINT PRIMARY KEY,
      payload JSONB NOT NULL
    )
  `);

  // These tables are used only by the server through its direct PostgreSQL
  // connection. They must not be reachable through Supabase's Data API.
  // RLS also protects the tables if API grants are accidentally reintroduced.
  for (const table of [
    'app_users',
    'app_items',
    'app_claims',
    'app_blocked_emails',
    'app_reviews',
    'app_migrations',
    'app_store_lock',
    MESSENGER_CONFIG_TABLE,
  ]) {
    await connection.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
  }

  // app_sessions may have been created by an older deployment. Do not fail
  // startup when it is absent, but secure it if it still exists.
  await connection.query(`
    DO $security$
    BEGIN
      IF to_regclass('public.app_sessions') IS NOT NULL THEN
        ALTER TABLE public.app_sessions ENABLE ROW LEVEL SECURITY;
      END IF;
    END
    $security$;
  `);

  // Supabase projects normally have these roles; the conditional checks keep
  // local PostgreSQL development databases without them working as well.
  await connection.query(`
    DO $security$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON TABLE public.app_users, public.app_items, public.app_claims,
          public.app_blocked_emails, public.app_reviews, public.app_migrations,
          public.app_store_lock, public.${MESSENGER_CONFIG_TABLE} FROM anon;
        IF to_regclass('public.app_sessions') IS NOT NULL THEN
          REVOKE ALL ON TABLE public.app_sessions FROM anon;
        END IF;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON TABLE public.app_users, public.app_items, public.app_claims,
          public.app_blocked_emails, public.app_reviews, public.app_migrations,
          public.app_store_lock, public.${MESSENGER_CONFIG_TABLE} FROM authenticated;
        IF to_regclass('public.app_sessions') IS NOT NULL THEN
          REVOKE ALL ON TABLE public.app_sessions FROM authenticated;
        END IF;
      END IF;
    END
    $security$;
  `);
}

async function loadData(connection) {
  const data = {};
  for (const [name, definition] of Object.entries(collections)) {
    const result = await connection.query(`SELECT payload FROM ${definition.table}`);
    data[name] = result.rows.map((row) => row.payload);
  }
  return data;
}

async function saveCollection(connection, name, rows) {
  const { table } = collections[name];
  await connection.query(`DELETE FROM ${table}`);
  for (const row of rows) {
    if (!row || row.id === undefined || row.id === null) {
      throw new TypeError(`Every ${name} record must have an id.`);
    }
    await connection.query(`INSERT INTO ${table} (record_id, payload) VALUES ($1, $2::jsonb)`, [
      String(row.id),
      JSON.stringify(row),
    ]);
  }
}

async function acquireContext() {
  const connection = await withConnectRetry(() => getPool().connect());
  let transactionStarted = false;
  try {
    await connection.query('BEGIN');
    transactionStarted = true;
    const lockResult = await connection.query('SELECT lock_id FROM app_store_lock WHERE lock_id = 1 FOR UPDATE');
    if (!lockResult.rowCount) throw new Error('The Supabase application lock row is missing.');
    return { connection, data: await loadData(connection), dirty: new Set(), finished: false };
  } catch (error) {
    if (transactionStarted) await connection.query('ROLLBACK').catch(() => {});
    connection.release();
    throw error;
  }
}

// Commits or rolls back once; later calls get the outcome of the first.
function finishContext(context, commit) {
  if (!context.done) {
    context.finished = true;
    context.done = settleContext(context, commit);
  }
  return context.done;
}

async function settleContext(context, commit) {
  try {
    if (commit) {
      for (const name of context.dirty) await saveCollection(context.connection, name, context.data[name]);
      await context.connection.query('COMMIT');
    } else {
      await context.connection.query('ROLLBACK');
    }
  } catch (error) {
    await context.connection.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    context.connection.release();
  }
}

async function withTransaction(callback) {
  const context = await acquireContext();
  try {
    const result = await contextStorage.run(context, callback);
    await finishContext(context, true);
    return result;
  } catch (error) {
    await finishContext(context, false).catch((rollbackError) => {
      console.error('Could not finish the Back2You database transaction:', rollbackError.message);
    });
    throw error;
  }
}

// Saves this request's changes and releases the database lock before the response is
// sent. Call it ahead of slow work that needs no more saving (sending email, talking to
// file storage) so other requests are not kept waiting. Data read earlier stays usable;
// saving after this throws. Does nothing when PostgreSQL is not in use.
async function commitRequest() {
  const context = contextStorage.getStore();
  if (context) await finishContext(context, true);
}

function requestMiddleware() {
  return async (req, res, next) => {
    let configured;
    try {
      configured = isConfigured();
    } catch (error) {
      console.error('Invalid Supabase configuration:', error.message);
      return next(error);
    }
    if (!configured) return next();

    let context;
    try {
      context = await acquireContext();
    } catch (error) {
      console.error(`Could not start a Supabase request transaction (${connectionTarget()}):`, error.message);
      return next(error);
    }

    const originalEnd = res.end;
    const rollbackOnClose = () => {
      if (!res.writableFinished && !context.finished) {
        finishContext(context, false).catch((error) =>
          console.error('Could not close the abandoned Supabase transaction:', error.message)
        );
      }
    };
    res.once('close', rollbackOnClose);
    let ending = false;
    res.end = function (...args) {
      if (ending) return this;
      ending = true;
      // Already settled when the handler called commitRequest(); then this only waits for it.
      finishContext(context, res.statusCode < 500)
        .then(() => {
          res.removeListener('close', rollbackOnClose);
          originalEnd.apply(res, args);
        })
        .catch((error) => {
          console.error('Could not persist the Supabase request:', error.message);
          res.removeListener('close', rollbackOnClose);
          if (!res.headersSent) {
            res.statusCode = 500;
            originalEnd.call(res, JSON.stringify({ success: false, message: 'Could not save application data.' }));
          } else {
            originalEnd.call(res);
          }
        });
      return this;
    };
    contextStorage.run(context, () => next());
  };
}

async function initialize() {
  if (!isConfigured()) throw new Error('DATABASE_URL is required in production for Supabase PostgreSQL.');
  const connection = await getPool().connect();
  try {
    await createTables(connection);
  } finally {
    connection.release();
  }
}

async function importJsonFiles(dataDir) {
  const importedData = {};
  for (const name of Object.keys(collections)) {
    const filePath = path.join(dataDir, `${name}.json`);
    try {
      const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(value)) throw new TypeError(`Expected an array in ${filePath}.`);
      importedData[name] = value;
    } catch (error) {
      if (error.code === 'ENOENT') importedData[name] = [];
      else throw error;
    }
  }
  if (!importedData.users.length) {
    throw new Error('The JSON source must contain at least one user; no data was imported.');
  }

  await withTransaction(async () => {
    const context = contextStorage.getStore();
    const migration = await context.connection.query(
      'SELECT migration_key FROM app_migrations WHERE migration_key = $1',
      ['json-data-import-v1']
    );
    if (migration.rowCount) throw new Error('JSON data has already been imported into this database.');

    const existingAdmin =
      context.data.users.length === 1 &&
      context.data.items.length === 0 &&
      context.data.claims.length === 0 &&
      context.data.users[0].role === 'admin' &&
      context.data.users[0].email.toLowerCase() ===
        (process.env.ADMIN_EMAIL || 'admin@cspc.edu.ph').trim().toLowerCase()
        ? context.data.users[0]
        : null;
    if (Object.values(context.data).some((rows) => rows.length) && !existingAdmin) {
      throw new Error('The database is not empty; refusing to overwrite existing records.');
    }
    if (existingAdmin) {
      const importedAdmin = importedData.users.find(
        (user) => user.email.toLowerCase() === existingAdmin.email.toLowerCase()
      );
      if (!importedAdmin) importedData.users.unshift(existingAdmin);
      else importedAdmin.passwordHash = existingAdmin.passwordHash;
    }
    Object.assign(context.data, importedData);
    Object.keys(collections).forEach((name) => context.dirty.add(name));
    await context.connection.query('INSERT INTO app_migrations (migration_key) VALUES ($1)', ['json-data-import-v1']);
  });
  return Object.fromEntries(Object.entries(importedData).map(([name, rows]) => [name, rows.length]));
}

async function close() {
  if (!pool) return;
  const activePool = pool;
  pool = null;
  await activePool.end();
}

module.exports = {
  close,
  commitRequest,
  connectionTarget,
  deleteMessengerConfigDirect,
  getMessengerConfigDirect,
  getPool,
  importJsonFiles,
  initialize,
  isConfigured,
  readCollection,
  requestMiddleware,
  saveMessengerConfigDirect,
  withTransaction,
  writeCollection,
};
