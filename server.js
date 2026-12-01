// server.js - CSPC Lost & Found Management System (Node.js & Express)
// Hostinger injects production variables directly; load .env only for local development.
if (!['test', 'production'].includes(process.env.NODE_ENV)) require('dotenv').config();

const express = require('express');
const compression = require('compression');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const PgSessionStore = require('connect-pg-simple')(session);
const path = require('path');
const fs = require('fs');

const crypto = require('crypto');

const authRoutes = require('./routes/authRoutes');
const itemRoutes = require('./routes/itemRoutes');
const messengerRoutes = require('./routes/messengerRoutes');
const postgresStore = require('./services/postgresStore');

// Browser assets referenced by the HTML pages, mapped to their files on disk.
function assetFile(urlPath) {
  if (urlPath === '/icons.js') return path.join(__dirname, 'icons.js');
  if (urlPath === '/vendor/qrcode.js') return require.resolve('qrcode-generator/qrcode.js');
  if (urlPath === '/vendor/jsQR.js') return require.resolve('jsqr/dist/jsQR.js');
  // three's package.json "exports" map only lists the ESM/CJS entry points, so
  // the UMD/global build can't be resolved as a subpath import. Derive its path
  // from the main entry instead, since both files live in the same build/ dir.
  if (urlPath === '/vendor/three.min.js') return path.join(path.dirname(require.resolve('three')), 'three.min.js');
  if (urlPath === '/vendor/leaflet.js') return require.resolve('leaflet/dist/leaflet.js');
  if (urlPath === '/vendor/leaflet.css') return require.resolve('leaflet/dist/leaflet.css');
  const match = /^\/(css|js)\/([\w.-]+)$/.exec(urlPath);
  return match ? path.join(__dirname, match[1], match[2]) : null;
}

// Page HTML and asset hashes are cached, keyed by each file's modification time and
// size. A cheap stat per request keeps them right even when a deploy updates files
// without restarting the app: before, production kept serving the HTML it had built
// at startup (e.g. a page without a newly added button) next to newer scripts.
function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

const assetVersions = new Map();
function assetVersion(urlPath) {
  const file = assetFile(urlPath);
  const signature = file ? fileSignature(file) : null;
  const cached = assetVersions.get(urlPath);
  if (!cached || cached.signature !== signature) {
    let version = null;
    try {
      version = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    } catch {
      // Unknown or missing asset: leave its URL unversioned.
    }
    assetVersions.set(urlPath, { signature, version });
  }
  return assetVersions.get(urlPath).version;
}

// Stamp every CSS/JS link with a hash of its contents so browsers fetch new files
// after each deploy without anyone editing ?v= tags by hand.
const ASSET_LINK = /(src|href)="(\/(?:css|js|vendor)\/[\w.-]+|\/icons\.js)(?:\?v=[^"]*)?"/g;
const pageCache = new Map();
function sendPage(res, file) {
  const cached = pageCache.get(file);
  const fresh =
    cached &&
    cached.signature === fileSignature(file) &&
    cached.assets.every(([urlPath, version]) => assetVersion(urlPath) === version);
  if (!fresh) {
    const assets = [];
    const html = fs.readFileSync(file, 'utf8').replace(ASSET_LINK, (whole, attr, urlPath) => {
      const version = assetVersion(urlPath);
      assets.push([urlPath, version]);
      return version ? `${attr}="${urlPath}?v=${version}"` : whole;
    });
    pageCache.set(file, { signature: fileSignature(file), assets, html });
  }
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(pageCache.get(file).html);
}

// Versioned asset URLs never change content, so they can be cached for a year.
function setAssetCacheHeaders(res) {
  res.set('Cache-Control', res.req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
}

function createApp() {
  const app = express();
  // Replaced with a pending promise by startServer() while startup's own database setup
  // (CREATE TABLE/admin bootstrap) is in flight; resolved/rejected when that finishes.
  // Left already-resolved otherwise (tests call createApp() directly, with no Postgres
  // configured, and no startServer() to ever resolve it).
  app.locals.dbReady = Promise.resolve();
  const isProduction = process.env.NODE_ENV === 'production';
  // Resolve configured paths once so sendFile/static serving work with values
  // such as DATA_DIR=./data in production environments.
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  const sessionSecret = process.env.SESSION_SECRET || (isProduction ? '' : 'cspc-lostfound-development-only');

  if (!sessionSecret) {
    throw new Error('SESSION_SECRET must be configured in production.');
  }

  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  if (isProduction) {
    app.set('trust proxy', 1);
  }

  app.disable('x-powered-by');
  // Gzips HTML/CSS/JS/JSON responses (notably the 600KB+ three.min.js bundle on first
  // visit); already-compressed formats like images skip it automatically.
  app.use(compression());
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      // Location only for this site's own pages: the handover meetup asks for one reading
      // when a student agrees to share it. Embedded frames can never ask.
      // The microphone is allowed for this site's own pages only, for dictating a report in
      // the Quick Report Assistant. Display-capture and camera are allowed the same way, for
      // the built-in QR scanner: it shares the screen/window/tab on devices that support that,
      // and falls back to the camera on phones (no screen-capture API) for a printed sticker.
      // Third-party frames still get nothing, and frames of this site are blocked outright by
      // frame-ancestors/X-Frame-Options, so (self) is the whole surface. The browser still asks
      // the student before any audio/video is captured or a screen is shared.
      'Permissions-Policy': 'geolocation=(self), microphone=(self), display-capture=(self), camera=(self)',
      // Scripts only from this site (no inline code or handlers); inline style
      // attributes are still used by some markup. QR codes and photo previews use data:/blob: images.
      // OpenStreetMap tiles draw the small map of a shared meetup location.
      'Content-Security-Policy': [
        "default-src 'self'",
        // Google Identity Services (the "Sign in with Google" button) loads its script
        // from here and renders its button/consent prompt in an iframe from here too.
        "script-src 'self' https://accounts.google.com/gsi/client",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob: https://tile.openstreetmap.org",
        "connect-src 'self' https://accounts.google.com",
        'frame-src https://accounts.google.com',
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    });
    if (isProduction) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    next();
  });

  // Cheap enough to ping every few minutes to stop a host that recycles an idle Node
  // process (e.g. Hostinger's lsnode, which exits after 300s with no requests) from ever
  // doing so - avoiding the cold-start restart that otherwise races incoming requests
  // against startup's own database setup for the same small connection pool (see
  // app.locals.dbReady below). Registered ahead of that gate so it never waits on it.
  app.get('/healthz', (req, res) => res.sendStatus(200));

  // Queues requests behind startup's database setup instead of letting them race it for
  // the same handful of pool connections - that race is what produced bursts of "timeout
  // exceeded when trying to connect" after a cold start.
  app.use((req, res, next) => {
    app.locals.dbReady.then(() => next(), next);
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: true, limit: '64kb' }));
  // A database-backed store so sessions survive restarts/redeploys on hosts with ephemeral
  // disks; local dev and tests (no DATABASE_URL) fall back to on-disk sessions.
  const sessionStore = postgresStore.isConfigured()
    ? new PgSessionStore({ pool: postgresStore.getPool(), tableName: 'app_sessions', createTableIfMissing: true })
    : new FileStore({ path: path.join(dataDir, 'sessions'), ttl: 86400, retries: 0 });

  app.use(
    session({
      name: 'cspc.sid',
      secret: sessionSecret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: 1000 * 60 * 60 * 24,
      },
    })
  );

  // A session whose account was deleted starts over as a signed-out visitor.
  app.use((req, res, next) => {
    if (req.session?.user && authRoutes.isAccountRemoved(req.session.user.id)) {
      return req.session.regenerate(() => next());
    }
    next();
  });

  // The admin-managed allowlist only gates signing in or registering (enforced in
  // authRoutes' own isEmailAllowed() checks, with a clearer message there); browsing
  // the public site and its Items dashboard stays open to anonymous visitors.

  // API responses are per-user and change on every write: never let a browser or the
  // host's edge cache keep one (a cached "My Reports" list would make a saved edit look
  // lost). Routes that serve immutable files (report photos) set their own header.
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Upload routes open their transaction (which takes the app-wide store lock) inside the
  // route, after the photo has fully arrived, so a slow phone upload never blocks everyone.
  const databaseRequest = postgresStore.requestMiddleware();
  const opensOwnTransaction = (req) =>
    (req.method === 'POST' && ['/items', '/items/'].includes(req.path)) ||
    (req.method === 'PATCH' && /^\/items\/[^/]+\/?$/.test(req.path));
  app.use('/api', (req, res, next) => {
    if (opensOwnTransaction(req)) return next();
    databaseRequest(req, res, next);
  });
  // A session whose email was blocked after it signed in starts over as a signed-out
  // visitor. This reads the (database-backed) blocklist, so it must run after
  // databaseRequest has opened this request's transaction context.
  app.use('/api', (req, res, next) => {
    try {
      if (req.session?.user && authRoutes.isEmailBlocked(req.session.user.email)) {
        return req.session.regenerate(() => next());
      }
    } catch {
      // No transaction context for this request (e.g. the multipart item-upload
      // route skips it above); the next /api request will still catch a blocked session.
    }
    next();
  });
  app.use('/api/auth', authRoutes);
  app.use('/api/items', itemRoutes);
  app.use('/api/messenger', messengerRoutes);
  app.use('/api/stats', (req, res) => res.redirect('/api/items/stats'));
  app.use('/uploads', express.static(path.join(dataDir, 'uploads'), { fallthrough: false, maxAge: '7d' }));

  const page = (name) => path.join(__dirname, 'pages', name);

  app.get('/admin.html', (req, res) => {
    if (!req.session?.user) return res.redirect('/login?redirect=/admin.html');
    if (req.session.user.role !== 'admin') return res.redirect('/');
    sendPage(res, path.join(__dirname, 'admin.html'));
  });

  app.get(['/browse.html', '/item-detail.html'], (req, res) => res.redirect(302, '/index.html#items'));
  app.get('/report-lost.html', (req, res) => res.redirect(302, '/index.html?report=lost#itemForm'));
  app.get('/report-found.html', (req, res) => res.redirect(302, '/index.html?report=found#itemForm'));
  app.get(['/found', '/match-reference', '/index.html'], (req, res) => sendPage(res, page('index.html')));
  app.get(['/home', '/home.html'], (req, res) => {
    if (req.session?.user) return res.redirect(302, '/');
    sendPage(res, page('home.html'));
  });
  // Signed-in students and employees go straight to the portal; visitors see the public landing page.
  app.get('/', (req, res) => {
    const user = req.session?.user;
    if (user?.role === 'admin') return res.redirect(302, '/admin.html');
    sendPage(res, page(user ? 'index.html' : 'home.html'));
  });
  app.get('/login', (req, res) => {
    const user = req.session?.user;
    if (user?.role === 'admin') return res.redirect(302, '/admin.html');
    if (user?.role === 'student' || user?.role === 'employee') return res.redirect(302, '/');
    sendPage(res, page('login.html'));
  });
  app.get(['/login.html', '/about.html'], (req, res) => sendPage(res, page(path.basename(req.path))));

  // Named "pages", not "public": some Node.js hosts (Hostinger included) serve a
  // top-level "public" directory directly from their edge/CDN, bypassing this app -
  // and with it the allowlist gate above. Keeping the HTML pages under a
  // non-conventional name forces every request through this Express app instead.
  app.use(express.static(path.join(__dirname, 'pages')));
  // Serve only browser assets from the project root; server code, scripts and data stay private.
  app.use('/css', express.static(path.join(__dirname, 'css'), { setHeaders: setAssetCacheHeaders }));
  app.use('/js', express.static(path.join(__dirname, 'js'), { setHeaders: setAssetCacheHeaders }));
  app.get(
    [
      '/icons.js',
      '/vendor/qrcode.js',
      '/vendor/jsQR.js',
      '/vendor/three.min.js',
      '/vendor/leaflet.js',
      '/vendor/leaflet.css',
    ],
    (req, res) => {
      setAssetCacheHeaders(res);
      res.sendFile(assetFile(req.path));
    }
  );

  app.use('/api/*', (req, res) => res.status(404).json({ success: false, message: 'API endpoint not found.' }));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ success: false, message: 'Image must be 5 MB or smaller.' });
    }
    if (err.name === 'MulterError' || err.status || err.type === 'entity.too.large') {
      return res
        .status(err.status === 413 || err.type === 'entity.too.large' ? 413 : err.status || 400)
        .json({ success: false, message: err.message || 'Invalid upload.' });
    }
    if (req.path.startsWith('/api/')) {
      console.error('API error:', err);
      return res.status(500).json({ success: false, message: 'An unexpected server error occurred.' });
    }
    console.error('Server error:', err);
    res.status(500).send('An unexpected server error occurred.');
  });

  return app;
}

// Two instances can end up starting at almost the same moment (a deploy's old and new
// process briefly overlapping, or a crash-looping restart), and their first-run
// CREATE/ALTER TABLE statements then collide on Postgres's system catalog with
// "tuple concurrently updated" - transient, and gone as soon as the other instance's
// statement commits, so retry a few times instead of crashing the whole process over
// a race that clears itself within a second or two.
async function initializeDatabaseWithRetry(attempts = 5, baseDelayMs = 500) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await postgresStore.initialize();
      return;
    } catch (error) {
      const retryable = /tuple concurrently updated|deadlock detected/i.test(error.message);
      if (!retryable || attempt === attempts) throw error;
      const delay = baseDelayMs * attempt + Math.random() * baseDelayMs;
      console.warn(
        `Database setup hit a transient conflict (attempt ${attempt}/${attempts}), retrying in ${Math.round(delay)}ms:`,
        error.message
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function startServer() {
  const PORT = process.env.PORT || 3000;
  const app = createApp();
  const needsDb = process.env.NODE_ENV === 'production' || postgresStore.isConfigured();

  let settleDbReady, failDbReady;
  if (needsDb) {
    app.locals.dbReady = new Promise((resolve, reject) => {
      settleDbReady = resolve;
      failDbReady = reject;
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => console.log(`Server running at: http://localhost:${PORT}`));

  // Bind the port before remote database setup so managed hosts can detect
  // the application within their startup timeout; requests that arrive before it
  // finishes wait on app.locals.dbReady (see createApp) instead of racing it.
  try {
    if (needsDb) await initializeDatabaseWithRetry();
    await authRoutes.ensureDefaultAdminAccount();
    if (settleDbReady) settleDbReady();
  } catch (error) {
    if (failDbReady) failDbReady(error);
    server.close(() => {});
    throw error;
  }
  return server;
}

if (process.env.NODE_ENV !== 'test') {
  startServer().catch((error) => {
    console.error('Server startup failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { createApp, startServer };
