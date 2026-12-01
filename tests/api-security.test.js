const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const net = require('node:net');
const test = require('node:test');
const bcrypt = require('bcryptjs');

let dataDir;
let appServer;
let baseUrl;
let createApp;

const adminPassword = 'AdminPass1!';
const studentPassword = 'StudentPass1!';
// Emailed sign-in and sign-up codes are fixed in tests (see test.before).
const TEST_OTP = '246810';
const smtpEnvironmentKeys = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'APP_BASE_URL',
];
const originalSmtpEnvironment = Object.fromEntries(smtpEnvironmentKeys.map((key) => [key, process.env[key]]));

function fixtureUser(id, email, password, role) {
  return {
    id,
    email,
    passwordHash: bcrypt.hashSync(password, 4),
    fullName: role === 'admin' ? 'CSPC Admin' : 'Test Student',
    studentId: role === 'admin' ? 'N/A' : '2026001',
    role,
    department: 'CCS',
    createdAt: new Date().toISOString(),
  };
}

// Enters the emailed code for the sign-in or sign-up waiting in this session.
function verifyCode(cookie, code = TEST_OTP, headers = {}) {
  return fetch(`${baseUrl}/api/auth/verify-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: JSON.stringify({ code }),
  });
}

// A verified account (student or admin) signs in with the password alone, no emailed
// code; returns the signed-in session cookie.
async function login(email, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.user, 'the password alone signs in a verified account');
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const sessionResponse = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal((await sessionResponse.json()).authenticated, true);
  return cookie;
}

function reportFormData(photo, overrides = {}) {
  const form = new FormData();
  const fields = {
    title: 'Test umbrella',
    category: 'Others',
    type: 'lost',
    location: 'Main Building',
    contact: 'test@example.edu',
    desc: 'Black umbrella with a wooden handle.',
    verification: 'Private mark on the handle',
    ...overrides,
  };
  Object.entries(fields).forEach(([key, value]) => form.set(key, value));
  if (photo) form.set('photo', photo, 'test-image.png');
  return form;
}

async function startSmtpCaptureServer() {
  const messages = [];
  let recipient;
  const server = net.createServer((socket) => {
    let input = '';
    let dataLines = [];
    let inData = false;
    socket.write('220 localhost ESMTP\r\n');

    socket.on('data', (chunk) => {
      input += chunk.toString();
      let lineEnd = input.indexOf('\r\n');
      while (lineEnd !== -1) {
        const line = input.slice(0, lineEnd);
        input = input.slice(lineEnd + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push({ recipient, content: dataLines.join('\r\n') });
            dataLines = [];
            socket.write('250 Message accepted\r\n');
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
        } else if (/^EHLO /i.test(line) || /^HELO /i.test(line)) {
          socket.write('250 localhost\r\n');
        } else if (/^MAIL FROM:/i.test(line)) {
          socket.write('250 Sender accepted\r\n');
        } else if (/^RCPT TO:/i.test(line)) {
          recipient = line;
          socket.write('250 Recipient accepted\r\n');
        } else if (/^DATA$/i.test(line)) {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^QUIT$/i.test(line)) {
          socket.write('221 Bye\r\n');
        } else {
          socket.write('250 OK\r\n');
        }

        lineEnd = input.indexOf('\r\n');
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, messages, port: server.address().port };
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cspc-lostfound-test-'));
  process.env.DATA_DIR = dataDir;
  process.env.NODE_ENV = 'test';
  process.env.SESSION_SECRET = 'test-only-session-secret';
  smtpEnvironmentKeys.forEach((key) => delete process.env[key]);

  const users = [
    fixtureUser('admin-test', 'admin@cspc.edu.ph', adminPassword, 'admin'),
    fixtureUser('student-test', 'student@my.cspc.edu.ph', studentPassword, 'student'),
    fixtureUser('match-student-test', 'match.student@my.cspc.edu.ph', studentPassword, 'student'),
    fixtureUser('flag-student-test', 'flag.student@my.cspc.edu.ph', studentPassword, 'student'),
  ];
  fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify(users));
  fs.writeFileSync(
    path.join(dataDir, 'items.json'),
    JSON.stringify([
      {
        id: 11,
        refCode: 'CSPC-LF-2026-011',
        title: 'Found umbrella',
        category: 'Others',
        type: 'found',
        location: 'Main Building',
        desc: 'Black umbrella with a wooden handle.',
        contact: 'private-contact@example.edu',
        verification: 'Private serial clue',
        claimantProof: 'Private claim proof',
        reportedBy: 'reporter-test',
        status: 'active',
        claimed: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 12,
        refCode: 'CSPC-REG-QR-0012',
        title: 'Registered laptop',
        category: 'Electronics',
        type: 'registered',
        location: 'Library',
        contact: 'Owner Name (owner@example.edu)',
        ownerEmail: 'owner@example.edu',
        reportedBy: 'student-test',
        notifications: [],
        status: 'registered',
        claimed: false,
      },
      {
        id: 13,
        refCode: 'CSPC-LF-2026-013',
        title: 'Found notebook',
        category: 'Books & Documents',
        type: 'found',
        location: 'Library',
        desc: 'Green notebook with a fabric cover.',
        contact: 'notebook-reporter@example.edu',
        verification: 'Private page detail',
        reportedBy: 'reporter-test',
        status: 'active',
        claimed: false,
      },
      {
        id: 14,
        refCode: 'CSPC-LF-2026-014',
        title: 'Found water bottle',
        category: 'Others',
        type: 'found',
        location: 'Gymnasium',
        desc: 'Blue bottle with a silver cap.',
        verification: 'Small star scratched under the base',
        reportedBy: 'reporter-test',
        status: 'active',
        claimed: false,
      },
      {
        id: 16,
        refCode: 'CSPC-LF-2026-016',
        title: 'Claimed found jacket',
        category: 'Clothing',
        type: 'found',
        location: 'Cafeteria',
        desc: 'A jacket already returned to its owner.',
        status: 'active',
        claimed: true,
      },
      {
        id: 15,
        refCode: 'CSPC-LF-2026-015',
        title: 'Claimed lost wallet',
        category: 'Others',
        type: 'lost',
        location: 'Cafeteria',
        desc: 'A wallet that has been returned to its owner.',
        status: 'claimed',
        claimed: false,
      },
      {
        id: 17,
        refCode: 'CSPC-LF-2026-017',
        title: 'Lost green notebook',
        category: 'Books & Documents',
        type: 'lost',
        location: 'Library',
        desc: 'Green notebook with a fabric cover.',
        reportedBy: 'student-test',
        status: 'archived',
        claimed: false,
      },
      {
        id: 18,
        refCode: 'CSPC-LF-2026-018',
        title: 'Lost water bottle',
        category: 'Others',
        type: 'lost',
        location: 'Gymnasium',
        desc: 'Blue bottle with a silver cap.',
        reportedBy: 'student-test',
        status: 'archived',
        claimed: false,
      },
    ])
  );

  ({ createApp } = require('../server'));
  require('../routes/authRoutes').setOtpCodeGeneratorForTests(() => TEST_OTP);
  appServer = createApp().listen(0);
  await new Promise((resolve) => appServer.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

test.after(async () => {
  if (appServer)
    await new Promise((resolve, reject) => appServer.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  delete process.env.SESSION_SECRET;
  smtpEnvironmentKeys.forEach((key) => {
    if (originalSmtpEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = originalSmtpEnvironment[key];
  });
  process.env.NODE_ENV = 'development';
});

function registrationBody(overrides = {}) {
  return JSON.stringify({
    fullName: 'New Student',
    email: 'new.student@my.cspc.edu.ph',
    ...overrides,
  });
}

// Finishes sign-up on a specific session: sets the password /complete-registration
// collects only after /verify-code has confirmed that session controls the inbox.
function completeRegistration(cookie, password = studentPassword) {
  return fetch(`${baseUrl}/api/auth/complete-registration`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ password }),
  });
}

async function postJson(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

test('registration accepts only @my.cspc.edu.ph student addresses', async () => {
  for (const email of [
    'admin@cspc.edu.ph',
    'someone@gmail.com',
    'student@my.cspc.edu.ph.evil.com',
    'student@fake.my.cspc.edu.ph',
    'stu dent@my.cspc.edu.ph',
    'a@b@my.cspc.edu.ph',
  ]) {
    const response = await postJson(`${baseUrl}/api/auth/register`, registrationBody({ email }));
    assert.equal(response.status, 400, email);
  }
  const loginResponse = await postJson(
    `${baseUrl}/api/auth/login`,
    JSON.stringify({ email: 'someone@gmail.com', password: 'StudentPass1!' })
  );
  assert.equal(loginResponse.status, 400);
});

test('new accounts are confirmed with the emailed code, then create a password, before they can sign in', async (t) => {
  const smtp = await startSmtpCaptureServer();
  const mailEnvironment = Object.fromEntries(smtpEnvironmentKeys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    await new Promise((resolve) => smtp.server.close(resolve));
    Object.entries(mailEnvironment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_FROM = 'Back2You <noreply@example.edu>';
  process.env.APP_BASE_URL = baseUrl;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;

  // Someone without access to the inbox registers the address first.
  const squatterResponse = await postJson(`${baseUrl}/api/auth/register`, registrationBody());
  assert.equal(squatterResponse.status, 201);
  assert.equal((await squatterResponse.json()).otpRequired, true);
  const squatterCookie = squatterResponse.headers.get('set-cookie').split(';')[0];

  const response = await postJson(`${baseUrl}/api/auth/register`, registrationBody());
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.otpRequired, true);
  assert.equal(result.purpose, 'signup');
  assert.equal(result.emailSent, true);
  assert.equal(result.user, undefined);
  const pendingCookie = response.headers.get('set-cookie').split(';')[0];
  const pendingSession = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: pendingCookie } });
  assert.equal((await pendingSession.json()).authenticated, false);

  const users = JSON.parse(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8'));
  const pending = users.filter((user) => user.email === 'new.student@my.cspc.edu.ph');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].emailVerified, false);
  assert.equal(pending[0].passwordHash, undefined, 'no password is collected until the code is verified');
  assert.equal(pending[0].department, '');
  assert.equal(pending[0].studentId, 'N/A');
  assert.equal(pending[0].verificationTokenHash, undefined, 'no confirmation link is issued any more');

  const latestEmail = smtp.messages.at(-1);
  assert.match(latestEmail.recipient, /new\.student@my\.cspc\.edu\.ph/);
  const emailContent = latestEmail.content.replace(/=\r\n/g, '').replace(/=3D/g, '=');
  assert.match(emailContent, new RegExp(`Back2You Email Verification Code: ${TEST_OTP}`));

  // The squatter's pending code died when the real owner re-registered the address.
  const squatterVerify = await verifyCode(squatterCookie);
  assert.equal(squatterVerify.status, 400);
  assert.equal((await squatterVerify.json()).code, 'OTP_MISSING');

  // A code is only good in the browser that asked for it.
  const noSession = await postJson(`${baseUrl}/api/auth/verify-code`, JSON.stringify({ code: TEST_OTP }));
  assert.equal(noSession.status, 400);

  const wrong = await verifyCode(pendingCookie, '000000');
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).attemptsLeft, 4);

  const verified = await verifyCode(pendingCookie);
  assert.equal(verified.status, 200);
  const verifiedBody = await verified.json();
  assert.equal(verifiedBody.passwordRequired, true);
  assert.equal(verifiedBody.email, 'new.student@my.cspc.edu.ph');
  assert.equal(verifiedBody.user, undefined, 'the code alone does not sign anyone in any more');
  const notYetSignedIn = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: pendingCookie } });
  assert.equal((await notYetSignedIn.json()).authenticated, false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8')).find(
      (user) => user.email === 'new.student@my.cspc.edu.ph'
    ).emailVerified,
    false,
    'still unverified until a password is created'
  );

  // The code is spent: the old pending session cannot use it again.
  const reused = await verifyCode(pendingCookie);
  assert.equal(reused.status, 400);

  // No one can set a password on this account without first verifying the code in their session.
  const completeNoSession = await fetch(`${baseUrl}/api/auth/complete-registration`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: studentPassword }),
  });
  assert.equal(completeNoSession.status, 400);
  assert.equal((await completeNoSession.json()).code, 'PENDING_MISSING');

  // A weak password is rejected before anything is saved.
  const weak = await completeRegistration(pendingCookie, 'weak');
  assert.equal(weak.status, 400);
  assert.ok((await weak.json()).errors.length > 0);

  const completed = await completeRegistration(pendingCookie);
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).user.email, 'new.student@my.cspc.edu.ph');
  const signedInCookie = completed.headers.get('set-cookie').split(';')[0];
  const session = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: signedInCookie } });
  assert.equal((await session.json()).authenticated, true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8')).find(
      (user) => user.email === 'new.student@my.cspc.edu.ph'
    ).emailVerified,
    true
  );

  // The verified session is spent: it cannot be used to set a second password.
  const completedAgain = await completeRegistration(pendingCookie);
  assert.equal(completedAgain.status, 400);

  await login('new.student@my.cspc.edu.ph', studentPassword);

  const itemsResponse = await fetch(`${baseUrl}/api/items`);
  assert.equal((await itemsResponse.json()).items.length, 5);

  const duplicateResponse = await postJson(`${baseUrl}/api/auth/register`, registrationBody());
  assert.equal(duplicateResponse.status, 409);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8')).filter(
      (user) => user.email === 'new.student@my.cspc.edu.ph'
    ).length,
    1
  );
});

test('a pending sign-up cannot sign in with any password until the code is verified and a password is created', async () => {
  const register = await postJson(
    `${baseUrl}/api/auth/register`,
    registrationBody({ email: 'late.confirmer@my.cspc.edu.ph' })
  );
  assert.equal(register.status, 201);
  // Read the whole response: the session is saved before the response finishes.
  assert.equal((await register.json()).otpRequired, true);
  const cookie = register.headers.get('set-cookie').split(';')[0];

  // No password has ever been set on this account, so any guess is just a wrong password.
  const blockedLogin = await postJson(
    `${baseUrl}/api/auth/login`,
    JSON.stringify({ email: 'late.confirmer@my.cspc.edu.ph', password: studentPassword })
  );
  assert.equal(blockedLogin.status, 401);

  const verified = await verifyCode(cookie);
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).passwordRequired, true);

  const completed = await completeRegistration(cookie);
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).user.email, 'late.confirmer@my.cspc.edu.ph');
});

test('sign-up codes allow five tries, expire with the session and resend at most once a minute', async () => {
  const start = await postJson(
    `${baseUrl}/api/auth/register`,
    registrationBody({ email: 'five.tries@my.cspc.edu.ph' })
  );
  assert.equal(start.status, 201);
  // Read the whole response: the session is saved before the response finishes.
  assert.equal((await start.json()).otpRequired, true);
  const cookie = start.headers.get('set-cookie').split(';')[0];

  const badFormat = await verifyCode(cookie, '12ab');
  assert.equal((await badFormat.json()).code, 'OTP_FORMAT');

  const resendTooSoon = await fetch(`${baseUrl}/api/auth/resend-code`, { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(resendTooSoon.status, 429);
  assert.ok((await resendTooSoon.json()).retryAfter > 0);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await verifyCode(cookie, '111111');
    assert.equal(response.status, 400);
    assert.equal((await response.json()).attemptsLeft, 5 - attempt);
  }
  // Even the right code is refused once the tries are used up.
  const locked = await verifyCode(cookie);
  assert.equal(locked.status, 400);
  assert.equal((await locked.json()).code, 'OTP_EXPIRED');
  const session = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal((await session.json()).authenticated, false);
});

test('student accounts cannot sign in with the staff domain and repeated failures are throttled', async () => {
  const staffDomain = await postJson(
    `${baseUrl}/api/auth/login`,
    JSON.stringify({ email: 'student@cspc.edu.ph', password: studentPassword })
  );
  assert.equal(staffDomain.status, 401);

  const email = 'password.guesser@my.cspc.edu.ph';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await postJson(`${baseUrl}/api/auth/login`, JSON.stringify({ email, password: 'WrongPass1!' }));
    assert.equal(response.status, 401);
  }
  const locked = await postJson(`${baseUrl}/api/auth/login`, JSON.stringify({ email, password: 'WrongPass1!' }));
  assert.equal(locked.status, 429);
});

test('server source, scripts and data files are not publicly served', async () => {
  for (const url of [
    '/services/email.js',
    '/scripts/manage-admin.js',
    '/routes/authRoutes.js',
    '/data/items.json',
    '/server.js',
    '/package.json',
    '/README.md',
    '/.env',
  ]) {
    const response = await fetch(`${baseUrl}${url}`);
    assert.equal(response.status, 404, url);
  }
  const asset = await fetch(`${baseUrl}/js/login.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
});

test('forgotten passwords can be reset once through the emailed link', async (t) => {
  const smtp = await startSmtpCaptureServer();
  const mailEnvironment = Object.fromEntries(smtpEnvironmentKeys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    await new Promise((resolve) => smtp.server.close(resolve));
    Object.entries(mailEnvironment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_FROM = 'Back2You <noreply@example.edu>';
  process.env.APP_BASE_URL = baseUrl;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;

  const outsider = await postJson(
    `${baseUrl}/api/auth/forgot-password`,
    JSON.stringify({ email: 'someone@gmail.com' })
  );
  assert.equal(outsider.status, 400);

  const unknown = await postJson(
    `${baseUrl}/api/auth/forgot-password`,
    JSON.stringify({ email: 'nobody.here@my.cspc.edu.ph' })
  );
  const known = await postJson(
    `${baseUrl}/api/auth/forgot-password`,
    JSON.stringify({ email: 'new.student@my.cspc.edu.ph' })
  );
  assert.equal(unknown.status, 200);
  assert.equal(known.status, 200);
  // Same wording either way, so the form cannot be used to discover accounts.
  assert.equal(
    (await unknown.json()).message.replace('nobody.here', 'X'),
    (await known.json()).message.replace('new.student', 'X')
  );
  assert.equal(smtp.messages.length, 1);
  assert.match(smtp.messages[0].recipient, /new\.student@my\.cspc\.edu\.ph/);

  const emailContent = smtp.messages[0].content.replace(/=\r\n/g, '').replace(/=3D/g, '=');
  assert.match(emailContent, /Reset your Back2You password/);
  const token = emailContent.match(/login\?reset=([a-f0-9]{64})/)[1];

  const weak = await postJson(`${baseUrl}/api/auth/reset-password`, JSON.stringify({ token, password: 'short' }));
  assert.equal(weak.status, 400);

  const forged = await postJson(
    `${baseUrl}/api/auth/reset-password`,
    JSON.stringify({ token: 'f'.repeat(64), password: 'BrandNew1!pass' })
  );
  assert.equal(forged.status, 400);
  assert.equal((await forged.json()).code, 'RESET_LINK_INVALID');

  const reset = await postJson(
    `${baseUrl}/api/auth/reset-password`,
    JSON.stringify({ token, password: 'BrandNew1!pass' })
  );
  assert.equal(reset.status, 200);

  const reused = await postJson(
    `${baseUrl}/api/auth/reset-password`,
    JSON.stringify({ token, password: 'Another1!pass' })
  );
  assert.equal(reused.status, 400);

  const oldPassword = await postJson(
    `${baseUrl}/api/auth/login`,
    JSON.stringify({ email: 'new.student@my.cspc.edu.ph', password: 'StudentPass1!' })
  );
  assert.equal(oldPassword.status, 401);
  await login('new.student@my.cspc.edu.ph', 'BrandNew1!pass');

  const users = JSON.parse(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8'));
  const user = users.find((entry) => entry.email === 'new.student@my.cspc.edu.ph');
  assert.equal(user.passwordResetTokenHash, undefined);
});

test('signed-in users can change their password only with the current one', async () => {
  const unauthenticated = await postJson(
    `${baseUrl}/api/auth/change-password`,
    JSON.stringify({ currentPassword: 'x', newPassword: 'y' })
  );
  assert.equal(unauthenticated.status, 401);

  const cookie = await login('new.student@my.cspc.edu.ph', 'BrandNew1!pass');
  const change = (body) =>
    fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });

  const wrongCurrent = await change({ currentPassword: 'NotMyPass1!', newPassword: 'Changed1!pass' });
  assert.equal(wrongCurrent.status, 400);
  const weak = await change({ currentPassword: 'BrandNew1!pass', newPassword: 'weak' });
  assert.equal(weak.status, 400);
  const same = await change({ currentPassword: 'BrandNew1!pass', newPassword: 'BrandNew1!pass' });
  assert.equal(same.status, 400);

  const changed = await change({ currentPassword: 'BrandNew1!pass', newPassword: 'Changed1!pass' });
  assert.equal(changed.status, 200);
  assert.ok(changed.headers.get('set-cookie'), 'session is re-issued after a password change');

  const oldPassword = await postJson(
    `${baseUrl}/api/auth/login`,
    JSON.stringify({ email: 'new.student@my.cspc.edu.ph', password: 'BrandNew1!pass' })
  );
  assert.equal(oldPassword.status, 401);
  await login('new.student@my.cspc.edu.ph', 'Changed1!pass');

  const users = await fetch(`${baseUrl}/api/auth/users`, {
    headers: { Cookie: await login('admin@cspc.edu.ph', adminPassword) },
  });
  const listed = (await users.json()).users;
  assert.ok(
    listed.every(
      (user) => !('passwordHash' in user) && !('passwordResetTokenHash' in user) && !('verificationTokenHash' in user)
    )
  );
});

test('public item responses exclude private fields', async () => {
  for (const privatePath of ['/data/users.json', '/routes/authRoutes.js', '/server.js', '/package.json']) {
    const response = await fetch(`${baseUrl}${privatePath}`);
    assert.equal(response.status, 404, `${privatePath} should not be publicly served`);
  }

  const response = await fetch(`${baseUrl}/api/items`);
  assert.equal(response.status, 200);
  const { items } = await response.json();
  assert.equal(items.length, 5);
  for (const field of ['contact', 'verification', 'claimantProof', 'reportedBy', 'notifications', 'ownerEmail']) {
    assert.equal(Object.hasOwn(items[0], field), false, `public response should omit ${field}`);
  }
});

test('retries with the same report key return the original item instead of duplicating it', async (t) => {
  const submissionKey = 'report-submit-duplicate-test-01';
  const report = {
    title: 'Blue insulated water bottle',
    category: 'Others',
    type: 'lost',
    location: 'Library',
    contact: 'student@example.edu',
    desc: 'Blue bottle with a silver cap and a small sticker.',
  };
  t.after(() => {
    const itemsPath = path.join(dataDir, 'items.json');
    const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).filter((item) => item.submissionKey !== submissionKey);
    fs.writeFileSync(itemsPath, JSON.stringify(items));
  });

  const originalResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Idempotency-Key': submissionKey },
    body: reportFormData(null, report),
  });
  assert.equal(originalResponse.status, 201);
  const original = await originalResponse.json();
  assert.equal(Object.hasOwn(original.item, 'submissionKey'), false);

  const retryResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Idempotency-Key': submissionKey },
    body: reportFormData(null, report),
  });
  assert.equal(retryResponse.status, 200);
  const retry = await retryResponse.json();
  assert.equal(retry.duplicate, true);
  assert.equal(retry.item.id, original.item.id);
  assert.equal(retry.item.refCode, original.item.refCode);

  const changedPayloadResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { 'Idempotency-Key': submissionKey },
    body: reportFormData(null, { ...report, desc: 'A different item description for this report.' }),
  });
  assert.equal(changedPayloadResponse.status, 409);

  const savedItems = JSON.parse(fs.readFileSync(path.join(dataDir, 'items.json'), 'utf8'));
  assert.equal(savedItems.filter((item) => item.submissionKey === submissionKey).length, 1);
});

test('claimed items are excluded from lost and found results and included in claimed results', async () => {
  const lostResponse = await fetch(`${baseUrl}/api/items?type=lost`);
  assert.equal(lostResponse.status, 200);
  assert.deepEqual((await lostResponse.json()).items, []);

  const foundResponse = await fetch(`${baseUrl}/api/items?type=found`);
  assert.equal(foundResponse.status, 200);
  assert.deepEqual(
    (await foundResponse.json()).items.map((item) => item.id),
    [11, 13, 14]
  );

  const claimedResponse = await fetch(`${baseUrl}/api/items?status=claimed`);
  assert.equal(claimedResponse.status, 200);
  const claimedItems = (await claimedResponse.json()).items;
  assert.deepEqual(
    claimedItems.map((item) => item.id).sort((a, b) => a - b),
    [15, 16]
  );
});

test('home page stats match the public lists and leave out private belongings', async () => {
  const listed = async (query) => (await (await fetch(`${baseUrl}/api/items${query}`)).json()).items.length;
  const response = await fetch(`${baseUrl}/api/items/stats`);
  assert.equal(response.status, 200);
  const { stats } = await response.json();
  assert.deepEqual(stats, {
    total: await listed(''),
    lost: await listed('?type=lost'),
    found: await listed('?type=found'),
    claimed: await listed('?status=claimed'),
  });
});

test('registered belongings are private except through QR reference lookup', async () => {
  const directResponse = await fetch(`${baseUrl}/api/items/12`);
  assert.equal(directResponse.status, 404);

  const idLookup = await fetch(`${baseUrl}/api/items/qr-lookup/12`);
  assert.equal(idLookup.status, 404);

  const qrResponse = await fetch(`${baseUrl}/api/items/qr-lookup/CSPC-REG-QR-0012`);
  assert.equal(qrResponse.status, 200);
  const { item } = await qrResponse.json();
  assert.equal(item.isRegisteredBelonging, true);
  assert.equal(Object.hasOwn(item, 'id'), false);
  assert.equal(Object.hasOwn(item, 'ownerEmail'), false);
});

test('a report owner cannot send a finder alert to themself through its QR code', async (t) => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  const items = JSON.parse(originalItems);
  const item = items.find((entry) => entry.refCode === 'CSPC-LF-2026-013');
  assert.ok(item);
  item.reportedBy = 'student-test';
  fs.writeFileSync(itemsPath, JSON.stringify(items));
  t.after(() => fs.writeFileSync(itemsPath, originalItems));

  const lookupResponse = await fetch(`${baseUrl}/api/items/qr-lookup/${item.refCode}`, {
    headers: { Cookie: studentCookie },
  });
  assert.equal(lookupResponse.status, 200);
  const lookup = (await lookupResponse.json()).item;
  assert.equal(lookup.isOwnReport, true);
  assert.equal(lookup.ownerView.id, item.id);
  assert.equal(lookup.ownerView.status, 'active');
  assert.equal(typeof lookup.ownerView.unreadAlertCount, 'number');
  assert.equal(Object.hasOwn(lookup, 'contact'), false);

  const alertsBefore = (item.notifications || []).length;
  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ refCode: item.refCode, message: 'I found my own item.' }),
  });
  assert.equal(alertResponse.status, 403);
  assert.equal((await alertResponse.json()).code, 'OWN_REPORT');
  const saved = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).find((entry) => entry.id === item.id);
  assert.equal((saved.notifications || []).length, alertsBefore, 'no alert was stored for the owner');
});

test('scanning someone else’s report QR keeps the normal finder flow and reveals no owner view', async (t) => {
  const otherStudentCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  const items = JSON.parse(originalItems);
  const item = items.find((entry) => entry.refCode === 'CSPC-LF-2026-013');
  item.reportedBy = 'student-test';
  fs.writeFileSync(itemsPath, JSON.stringify(items));
  t.after(() => fs.writeFileSync(itemsPath, originalItems));

  for (const headers of [{ Cookie: otherStudentCookie }, {}]) {
    const lookupResponse = await fetch(`${baseUrl}/api/items/qr-lookup/${item.refCode}`, { headers });
    const lookup = (await lookupResponse.json()).item;
    assert.equal(lookup.isOwnReport, false);
    assert.equal(Object.hasOwn(lookup, 'ownerView'), false, 'non-owners never receive owner fields');
  }

  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: otherStudentCookie },
    body: JSON.stringify({ refCode: item.refCode, message: 'I found this by the library.' }),
  });
  assert.equal(alertResponse.status, 200);
});

test('a registered belonging owner cannot message themself through its QR code, but can still run the QR test', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);

  const lookupResponse = await fetch(`${baseUrl}/api/items/qr-lookup/CSPC-REG-QR-0012`, {
    headers: { Cookie: studentCookie },
  });
  const lookup = (await lookupResponse.json()).item;
  assert.equal(lookup.isOwnReport, true);
  assert.equal(lookup.ownerView.id, 12);

  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'Messaging my own laptop.',
      conversationToken: 'c'.repeat(64),
    }),
  });
  assert.equal(alertResponse.status, 403);
  assert.equal((await alertResponse.json()).code, 'OWN_REPORT');

  // Test mode is the owner's deliberate check and is answered before the self-alert
  // guard (a 502 here only means no SMTP server is configured in tests).
  const testResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ refCode: 'CSPC-REG-QR-0012', message: 'QR test', testMode: true }),
  });
  assert.notEqual(testResponse.status, 403);
});

test('a lost-item owner cannot send a match-reference finder alert to themself', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const finderCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const pair = {
    title: 'Self alert green umbrella',
    category: 'Others',
    location: 'Library',
    contact: 'student@my.cspc.edu.ph',
    desc: 'Green folding umbrella with a bamboo handle and a white strap.',
  };
  const lost = (
    await (
      await fetch(`${baseUrl}/api/items`, {
        method: 'POST',
        headers: { Cookie: ownerCookie },
        body: reportFormData(null, { ...pair, type: 'lost' }),
      })
    ).json()
  ).item;
  const found = (
    await (
      await fetch(`${baseUrl}/api/items`, {
        method: 'POST',
        headers: { Cookie: finderCookie },
        body: reportFormData(null, { ...pair, type: 'found' }),
      })
    ).json()
  ).item;
  const referenceResponse = await fetch(
    `${baseUrl}/api/items/match-reference-token?lostId=${lost.id}&foundId=${found.id}`,
    { headers: { Cookie: ownerCookie } }
  );
  assert.equal(referenceResponse.status, 200);
  const { token } = await referenceResponse.json();

  const selfAlert = await fetch(`${baseUrl}/api/items/match-reference-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify({ token, message: 'Alerting myself.' }),
  });
  assert.equal(selfAlert.status, 403);
  assert.equal((await selfAlert.json()).code, 'OWN_REPORT');

  const finderAlert = await fetch(`${baseUrl}/api/items/match-reference-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: finderCookie },
    body: JSON.stringify({ token, message: 'I have your umbrella.' }),
  });
  assert.equal(finderAlert.status, 200);
});

test('registered QR alerts create a secure owner-finder conversation with messaging, meetup, and mutual return confirmation', async (t) => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const otherStudentCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const token = 'a'.repeat(64);
  const submissionKey = 'registered-conversation-test-01';
  let conversationId;
  t.after(() => {
    if (!conversationId) return;
    const itemsPath = path.join(dataDir, 'items.json');
    const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
    const item = items.find((entry) => entry.refCode === 'CSPC-REG-QR-0012');
    if (item) item.notifications = item.notifications.filter((notification) => notification.id !== conversationId);
    fs.writeFileSync(itemsPath, JSON.stringify(items));
  });

  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'I found the laptop by the library entrance.',
      locationFound: 'Library entrance',
      conversationToken: token,
    }),
  });
  assert.equal(alertResponse.status, 200);
  const alert = await alertResponse.json();
  conversationId = alert.conversation.id;
  assert.equal(alert.conversation.token, token);
  assert.equal(Object.hasOwn(alert.notification, 'tokenHash'), false);
  assert.equal(Object.hasOwn(alert.notification.conversation, 'tokenHash'), false);

  const guestHeaders = { Authorization: `Bearer ${token}` };
  const noTokenResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/guest`);
  assert.equal(noTokenResponse.status, 401);
  const invalidTokenResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/guest`, {
    headers: { Authorization: `Bearer ${'b'.repeat(64)}` },
  });
  assert.equal(invalidTokenResponse.status, 404);
  const otherOwnerResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}`, {
    headers: { Cookie: otherStudentCookie },
  });
  assert.equal(otherOwnerResponse.status, 404);

  const ownerResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}`, {
    headers: { Cookie: studentCookie },
  });
  assert.equal(ownerResponse.status, 200);
  const ownerThread = await ownerResponse.json();
  assert.equal(ownerThread.messages[0].mine, false);
  assert.equal(ownerThread.role, 'owner');

  const inboxResponse = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  const inbox = await inboxResponse.json();
  const ownerEntry = inbox.notifications.find((notification) => notification.conversationId === conversationId);
  assert.equal(ownerEntry.notificationType, 'finder-conversation');
  assert.equal(Object.hasOwn(ownerEntry, 'tokenHash'), false);
  assert.equal(Object.hasOwn(ownerEntry, 'conversationToken'), false);
  assert.equal(ownerEntry.conversationStatus, 'awaiting-approval');

  // Chat is locked until the owner approves the alert.
  const blockedMessageResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({ text: 'Can you confirm the pickup time?' }),
    }
  );
  assert.equal(blockedMessageResponse.status, 409);

  const guestApproveResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/approve`,
    { method: 'POST', headers: guestHeaders }
  );
  assert.equal(guestApproveResponse.status, 401);

  const otherOwnerApproveResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/approve`,
    { method: 'POST', headers: { Cookie: otherStudentCookie } }
  );
  assert.equal(otherOwnerApproveResponse.status, 404);

  const approveResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/approve`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
  });
  assert.equal(approveResponse.status, 200);
  const approved = await approveResponse.json();
  assert.equal(approved.conversation.status, 'open');

  const alreadyRespondedResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/approve`,
    { method: 'POST', headers: { Cookie: studentCookie } }
  );
  assert.equal(alreadyRespondedResponse.status, 409);

  const ownerMessageResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ text: 'I can meet at the student center.' }),
  });
  assert.equal(ownerMessageResponse.status, 201);
  const ownerMessage = await ownerMessageResponse.json();
  assert.equal(ownerMessage.messages.at(-1).mine, true);

  const guestMessageResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({ text: 'That works. I will be there at noon.' }),
    }
  );
  assert.equal(guestMessageResponse.status, 201);
  const guestMessage = await guestMessageResponse.json();
  assert.equal(guestMessage.messages.at(-1).mine, true);

  const requestLocationResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/meetup/request`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      body: JSON.stringify({}),
    }
  );
  assert.equal(requestLocationResponse.status, 200);
  const guestPendingResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/guest`, {
    headers: guestHeaders,
  });
  const guestPending = await guestPendingResponse.json();
  assert.equal(guestPending.meetupNotification.myLocation.status, 'pending');

  const shareLocationResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/meetup/respond`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({
        action: 'share',
        latitude: 13.416,
        longitude: 123.412,
        accuracy: 18,
        note: 'By the library entrance',
      }),
    }
  );
  assert.equal(shareLocationResponse.status, 200);
  const sharedLocation = await shareLocationResponse.json();
  assert.equal(sharedLocation.conversation.meetupNotification.myLocation.location.latitude, 13.416);

  const ownerConfirmResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/confirm`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
  });
  assert.equal((await ownerConfirmResponse.json()).conversation.status, 'open');
  const guestConfirmResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/confirm`,
    {
      method: 'POST',
      headers: guestHeaders,
    }
  );
  assert.equal((await guestConfirmResponse.json()).conversation.status, 'returned');

  const resolvedMessageResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({ text: 'One more message after resolution.' }),
    }
  );
  assert.equal(resolvedMessageResponse.status, 409);

  const retryResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'I found the laptop by the library entrance.',
      locationFound: 'Library entrance',
      conversationToken: token,
    }),
  });
  const retry = await retryResponse.json();
  assert.equal(retry.duplicate, true);
  assert.equal(retry.conversation.id, conversationId);
  assert.equal(retry.conversation.token, token);

  const itemsPath = path.join(dataDir, 'items.json');
  const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
  const item = items.find((entry) => entry.refCode === 'CSPC-REG-QR-0012');
  item.notifications.find((notification) => notification.id === conversationId).conversation.expiresAt = new Date(
    Date.now() - 1000
  ).toISOString();
  fs.writeFileSync(itemsPath, JSON.stringify(items));
  const expiredResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/guest`, {
    headers: guestHeaders,
  });
  assert.equal(expiredResponse.status, 410);

  const notificationReference = [{ kind: 'item', recordId: '12', id: conversationId }];
  const otherOwnerDeleteResponse = await fetch(`${baseUrl}/api/items/notifications`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Cookie: otherStudentCookie },
    body: JSON.stringify({ notificationIds: notificationReference }),
  });
  assert.equal((await otherOwnerDeleteResponse.json()).deletedCount, 0);

  const ownerDeleteResponse = await fetch(`${baseUrl}/api/items/notifications`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ notificationIds: notificationReference }),
  });
  assert.equal(ownerDeleteResponse.status, 200);
  assert.equal((await ownerDeleteResponse.json()).deletedCount, 1);
  const deletedConversationResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}`, {
    headers: { Cookie: studentCookie },
  });
  assert.equal(deletedConversationResponse.status, 404);
});

test('an approved registered conversation can exchange photo messages from either side', async (t) => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const token = 'e'.repeat(64);
  const submissionKey = 'registered-conversation-photo-test-01';
  let conversationId;
  t.after(() => {
    if (!conversationId) return;
    const itemsPath = path.join(dataDir, 'items.json');
    const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
    const item = items.find((entry) => entry.refCode === 'CSPC-REG-QR-0012');
    if (item) item.notifications = item.notifications.filter((notification) => notification.id !== conversationId);
    fs.writeFileSync(itemsPath, JSON.stringify(items));
  });

  const png = () =>
    new Blob(
      [
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=',
          'base64'
        ),
      ],
      { type: 'image/png' }
    );

  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'Found it by the vending machines.',
      locationFound: 'Vending machines',
      conversationToken: token,
    }),
  });
  assert.equal(alertResponse.status, 200);
  const alert = await alertResponse.json();
  conversationId = alert.conversation.id;
  const guestHeaders = { Authorization: `Bearer ${token}` };

  const blockedPhotoBeforeApproval = new FormData();
  blockedPhotoBeforeApproval.set('photo', png(), 'photo.png');
  const blockedPhotoResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages/photo`,
    { method: 'POST', headers: guestHeaders, body: blockedPhotoBeforeApproval }
  );
  assert.equal(blockedPhotoResponse.status, 409);

  const approveResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/approve`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
  });
  assert.equal(approveResponse.status, 200);

  const guestPhotoForm = new FormData();
  guestPhotoForm.set('photo', png(), 'photo.png');
  guestPhotoForm.set('text', 'Here it is');
  const guestPhotoResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages/photo`,
    { method: 'POST', headers: guestHeaders, body: guestPhotoForm }
  );
  assert.equal(guestPhotoResponse.status, 201);
  const guestPhotoResult = await guestPhotoResponse.json();
  const guestPhotoMessage = guestPhotoResult.messages.at(-1);
  assert.equal(guestPhotoMessage.mine, true);
  assert.ok(guestPhotoMessage.photo, 'the finder sees a photo URL for their own message');

  const ownerPhotoForm = new FormData();
  ownerPhotoForm.set('photo', png(), 'photo.png');
  const ownerPhotoResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/messages/photo`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
    body: ownerPhotoForm,
  });
  assert.equal(ownerPhotoResponse.status, 201);
  const ownerPhotoResult = await ownerPhotoResponse.json();
  const ownerView = ownerPhotoResult.messages;
  const finderPhotoFromOwnerView = ownerView.find((m) => m.id === guestPhotoMessage.id);
  assert.ok(finderPhotoFromOwnerView.photo, 'the owner also sees a photo URL for the finder message');

  // The owner is cookie-authenticated, so their own photo-serving URL needs no token.
  const ownerPhotoFetch = await fetch(`${baseUrl}${finderPhotoFromOwnerView.photo}`, { headers: { Cookie: studentCookie } });
  assert.equal(ownerPhotoFetch.status, 200);
  assert.match(ownerPhotoFetch.headers.get('content-type') || '', /^image\//);

  // The finder has no cookie session, so it must pass its token as a query parameter.
  const noTokenPhotoFetch = await fetch(`${baseUrl}${guestPhotoMessage.photo}`);
  assert.equal(noTokenPhotoFetch.status, 401);
  const finderPhotoFetch = await fetch(`${baseUrl}${guestPhotoMessage.photo}?token=${token}`);
  assert.equal(finderPhotoFetch.status, 200);
  assert.match(finderPhotoFetch.headers.get('content-type') || '', /^image\//);
});

test('an owner can decline a registered QR alert, permanently locking the chat', async (t) => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const token = 'c'.repeat(64);
  const submissionKey = 'registered-conversation-decline-test-01';
  let conversationId;
  t.after(() => {
    if (!conversationId) return;
    const itemsPath = path.join(dataDir, 'items.json');
    const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
    const item = items.find((entry) => entry.refCode === 'CSPC-REG-QR-0012');
    if (item) item.notifications = item.notifications.filter((notification) => notification.id !== conversationId);
    fs.writeFileSync(itemsPath, JSON.stringify(items));
  });

  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'Found near the gym.',
      locationFound: 'Gym',
      conversationToken: token,
    }),
  });
  assert.equal(alertResponse.status, 200);
  const alert = await alertResponse.json();
  conversationId = alert.conversation.id;
  const guestHeaders = { Authorization: `Bearer ${token}` };

  const declineResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/decline`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
  });
  assert.equal(declineResponse.status, 200);
  const declined = await declineResponse.json();
  assert.equal(declined.conversation.status, 'declined');

  const blockedOwnerMessage = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ text: 'Should never send.' }),
  });
  assert.equal(blockedOwnerMessage.status, 409);

  const blockedGuestMessage = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({ text: 'Should never send.' }),
    }
  );
  assert.equal(blockedGuestMessage.status, 409);

  const secondApproveResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/approve`,
    { method: 'POST', headers: { Cookie: studentCookie } }
  );
  assert.equal(secondApproveResponse.status, 409);
});

test('a plain lost-item finder alert gets the same approve-then-chat flow as registered items', async (t) => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const lostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
    body: reportFormData(null, { title: 'Plain lost item for conversation test', contact: 'student@my.cspc.edu.ph' }),
  });
  assert.equal(lostResponse.status, 201);
  const lost = (await lostResponse.json()).item;
  t.after(() => {
    const itemsPath = path.join(dataDir, 'items.json');
    const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).filter((item) => item.id !== lost.id);
    fs.writeFileSync(itemsPath, JSON.stringify(items));
  });

  const token = 'd'.repeat(64);
  const alertResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'plain-item-conversation-test-01' },
    body: JSON.stringify({
      refCode: lost.refCode,
      message: 'Found it near the gate.',
      locationFound: 'Main gate',
      conversationToken: token,
    }),
  });
  assert.equal(alertResponse.status, 200);
  const alert = await alertResponse.json();
  assert.ok(alert.conversation?.id, 'a plain lost item alert also opens a conversation');
  const conversationId = alert.conversation.id;
  const guestHeaders = { Authorization: `Bearer ${token}` };

  const blockedMessageResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({ text: 'Hello?' }),
    }
  );
  assert.equal(blockedMessageResponse.status, 409);

  const approveResponse = await fetch(`${baseUrl}/api/items/registered-conversations/${conversationId}/approve`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
  });
  assert.equal(approveResponse.status, 200);
  assert.equal((await approveResponse.json()).conversation.status, 'open');

  const messageResponse = await fetch(
    `${baseUrl}/api/items/registered-conversations/${conversationId}/guest/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...guestHeaders },
      body: JSON.stringify({ text: 'Great, when can we meet?' }),
    }
  );
  assert.equal(messageResponse.status, 201);
  const messaged = await messageResponse.json();
  assert.equal(messaged.messages.at(-1).mine, true);
});

test('finder QR alerts appear in the owner inbox and are emailed to the owner', async (t) => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const smtp = await startSmtpCaptureServer();
  const submissionKey = 'finder-alert-duplicate-test-01';
  const claimsPath = path.join(dataDir, 'claims.json');
  const originalClaims = fs.existsSync(claimsPath) ? fs.readFileSync(claimsPath) : null;
  let notificationId;
  t.after(() => {
    if (notificationId) {
      const itemsPath = path.join(dataDir, 'items.json');
      const items = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
      const item = items.find((entry) => entry.refCode === 'CSPC-REG-QR-0012');
      if (item) item.notifications = item.notifications.filter((notification) => notification.id !== notificationId);
      fs.writeFileSync(itemsPath, JSON.stringify(items));
    }
    if (originalClaims === null) fs.rmSync(claimsPath, { force: true });
    else fs.writeFileSync(claimsPath, originalClaims);
  });
  const mailEnvironment = Object.fromEntries(smtpEnvironmentKeys.map((key) => [key, process.env[key]]));
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_FROM = 'Back2You <noreply@example.edu>';
  process.env.APP_BASE_URL = baseUrl;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;

  let response;
  try {
    response = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
      body: JSON.stringify({
        refCode: 'CSPC-REG-QR-0012',
        message: 'I found it by the library entrance.',
        locationFound: 'Library entrance',
        finderContact: 'finder@example.edu',
      }),
    });
  } finally {
    await new Promise((resolve, reject) => smtp.server.close((error) => (error ? reject(error) : resolve())));
    Object.entries(mailEnvironment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.emailSent, true);
  assert.equal(result.notification.read, false);
  assert.equal(Object.hasOwn(result.notification, 'submissionKey'), false);
  notificationId = result.notification.id;
  assert.equal(smtp.messages.length, 1);
  assert.match(smtp.messages[0].recipient, /owner@example\.edu/i);
  const emailContent = smtp.messages[0].content.replace(/=\r\n/g, '');
  assert.match(emailContent, /Finder alert for your registered item: Registered laptop/i);
  assert.match(emailContent, /Library entrance/);
  assert.match(emailContent, /I found it by the library entrance\./);

  const duplicateResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'I found it by the library entrance.',
      locationFound: 'Library entrance',
      finderContact: 'finder@example.edu',
    }),
  });
  assert.equal(duplicateResponse.status, 200);
  const duplicate = await duplicateResponse.json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.notification.id, result.notification.id);
  assert.equal(smtp.messages.length, 1, 'a retry must not send a second email');

  const changedPayloadResponse = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': submissionKey },
    body: JSON.stringify({
      refCode: 'CSPC-REG-QR-0012',
      message: 'A different alert using the same key.',
      locationFound: 'Library entrance',
      finderContact: 'finder@example.edu',
    }),
  });
  assert.equal(changedPayloadResponse.status, 409);

  const claimNotificationId = 'claim-notif-test';
  fs.writeFileSync(
    path.join(dataDir, 'claims.json'),
    JSON.stringify([
      {
        id: 'claim-test',
        itemId: 11,
        claimantId: 'student-test',
        itemTitle: 'Found umbrella',
        itemRefCode: 'CSPC-LF-2026-011',
        notification: {
          id: claimNotificationId,
          timestamp: new Date().toISOString(),
          read: false,
          message: 'Your claim was rejected.',
        },
      },
    ])
  );

  const inboxResponse = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  assert.equal(inboxResponse.status, 200);
  const { notifications, unreadCount } = await inboxResponse.json();
  const finderAlert = notifications.find((notification) => notification.refCode === 'CSPC-REG-QR-0012');
  assert.ok(finderAlert);
  assert.equal(finderAlert.message, 'I found it by the library entrance.');
  assert.equal(finderAlert.locationFound, 'Library entrance');
  assert.equal(Object.hasOwn(finderAlert, 'submissionKey'), false);
  assert.equal(notifications.filter((notification) => notification.id === result.notification.id).length, 1);
  assert.equal(
    notifications.some((notification) => notification.id === claimNotificationId),
    true
  );
  assert.equal(unreadCount, 2);

  const notificationReferences = [
    { kind: 'item', recordId: '12', id: result.notification.id },
    { kind: 'claim', recordId: 'claim-test', id: claimNotificationId },
  ];
  const otherStudentCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const otherStudentDelete = await fetch(`${baseUrl}/api/items/notifications`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Cookie: otherStudentCookie },
    body: JSON.stringify({ notificationIds: notificationReferences }),
  });
  assert.equal(otherStudentDelete.status, 200);
  assert.equal((await otherStudentDelete.json()).deletedCount, 0);

  const ownerDelete = await fetch(`${baseUrl}/api/items/notifications`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ notificationIds: notificationReferences }),
  });
  assert.equal(ownerDelete.status, 200);
  assert.equal((await ownerDelete.json()).deletedCount, 2);

  const updatedInbox = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  const updatedNotifications = await updatedInbox.json();
  assert.equal(
    updatedNotifications.notifications.some((notification) => notification.id === result.notification.id),
    false
  );
  assert.equal(
    updatedNotifications.notifications.some((notification) => notification.id === claimNotificationId),
    false
  );
  assert.equal(updatedNotifications.unreadCount, 0);
  const savedClaims = JSON.parse(fs.readFileSync(path.join(dataDir, 'claims.json'), 'utf8'));
  assert.equal(savedClaims.length, 1);
  assert.equal(savedClaims[0].notification, null);
});

test('registered belonging QR tests email the owner without creating an alert or conversation', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const otherStudentCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const smtp = await startSmtpCaptureServer();
  const mailEnvironment = Object.fromEntries(smtpEnvironmentKeys.map((key) => [key, process.env[key]]));
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_FROM = 'Back2You <noreply@example.edu>';
  process.env.APP_BASE_URL = baseUrl;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;

  const itemPath = path.join(dataDir, 'items.json');
  const itemsBefore = JSON.parse(fs.readFileSync(itemPath, 'utf8'));
  const itemBefore = itemsBefore.find((entry) => entry.refCode === 'CSPC-REG-QR-0012');
  assert.ok(itemBefore);
  const request = (cookie) =>
    fetch(`${baseUrl}/api/items/anonymous-notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        refCode: itemBefore.refCode,
        message: 'Testing the QR code email.',
        locationFound: 'Test location',
        testMode: true,
      }),
    });

  let ownerResponse;
  try {
    const unauthorizedResponse = await request(otherStudentCookie);
    assert.equal(unauthorizedResponse.status, 403);
    ownerResponse = await request(studentCookie);
  } finally {
    await new Promise((resolve, reject) => smtp.server.close((error) => (error ? reject(error) : resolve())));
    Object.entries(mailEnvironment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }

  assert.equal(ownerResponse.status, 200);
  const result = await ownerResponse.json();
  assert.equal(result.testMode, true);
  assert.equal(result.emailSent, true);
  assert.equal(Object.hasOwn(result, 'notification'), false);
  assert.equal(Object.hasOwn(result, 'conversation'), false);
  assert.match(result.message, /only a test/i);
  assert.match(result.message, /do not need to reply/i);
  assert.match(result.message, /QR finder link and email notification are working/i);
  assert.equal(smtp.messages.length, 1);
  assert.match(smtp.messages[0].recipient, /owner@example\.edu/i);
  assert.match(smtp.messages[0].content, /Back2You QR code test: Registered laptop/i);
  assert.match(smtp.messages[0].content, /only a test/i);
  assert.match(smtp.messages[0].content, /do not need to reply/i);
  assert.match(smtp.messages[0].content, /QR finder link and email notification are working/i);
  assert.match(smtp.messages[0].content, /Testing the QR code email\./i);

  const itemsAfter = JSON.parse(fs.readFileSync(itemPath, 'utf8'));
  const itemAfter = itemsAfter.find((entry) => entry.refCode === itemBefore.refCode);
  assert.deepEqual(itemAfter.notifications || [], itemBefore.notifications || []);
});

test('finder QR landing URL serves the app for the anonymous finder screen', async () => {
  const response = await fetch(`${baseUrl}/found?ref=CSPC-REG-QR-0012`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /id="anonymousFinderModal"/);
  assert.match(html, /id="finderCopyConversationLinkBtn"/);
  assert.match(html, /id="finderOpenConversationBtn"/);
  assert.match(html, /id="confirmItemReturnedModal"/);
  assert.match(html, /modal-card--success modal-card--center confirm-item-returned-card/);
  assert.match(html, /id="confirmItemReturnedTitle"/);
  assert.match(html, /id="confirmItemReturnedText"/);
  assert.match(html, /id="confirmItemReturnedButton"/);
  assert.match(html, /class="btn btn-success confirm-item-returned-button"/);
  const scriptPath = html.match(/src="(\/js\/home-page\.js[^"]*)"/)[1];
  const script = await (await fetch(`${baseUrl}${scriptPath}`)).text();
  assert.match(script, /await askConfirmItemReturned\(isRegisteredConversation\)/);
  assert.match(script, /notificationType === 'claim-conversation'/);
  assert.match(script, /openAnonymousFinderModal\(finderRef\)/);
  assert.match(script, /setFinderConversationLink/);
  assert.match(script, /finderConversation=/);
  assert.match(script, /back2youFinderConversations/);
  assert.match(script, /guest-finder-conversation/);
  assert.match(script, /openSavedFinderConversation/);
  assert.match(script, /btn-delete-conversation/);
  assert.match(script, /deleteRegisteredConversationNotification/);
  assert.match(script, /deleteClaimConversationNotification/);
});

test('N is listed as the shortcut for opening notifications', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'pages', 'index.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'js', 'home-page.js'), 'utf8');

  assert.match(html, /<dt><kbd>N<\/kbd><\/dt>\s*<dd>Open notifications<\/dd>/);
  assert.match(script, /key === 'n'\) \{\s*event\.preventDefault\(\);\s*openNotificationsModal\(\);/);
});

test('signed-in students using home aliases reach the portal report form', async () => {
  const visitorPage = await fetch(`${baseUrl}/home`, { redirect: 'manual' });
  assert.equal(visitorPage.status, 200);
  assert.match(await visitorPage.text(), /Get Started/);

  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  for (const route of ['/home', '/home.html']) {
    const response = await fetch(`${baseUrl}${route}`, {
      headers: { Cookie: studentCookie },
      redirect: 'manual',
    });
    assert.equal(response.status, 302, route);
    assert.equal(response.headers.get('location'), '/', route);
  }

  const portal = await fetch(`${baseUrl}/`, { headers: { Cookie: studentCookie } });
  assert.equal(portal.status, 200);
  const html = await portal.text();
  assert.match(html, /class="location-input-wrap"/);
  assert.match(html, /id="itemLocation"\s+role="combobox"/);
  assert.match(html, /id="itemLocationSuggestions"\s+role="listbox"/);
  assert.match(html, /<datalist id="itemLocationOptions">/);
});

test('pages send a strict script policy and contain no inline scripts or handlers', async () => {
  for (const url of ['/', '/login', '/about.html']) {
    const response = await fetch(`${baseUrl}${url}`);
    const policy = response.headers.get('content-security-policy');
    assert.match(policy, /script-src 'self' https:\/\/accounts\.google\.com\/gsi\/client(;|$)/, url);
    assert.match(policy, /object-src 'none'/, url);
    const html = await response.text();
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i, `${url} has an inline <script>`);
    assert.doesNotMatch(html, /\son[a-z]+="/i, `${url} has an inline event handler`);
  }
});

test('page assets are stamped with content versions and cached accordingly', async () => {
  const landingHtml = await (await fetch(`${baseUrl}/`)).text();
  for (const [asset, label] of [
    [landingHtml.match(/src="(\/js\/main\.js\?v=[a-f0-9]{10})"/), 'main.js'],
    [landingHtml.match(/src="(\/js\/cspc-3d-logo\.js\?v=[a-f0-9]{10})"/), 'CSPC logo script'],
    [landingHtml.match(/src="(\/vendor\/three\.min\.js\?v=[a-f0-9]{10})"/), 'Three.js'],
  ]) {
    assert.ok(asset, `${label} is versioned`);
    const response = await fetch(`${baseUrl}${asset[1]}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /immutable/);
  }
  const html = await (await fetch(`${baseUrl}/index.html`)).text();
  const stamped = html.match(/src="(\/js\/ui\.js\?v=[a-f0-9]{10})"/);
  assert.ok(stamped, 'ui.js is versioned');
  const versioned = await fetch(`${baseUrl}${stamped[1]}`);
  assert.equal(versioned.status, 200);
  assert.match(versioned.headers.get('cache-control'), /immutable/);
  const unversioned = await fetch(`${baseUrl}/js/ui.js`);
  assert.equal(unversioned.headers.get('cache-control'), 'no-cache');
  assert.equal((await fetch(`${baseUrl}/`)).headers.get('cache-control'), 'no-cache');
});

test('private registered records are visible to their owner only', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const ownResponse = await fetch(`${baseUrl}/api/items/12`, { headers: { Cookie: studentCookie } });
  assert.equal(ownResponse.status, 200);
  assert.equal((await ownResponse.json()).item.ownerEmail, 'owner@example.edu');
});

test('only admins can change claim status', async () => {
  const anonymousResponse = await fetch(`${baseUrl}/api/items/11/claim`, { method: 'PATCH' });
  assert.equal(anonymousResponse.status, 401);

  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const studentResponse = await fetch(`${baseUrl}/api/items/11/claim`, {
    method: 'PATCH',
    headers: { Cookie: studentCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'checked' }),
  });
  assert.equal(studentResponse.status, 403);

  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const adminResponse = await fetch(`${baseUrl}/api/items/11/claim`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'checked' }),
  });
  assert.equal(adminResponse.status, 200);
  assert.equal((await adminResponse.json()).item.claimed, true);
});

test('claim requests are private and require moderator review', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const requestResponse = await fetch(`${baseUrl}/api/items/13/claim-requests`, {
    method: 'POST',
    headers: { Cookie: studentCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      proof: 'A small university logo is on the inside cover.',
      lostId: 17,
      courseYear: 'BS Information Technology, 3rd Year',
      contactNumber: '09171234567',
    }),
  });
  assert.equal(requestResponse.status, 201);
  const requestData = await requestResponse.json();
  assert.equal(Object.hasOwn(requestData.claim, 'proof'), false);

  const duplicateResponse = await fetch(`${baseUrl}/api/items/13/claim-requests`, {
    method: 'POST',
    headers: { Cookie: studentCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'Another private detail about this notebook.', lostId: 17 }),
  });
  assert.equal(duplicateResponse.status, 409);

  const studentClaimsResponse = await fetch(`${baseUrl}/api/items/claims`, { headers: { Cookie: studentCookie } });
  assert.equal(studentClaimsResponse.status, 403);

  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const adminClaimsResponse = await fetch(`${baseUrl}/api/items/claims`, { headers: { Cookie: adminCookie } });
  assert.equal(adminClaimsResponse.status, 200);
  const { claims } = await adminClaimsResponse.json();
  assert.equal(claims.length, 1);
  assert.match(claims[0].proof, /university logo/);
  assert.equal(claims[0].claimantStudentId, '2026001');
  assert.equal(claims[0].claimantCourseYear, 'BS Information Technology, 3rd Year');
  assert.equal(claims[0].claimantContact, '09171234567');

  const reviewResponse = await fetch(`${baseUrl}/api/items/claims/${encodeURIComponent(claims[0].id)}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'approved',
      pickupInstructions: 'Present your CSPC Student ID at SAS Office, Room 101.',
    }),
  });
  assert.equal(reviewResponse.status, 200);
  assert.equal(
    (await reviewResponse.json()).claim.pickupInstructions,
    'Present your CSPC Student ID at SAS Office, Room 101.'
  );

  const itemResponse = await fetch(`${baseUrl}/api/items/13`);
  assert.equal((await itemResponse.json()).item.claimed, true);

  const notificationsResponse = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  const { notifications } = await notificationsResponse.json();
  assert.equal(notifications[0].notificationType, 'claim');
  assert.match(notifications[0].message, /Room 101/);

  const bulkReadResponse = await fetch(`${baseUrl}/api/items/notifications/read`, {
    method: 'PATCH',
    headers: { Cookie: studentCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      notificationIds: [
        {
          kind: 'claim',
          recordId: String(notifications[0].claimId),
          id: String(notifications[0].id),
        },
      ],
    }),
  });
  assert.equal(bulkReadResponse.status, 200);
  assert.equal((await bulkReadResponse.json()).updatedCount, 1);

  const readResponse = await fetch(
    `${baseUrl}/api/items/notifications/${encodeURIComponent(notifications[0].id)}/read`,
    {
      method: 'PATCH',
      headers: { Cookie: studentCookie },
    }
  );
  assert.equal(readResponse.status, 200);
  const readNotificationsResponse = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  assert.equal((await readNotificationsResponse.json()).unreadCount, 0);
});

test('a student cannot start a claim conversation with themself as owner and finder', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const pair = {
    title: 'Self-reported blue insulated bottle',
    category: 'Others',
    location: 'Library',
    contact: 'student@my.cspc.edu.ph',
    desc: 'Blue insulated bottle with a silver cap and a small star sticker.',
  };
  const lostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
    body: reportFormData(null, { ...pair, type: 'lost' }),
  });
  assert.equal(lostResponse.status, 201);
  const lost = (await lostResponse.json()).item;

  const foundResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
    body: reportFormData(null, { ...pair, type: 'found' }),
  });
  assert.equal(foundResponse.status, 201);
  const found = (await foundResponse.json()).item;

  const referenceResponse = await fetch(
    `${baseUrl}/api/items/match-reference-token?lostId=${lost.id}&foundId=${found.id}`,
    { headers: { Cookie: studentCookie } }
  );
  assert.equal(referenceResponse.status, 200);
  const reference = await referenceResponse.json();
  assert.equal(reference.requesterRole, null);
  assert.equal(reference.canRequestClaim, false);

  const conversationResponse = await fetch(`${baseUrl}/api/items/${found.id}/claim-requests`, {
    method: 'POST',
    headers: { Cookie: studentCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'I reported both matching items myself.', lostId: lost.id }),
  });
  assert.equal(conversationResponse.status, 403);
});

test('completed claim conversations are read-only and preserve their message history', async (t) => {
  const itemsFile = path.join(dataDir, 'items.json');
  const claimsFile = path.join(dataDir, 'claims.json');
  const originalItems = fs.readFileSync(itemsFile, 'utf8');
  const originalClaims = fs.existsSync(claimsFile) ? fs.readFileSync(claimsFile, 'utf8') : null;
  t.after(() => {
    fs.writeFileSync(itemsFile, originalItems);
    if (originalClaims === null) fs.rmSync(claimsFile, { force: true });
    else fs.writeFileSync(claimsFile, originalClaims);
  });

  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const claimantCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const pair = {
    title: 'Claim conversation test backpack',
    category: 'Others',
    location: 'Library',
    contact: 'student@my.cspc.edu.ph',
    desc: 'A dark backpack with a distinctive patch.',
  };
  const foundResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: reportFormData(null, { ...pair, type: 'found' }),
  });
  assert.equal(foundResponse.status, 201);
  const found = (await foundResponse.json()).item;

  const lostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: claimantCookie },
    body: reportFormData(null, { ...pair, type: 'lost' }),
  });
  assert.equal(lostResponse.status, 201);
  const lost = (await lostResponse.json()).item;

  const claimResponse = await fetch(`${baseUrl}/api/items/${found.id}/claim-requests`, {
    method: 'POST',
    headers: { Cookie: claimantCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'The patch is a red mountain.', lostId: lost.id }),
  });
  assert.equal(claimResponse.status, 201);
  const { claim } = await claimResponse.json();

  const messageResponse = await fetch(`${baseUrl}/api/items/claims/${claim.id}/thread/messages`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'I have the backpack ready for handover.' }),
  });
  assert.equal(messageResponse.status, 201);

  for (const cookie of [claimantCookie, ownerCookie]) {
    const confirmationResponse = await fetch(`${baseUrl}/api/items/claims/${claim.id}/thread/confirm`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(confirmationResponse.status, 200);
  }

  const rejectedMessageResponse = await fetch(`${baseUrl}/api/items/claims/${claim.id}/thread/messages`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'This message must not be added.' }),
  });
  assert.equal(rejectedMessageResponse.status, 409);
  assert.match((await rejectedMessageResponse.json()).message, /read-only/);

  const reopenedThreadResponse = await fetch(`${baseUrl}/api/items/claims/${claim.id}/thread`, {
    headers: { Cookie: ownerCookie },
  });
  const reopenedThread = await reopenedThreadResponse.json();
  assert.equal(reopenedThread.claim.status, 'approved');
  assert.equal(reopenedThread.messages.length, 2);
  assert.ok(reopenedThread.messages.some((message) => message.text === 'I have the backpack ready for handover.'));
});

test('a mutually-confirmed claim offers both sides one app review, then stops asking', async (t) => {
  const itemsFile = path.join(dataDir, 'items.json');
  const claimsFile = path.join(dataDir, 'claims.json');
  const reviewsFile = path.join(dataDir, 'reviews.json');
  const originalItems = fs.readFileSync(itemsFile, 'utf8');
  const originalClaims = fs.existsSync(claimsFile) ? fs.readFileSync(claimsFile, 'utf8') : null;
  const originalReviews = fs.existsSync(reviewsFile) ? fs.readFileSync(reviewsFile, 'utf8') : null;
  t.after(() => {
    fs.writeFileSync(itemsFile, originalItems);
    if (originalClaims === null) fs.rmSync(claimsFile, { force: true });
    else fs.writeFileSync(claimsFile, originalClaims);
    if (originalReviews === null) fs.rmSync(reviewsFile, { force: true });
    else fs.writeFileSync(reviewsFile, originalReviews);
  });

  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const claimantCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const pair = {
    title: 'App review test wallet',
    category: 'Others',
    location: 'Gymnasium',
    contact: 'student@my.cspc.edu.ph',
    desc: 'Brown leather wallet with a frayed corner.',
  };
  const foundResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: reportFormData(null, { ...pair, type: 'found' }),
  });
  assert.equal(foundResponse.status, 201);
  const found = (await foundResponse.json()).item;

  const lostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: claimantCookie },
    body: reportFormData(null, { ...pair, type: 'lost' }),
  });
  assert.equal(lostResponse.status, 201);
  const lost = (await lostResponse.json()).item;

  const claimResponse = await fetch(`${baseUrl}/api/items/${found.id}/claim-requests`, {
    method: 'POST',
    headers: { Cookie: claimantCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'The frayed corner is on the left.', lostId: lost.id }),
  });
  assert.equal(claimResponse.status, 201);
  const { claim } = await claimResponse.json();

  // Before either side confirms, neither is offered a review yet.
  for (const cookie of [ownerCookie, claimantCookie]) {
    const tooEarly = await fetch(`${baseUrl}/api/items/reviews/pending`, { headers: { Cookie: cookie } });
    assert.deepEqual((await tooEarly.json()).pending, []);
  }

  for (const cookie of [claimantCookie, ownerCookie]) {
    const confirmationResponse = await fetch(`${baseUrl}/api/items/claims/${claim.id}/thread/confirm`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(confirmationResponse.status, 200);
  }

  // Mutual confirmation resolved it - now both the reporter and the claimant are asked.
  const ownerPendingResponse = await fetch(`${baseUrl}/api/items/reviews/pending`, { headers: { Cookie: ownerCookie } });
  const ownerPending = (await ownerPendingResponse.json()).pending;
  assert.equal(ownerPending.length, 1);
  assert.equal(ownerPending[0].itemId, found.id);
  assert.equal(ownerPending[0].role, 'reporter');

  const claimantPendingResponse = await fetch(`${baseUrl}/api/items/reviews/pending`, {
    headers: { Cookie: claimantCookie },
  });
  const claimantPending = (await claimantPendingResponse.json()).pending;
  assert.equal(claimantPending.length, 1);
  assert.equal(claimantPending[0].itemId, found.id);
  assert.equal(claimantPending[0].role, 'claimant');

  const submitResponse = await fetch(`${baseUrl}/api/items/reviews`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: found.id, rating: 5, comment: 'Smooth handover.', tags: [] }),
  });
  assert.equal(submitResponse.status, 201);

  // Reviewed once - a later check (the "reload the browser" case) must not ask again.
  const afterReviewResponse = await fetch(`${baseUrl}/api/items/reviews/pending`, { headers: { Cookie: ownerCookie } });
  assert.deepEqual((await afterReviewResponse.json()).pending, []);

  const duplicateReviewResponse = await fetch(`${baseUrl}/api/items/reviews`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId: found.id, rating: 3, comment: 'Trying again.', tags: [] }),
  });
  assert.equal(duplicateReviewResponse.status, 409);

  // The admin list keeps the student format and adds what the review was about.
  assert.equal((await fetch(`${baseUrl}/api/items/reviews`, { headers: { Cookie: ownerCookie } })).status, 403);
  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const adminReviews = await (await fetch(`${baseUrl}/api/items/reviews`, { headers: { Cookie: adminCookie } })).json();
  const listed = adminReviews.reviews.find((review) => String(review.itemId) === String(found.id));
  assert.equal(listed.rating, 5);
  assert.equal(listed.comment, 'Smooth handover.');
  assert.deepEqual(listed.tags, []);
  assert.equal(listed.itemTitle, found.title);
  assert.equal(listed.itemRefCode, found.refCode);
  assert.deepEqual(adminReviews.tags, ['fast', 'easy', 'found_item', 'confusing', 'slow_response']);

  // The claimant hasn't reviewed yet, so they're still (correctly) asked.
  const claimantStillPendingResponse = await fetch(`${baseUrl}/api/items/reviews/pending`, {
    headers: { Cookie: claimantCookie },
  });
  assert.equal((await claimantStillPendingResponse.json()).pending.length, 1);
});

test('an admin-approved or directly-resolved claim never prompts for an app review', async (t) => {
  const itemsFile = path.join(dataDir, 'items.json');
  const claimsFile = path.join(dataDir, 'claims.json');
  const originalItems = fs.readFileSync(itemsFile, 'utf8');
  const originalClaims = fs.existsSync(claimsFile) ? fs.readFileSync(claimsFile, 'utf8') : null;
  t.after(() => {
    fs.writeFileSync(itemsFile, originalItems);
    if (originalClaims === null) fs.rmSync(claimsFile, { force: true });
    else fs.writeFileSync(claimsFile, originalClaims);
  });

  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const claimantCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const pair = {
    title: 'Admin-approved review test cap',
    category: 'Others',
    location: 'Gate 2',
    contact: 'student@my.cspc.edu.ph',
    desc: 'Navy cap with a small pin on the brim.',
  };
  const foundResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: reportFormData(null, { ...pair, type: 'found' }),
  });
  assert.equal(foundResponse.status, 201);
  const found = (await foundResponse.json()).item;

  const lostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: claimantCookie },
    body: reportFormData(null, { ...pair, type: 'lost' }),
  });
  assert.equal(lostResponse.status, 201);
  const lost = (await lostResponse.json()).item;

  const claimResponse = await fetch(`${baseUrl}/api/items/${found.id}/claim-requests`, {
    method: 'POST',
    headers: { Cookie: claimantCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'There is a small pin on the brim.', lostId: lost.id }),
  });
  assert.equal(claimResponse.status, 201);
  const { claim } = await claimResponse.json();

  const approveResponse = await fetch(`${baseUrl}/api/items/claims/${claim.id}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'approved' }),
  });
  assert.equal(approveResponse.status, 200);

  for (const cookie of [ownerCookie, claimantCookie]) {
    const pendingResponse = await fetch(`${baseUrl}/api/items/reviews/pending`, { headers: { Cookie: cookie } });
    assert.deepEqual((await pendingResponse.json()).pending, []);
  }
});

test('rejected claims restore availability and notify the claimant', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const claimResponse = await fetch(`${baseUrl}/api/items/14/claim-requests`, {
    method: 'POST',
    headers: { Cookie: studentCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof: 'A small star is scratched under the base.', lostId: 18 }),
  });
  assert.equal(claimResponse.status, 201);

  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const claimsResponse = await fetch(`${baseUrl}/api/items/claims`, { headers: { Cookie: adminCookie } });
  const { claims } = await claimsResponse.json();
  const claim = claims.find((entry) => String(entry.itemId) === '14');
  assert.ok(claim);

  const reviewResponse = await fetch(`${baseUrl}/api/items/claims/${encodeURIComponent(claim.id)}`, {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'rejected', rejectionReason: 'The proof does not match the item.' }),
  });
  assert.equal(reviewResponse.status, 200);
  assert.equal((await reviewResponse.json()).claim.rejectionReason, 'The proof does not match the item.');

  const itemResponse = await fetch(`${baseUrl}/api/items/14`);
  const { item } = await itemResponse.json();
  assert.equal(item.status, 'active');
  assert.equal(item.claimed, false);

  const notificationsResponse = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  const { notifications } = await notificationsResponse.json();
  assert.equal(notifications[0].notificationType, 'claim');
  assert.match(notifications[0].message, /does not match/);
});

test('possible-match alerts notify the lost-report student whether the found report is earlier or later', async () => {
  const studentCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const firstPair = {
    title: 'Cerulean astrophotography camera',
    category: 'Electronics',
    location: 'College of Computer Studies (CCS)',
    contact: 'match.student@my.cspc.edu.ph',
    desc: 'Engraved constellation map on the battery cover.',
    verification: 'Gold comet sticker under the hinge',
  };

  const firstLostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
    body: reportFormData(null, { ...firstPair, type: 'lost' }),
  });
  assert.equal(firstLostResponse.status, 201);
  const firstLost = (await firstLostResponse.json()).item;

  const smtp = await startSmtpCaptureServer();
  const mailEnvironment = Object.fromEntries(
    ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'APP_BASE_URL'].map((key) => [
      key,
      process.env[key],
    ])
  );
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_FROM = 'Back2You <noreply@example.edu>';
  process.env.APP_BASE_URL = baseUrl;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;

  let firstFoundResponse;
  try {
    firstFoundResponse = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      body: reportFormData(null, { ...firstPair, type: 'found' }),
    });
  } finally {
    await new Promise((resolve, reject) => smtp.server.close((error) => (error ? reject(error) : resolve())));
    Object.entries(mailEnvironment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
  assert.equal(firstFoundResponse.status, 201);
  const firstFound = (await firstFoundResponse.json()).item;
  assert.equal(smtp.messages.length, 1);
  assert.match(smtp.messages[0].recipient, /match\.student@my\.cspc\.edu\.ph/i);
  const emailContent = smtp.messages[0].content.replace(/=\r\n/g, '');
  assert.match(emailContent, /Possible match for your Back2You lost-item report/i);
  assert.ok(emailContent.includes(firstLost.refCode));
  assert.ok(emailContent.includes(firstFound.refCode));
  assert.match(emailContent, /Your lost-item report: Cerulean astrophotography camera/i);
  assert.match(emailContent, /Possible found-item match: Cerulean astrophotography camera/i);
  assert.match(emailContent, /Reported location: College of Computer Studies \(CCS\)/);
  assert.match(emailContent, /does not confirm ownership/i);
  assert.match(emailContent, /verify your ownership/i);
  assert.doesNotMatch(emailContent, /Student Affairs and Services|Campus Security Desk|General Services Unit/i);
  assert.doesNotMatch(emailContent, /Gold comet sticker under the hinge/);

  const secondPair = {
    title: 'Silver robotics team hoodie',
    category: 'Clothing & Accessories',
    location: 'College of Engineering and Architecture (CEA)',
    contact: 'match.student@my.cspc.edu.ph',
    desc: 'Embroidered blue gear on the left sleeve.',
    verification: 'Initials R K inside the collar',
  };
  const secondFoundResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    body: reportFormData(null, { ...secondPair, type: 'found' }),
  });
  assert.equal(secondFoundResponse.status, 201);
  const secondFound = (await secondFoundResponse.json()).item;

  const secondLostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: studentCookie },
    body: reportFormData(null, { ...secondPair, type: 'lost' }),
  });
  assert.equal(secondLostResponse.status, 201);
  const secondLost = (await secondLostResponse.json()).item;

  const mismatchedCategoryPair = {
    title: 'Graphing scientific calculator',
    location: 'Library',
    contact: 'guest@example.edu',
    desc: 'Casio fx calculator with a cracked lower-right corner.',
  };
  const mismatchedCategoryLostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    body: reportFormData(null, {
      ...mismatchedCategoryPair,
      type: 'lost',
      category: 'Electronics',
    }),
  });
  assert.equal(mismatchedCategoryLostResponse.status, 201);
  const mismatchedCategoryLost = (await mismatchedCategoryLostResponse.json()).item;
  const mismatchedCategoryFoundResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    body: reportFormData(null, {
      ...mismatchedCategoryPair,
      type: 'found',
      category: 'Others',
    }),
  });
  assert.equal(mismatchedCategoryFoundResponse.status, 201);
  const mismatchedCategoryFound = (await mismatchedCategoryFoundResponse.json()).item;

  const notificationsResponse = await fetch(`${baseUrl}/api/items/my-notifications`, {
    headers: { Cookie: studentCookie },
  });
  assert.equal(notificationsResponse.status, 200);
  const { notifications, unreadCount } = await notificationsResponse.json();
  const matchNotifications = notifications.filter((notification) => notification.notificationType === 'match');
  assert.equal(matchNotifications.length, 2);
  assert.equal(unreadCount, 2);
  assert.deepEqual(
    new Set(matchNotifications.map((notification) => notification.matchItemId)),
    new Set([firstFound.id, secondFound.id])
  );
  assert.deepEqual(
    new Set(matchNotifications.map((notification) => notification.itemTitle)),
    new Set([firstLost.title, secondLost.title])
  );
  assert.ok(matchNotifications.every((notification) => /may match/i.test(notification.message)));
  assert.ok(matchNotifications.every((notification) => !Object.hasOwn(notification, 'verification')));

  const savedItems = JSON.parse(fs.readFileSync(path.join(dataDir, 'items.json'), 'utf8'));
  const savedLost = savedItems.find((item) => String(item.id) === String(firstLost.id));
  const savedFound = savedItems.find((item) => String(item.id) === String(firstFound.id));
  assert.ok(savedLost.matches.some((match) => String(match.itemId) === String(firstFound.id)));
  assert.ok(savedFound.matches.some((match) => String(match.itemId) === String(firstLost.id)));
  const savedMismatchedCategoryLost = savedItems.find((item) => String(item.id) === String(mismatchedCategoryLost.id));
  const savedMismatchedCategoryFound = savedItems.find(
    (item) => String(item.id) === String(mismatchedCategoryFound.id)
  );
  assert.ok(
    savedMismatchedCategoryLost.matches.some((match) => String(match.itemId) === String(mismatchedCategoryFound.id))
  );
  assert.ok(
    savedMismatchedCategoryFound.matches.some((match) => String(match.itemId) === String(mismatchedCategoryLost.id))
  );
});

test('image upload stores a bounded image file and rejects invalid uploads', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=',
    'base64'
  );
  const validResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    body: reportFormData(new Blob([pngBytes], { type: 'image/png' })),
  });
  assert.equal(validResponse.status, 201);
  const { item } = await validResponse.json();
  assert.match(item.photo, /^\/uploads\/[a-f0-9-]+\.png$/);
  assert.equal(fs.existsSync(path.join(dataDir, 'uploads', path.basename(item.photo))), true);

  const photoResponse = await fetch(`${baseUrl}/api/items/${item.id}/photo`);
  assert.equal(photoResponse.status, 200);
  assert.match(photoResponse.headers.get('content-type') || '', /^image\/png/);
  assert.deepEqual(Buffer.from(await photoResponse.arrayBuffer()), pngBytes);

  const invalidResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    body: reportFormData(new Blob([Buffer.from('not an image')], { type: 'image/png' })),
  });
  assert.equal(invalidResponse.status, 400);

  const oversizedResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    body: reportFormData(new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)], { type: 'image/png' })),
  });
  assert.equal(oversizedResponse.status, 413);
});

test('owner and finder of an approved claim can share a one-time location, only with each other', async () => {
  const itemsPath = path.join(dataDir, 'items.json');
  const claimsPath = path.join(dataDir, 'claims.json');
  const originalItems = fs.readFileSync(itemsPath, 'utf8');
  const originalClaims = fs.existsSync(claimsPath) ? fs.readFileSync(claimsPath, 'utf8') : '[]';
  const readClaim = () =>
    JSON.parse(fs.readFileSync(claimsPath, 'utf8')).find((claim) => claim.id === 'claim-meetup-test');
  try {
    // Found by match.student, claimed by student, approved by an admin just now.
    const items = JSON.parse(originalItems);
    items.push({
      id: 90,
      refCode: 'CSPC-LF-2026-090',
      title: 'Blue umbrella',
      category: 'Others',
      type: 'found',
      location: 'Library',
      desc: 'Blue umbrella.',
      reportedBy: 'match-student-test',
      status: 'claimed',
      claimed: true,
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(itemsPath, JSON.stringify(items));
    const claims = JSON.parse(originalClaims);
    claims.unshift({
      id: 'claim-meetup-test',
      itemId: 90,
      itemTitle: 'Blue umbrella',
      itemRefCode: 'CSPC-LF-2026-090',
      claimantId: 'student-test',
      claimantName: 'Test Student',
      status: 'approved',
      proof: 'Initials on the handle.',
      messages: [
        {
          id: 'claim-meetup-message',
          senderId: 'student-test',
          text: 'Initials on the handle.',
          createdAt: new Date().toISOString(),
        },
      ],
      createdAt: new Date().toISOString(),
      reviewedAt: new Date().toISOString(),
    });
    fs.writeFileSync(claimsPath, JSON.stringify(claims));

    const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
    const finderCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
    const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
    const claimConversationEntry = async (cookie) => {
      const response = await fetch(`${baseUrl}/api/items/my-notifications`, { headers: { Cookie: cookie } });
      return (await response.json()).notifications.find(
        (n) => n.notificationType === 'claim-conversation' && n.claimId === 'claim-meetup-test'
      );
    };
    const ownerConversation = await claimConversationEntry(ownerCookie);
    const finderConversation = await claimConversationEntry(finderCookie);
    assert.ok(ownerConversation, 'claimant can return to the conversation from Account Notifications');
    assert.ok(finderConversation, 'finder can return to the conversation from Account Notifications');
    assert.equal(ownerConversation.message, 'Initials on the handle.');
    assert.equal(ownerConversation.read, true, 'the starter message is not unread for its sender');
    assert.equal(finderConversation.unreadCount, 1, 'the starter message remains unread for the other participant');
    const markConversationReadResponse = await fetch(`${baseUrl}/api/items/notifications/read`, {
      method: 'PATCH',
      headers: { Cookie: finderCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notificationIds: [
          {
            kind: 'claim-conversation',
            recordId: 'claim-meetup-test',
            id: 'claim-conversation-claim-meetup-test',
          },
        ],
      }),
    });
    assert.equal(markConversationReadResponse.status, 200);
    assert.equal((await markConversationReadResponse.json()).updatedCount, 1);
    assert.equal(
      (await claimConversationEntry(finderCookie)).read,
      true,
      'bulk mark-read persists conversation read state for the selected participant'
    );
    assert.equal(
      await claimConversationEntry(adminCookie),
      undefined,
      'unrelated accounts cannot see claim conversations'
    );
    for (const cookie of [ownerCookie, finderCookie]) {
      const thread = await fetch(`${baseUrl}/api/items/claims/claim-meetup-test/thread`, {
        headers: { Cookie: cookie },
      });
      assert.equal(thread.status, 200);
    }
    assert.equal(
      (await claimConversationEntry(ownerCookie)).read,
      true,
      'opening the thread marks it read without removing its Account Notifications entry'
    );
    assert.equal(
      (await claimConversationEntry(finderCookie)).read,
      true,
      'both participants retain access after opening the thread'
    );

    const deleteOwnerConversation = await fetch(`${baseUrl}/api/items/notifications`, {
      method: 'DELETE',
      headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notificationIds: [
          {
            kind: 'claim-conversation',
            recordId: 'claim-meetup-test',
            id: 'claim-conversation-claim-meetup-test',
          },
        ],
      }),
    });
    assert.equal(deleteOwnerConversation.status, 200);
    assert.equal((await deleteOwnerConversation.json()).deletedCount, 1);
    assert.equal(
      await claimConversationEntry(ownerCookie),
      undefined,
      'deleting the entry removes it from only the requesting participant’s Account Notifications'
    );
    assert.ok(
      await claimConversationEntry(finderCookie),
      'the other participant keeps their Account Notifications entry'
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/items/claims/claim-meetup-test/thread`, {
          headers: { Cookie: ownerCookie },
        })
      ).status,
      200,
      'deleting the notification does not delete the shared conversation'
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/items/notifications`, {
          method: 'DELETE',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            notificationIds: [
              {
                kind: 'claim-conversation',
                recordId: 'claim-meetup-test',
                id: 'claim-conversation-claim-meetup-test',
              },
            ],
          }),
        })
      ).status,
      200
    );
    assert.equal(
      (await claimConversationEntry(finderCookie)).claimId,
      'claim-meetup-test',
      'an unrelated account cannot remove a participant’s entry'
    );

    const meetupEntry = async (cookie) => {
      const response = await fetch(`${baseUrl}/api/items/my-notifications`, { headers: { Cookie: cookie } });
      return (await response.json()).notifications.find(
        (n) => n.notificationType === 'meetup' && n.claimId === 'claim-meetup-test'
      );
    };
    const meetupPost = (cookie, action, body = {}) =>
      fetch(`${baseUrl}/api/items/claims/claim-meetup-test/meetup/${action}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const ownerStart = await meetupEntry(ownerCookie);
    assert.equal(ownerStart.role, 'owner');
    assert.equal(ownerStart.theirLocation.status, 'none');
    assert.equal((await meetupEntry(finderCookie)).role, 'finder');

    // Only the two people on the claim can use it; not even an admin.
    assert.equal((await meetupPost(adminCookie, 'request')).status, 404);
    assert.equal(
      (await meetupPost(ownerCookie, 'respond', { action: 'share', latitude: 1, longitude: 1, accuracy: 5 })).status,
      404,
      'nobody can share before being asked'
    );

    assert.equal((await meetupPost(ownerCookie, 'request')).status, 201);
    assert.equal((await meetupPost(ownerCookie, 'request')).status, 409);
    const finderAsked = await meetupEntry(finderCookie);
    assert.equal(finderAsked.myLocation.status, 'pending');
    assert.equal(finderAsked.read, false, 'an incoming request counts as unread');

    assert.equal(
      (await meetupPost(finderCookie, 'respond', { action: 'share', latitude: 200, longitude: 123, accuracy: 10 }))
        .status,
      400
    );
    assert.equal(
      (
        await meetupPost(finderCookie, 'respond', {
          action: 'share',
          latitude: 13.4,
          longitude: 123.37,
          accuracy: 9000,
        })
      ).status,
      400
    );
    const shared = await meetupPost(finderCookie, 'respond', {
      action: 'share',
      latitude: 13.4123456789,
      longitude: 123.3712345678,
      accuracy: 24.6,
      note: 'At the library entrance',
    });
    assert.equal(shared.status, 200);

    const ownerSees = await meetupEntry(ownerCookie);
    assert.equal(ownerSees.theirLocation.status, 'shared');
    assert.equal(ownerSees.theirLocation.location.latitude, 13.412346);
    assert.equal(ownerSees.theirLocation.location.accuracy, 25);
    assert.equal(ownerSees.theirLocation.location.note, 'At the library entrance');
    assert.ok(Date.parse(ownerSees.theirLocation.location.expiresAt) - Date.now() > 55 * 60 * 1000);
    const finderSees = await meetupEntry(finderCookie);
    assert.equal(finderSees.myLocation.status, 'shared');
    assert.equal(finderSees.theirLocation.location, null, 'the finder only sees a location the owner shared');

    // Live tracking: a later 'share' call while already shared updates the position
    // in place instead of being rejected as "no request waiting" - and an update
    // with no note text keeps the note already on file rather than blanking it.
    const tracked = await meetupPost(finderCookie, 'respond', {
      action: 'share', latitude: 13.42, longitude: 123.38, accuracy: 30
    });
    assert.equal(tracked.status, 200);
    assert.equal((await tracked.json()).message, 'Location updated.');
    const ownerSeesMoved = await meetupEntry(ownerCookie);
    assert.equal(ownerSeesMoved.theirLocation.location.latitude, 13.42, 'the shared point moved');
    assert.equal(ownerSeesMoved.theirLocation.location.note, 'At the library entrance',
      'a tracking update with no note keeps the note already shared');

    // Stopping deletes the stored location.
    assert.equal((await meetupPost(finderCookie, 'stop')).status, 200);
    assert.equal((await meetupEntry(ownerCookie)).theirLocation.status, 'stopped');
    assert.equal(readClaim().meetup['student-test'].location, undefined);

    // A shared location is deleted once its hour is up.
    assert.equal((await meetupPost(ownerCookie, 'request')).status, 201);
    assert.equal(
      (await meetupPost(finderCookie, 'respond', { action: 'share', latitude: 13.4, longitude: 123.37, accuracy: 15 }))
        .status,
      200
    );
    const stored = JSON.parse(fs.readFileSync(claimsPath, 'utf8'));
    stored.find((claim) => claim.id === 'claim-meetup-test').meetup['student-test'].location.expiresAt = new Date(
      Date.now() - 1000
    ).toISOString();
    fs.writeFileSync(claimsPath, JSON.stringify(stored));
    const afterExpiry = await meetupEntry(ownerCookie);
    assert.equal(afterExpiry.theirLocation.status, 'expired');
    assert.equal(afterExpiry.theirLocation.location, null);
    assert.equal(readClaim().meetup['student-test'].location, undefined);

    // Declining is respected for a while before asking again.
    assert.equal((await meetupPost(finderCookie, 'request')).status, 201);
    assert.equal((await meetupPost(ownerCookie, 'respond', { action: 'decline' })).status, 200);
    assert.equal((await meetupPost(finderCookie, 'request')).status, 429);
    assert.equal((await meetupEntry(finderCookie)).theirLocation.status, 'declined');

    // Once the claim is no longer approved, everything about the meetup is deleted.
    const rejected = JSON.parse(fs.readFileSync(claimsPath, 'utf8'));
    rejected.find((claim) => claim.id === 'claim-meetup-test').status = 'rejected';
    fs.writeFileSync(claimsPath, JSON.stringify(rejected));
    assert.equal(await meetupEntry(ownerCookie), undefined);
    assert.equal(readClaim().meetup, undefined);
  } finally {
    fs.writeFileSync(itemsPath, originalItems);
    fs.writeFileSync(claimsPath, originalClaims);
  }
});

test('a Supabase-stored photo resolves to a browsable URL even for the reporter and an admin viewing their own report', async () => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath, 'utf8');
  try {
    const items = JSON.parse(originalItems);
    items.push({
      id: 91,
      refCode: 'CSPC-LF-2026-091',
      title: 'Grey backpack',
      category: 'Bags & Wallets',
      type: 'found',
      location: 'Library',
      desc: 'Grey backpack.',
      // Stored exactly as services/supabaseStorage.js saves it - never a URL a
      // browser can load directly, only a key the photo route can fetch by id.
      photo: 'storage://items/fixture-photo.png',
      reportedBy: 'student-test',
      status: 'active',
      claimed: false,
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(itemsPath, JSON.stringify(items));

    const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
    const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
    const expectedPhotoUrl = '/api/items/91/photo';

    const listAsOwner = await fetch(`${baseUrl}/api/items?type=found`, { headers: { Cookie: ownerCookie } });
    const ownerListed = (await listAsOwner.json()).items.find((entry) => String(entry.id) === '91');
    assert.ok(ownerListed, 'the reporter can see their own report in the list');
    assert.equal(ownerListed.photo, expectedPhotoUrl, "the reporter's own listed item exposes a browsable photo URL");

    const singleAsOwner = await fetch(`${baseUrl}/api/items/91`, { headers: { Cookie: ownerCookie } });
    assert.equal(
      (await singleAsOwner.json()).item.photo,
      expectedPhotoUrl,
      "the reporter's single-item view exposes a browsable photo URL"
    );

    const listAsAdmin = await fetch(`${baseUrl}/api/items?type=found`, { headers: { Cookie: adminCookie } });
    const adminListed = (await listAsAdmin.json()).items.find((entry) => String(entry.id) === '91');
    assert.equal(adminListed.photo, expectedPhotoUrl, "an admin's listed view exposes a browsable photo URL");

    const singleAsAdmin = await fetch(`${baseUrl}/api/items/91`, { headers: { Cookie: adminCookie } });
    assert.equal(
      (await singleAsAdmin.json()).item.photo,
      expectedPhotoUrl,
      "an admin's single-item view exposes a browsable photo URL"
    );
  } finally {
    fs.writeFileSync(itemsPath, originalItems);
  }
});

test('a student can delete their own account; personal data goes, shared records are anonymised', async () => {
  const paths = Object.fromEntries(
    ['users', 'items', 'claims'].map((name) => [name, path.join(dataDir, `${name}.json`)])
  );
  const originals = Object.fromEntries(
    Object.entries(paths).map(([name, file]) => [name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]'])
  );
  const read = (name) => JSON.parse(fs.readFileSync(paths[name], 'utf8'));
  try {
    const users = JSON.parse(originals.users);
    users.push(fixtureUser('leaver-test', 'leaver@my.cspc.edu.ph', studentPassword, 'student'));
    fs.writeFileSync(paths.users, JSON.stringify(users));
    const now = new Date().toISOString();
    const items = JSON.parse(originals.items);
    items.push(
      {
        id: 201,
        refCode: 'CSPC-REG-QR-0201',
        title: 'My laptop',
        category: 'Electronics',
        type: 'registered',
        location: 'Library',
        reportedBy: 'leaver-test',
        ownerEmail: 'leaver@my.cspc.edu.ph',
        status: 'registered',
        claimed: false,
      },
      {
        id: 202,
        refCode: 'CSPC-LF-2026-202',
        title: 'My lost ID',
        category: 'ID / Cards',
        type: 'lost',
        location: 'Library',
        contact: 'Leaver (leaver@my.cspc.edu.ph)',
        desc: 'School ID.',
        reportedBy: 'leaver-test',
        status: 'active',
        claimed: false,
        createdAt: now,
      },
      {
        id: 203,
        refCode: 'CSPC-LF-2026-203',
        title: 'Found calculator',
        category: 'Electronics',
        type: 'found',
        location: 'Library',
        contact: 'Leaver (leaver@my.cspc.edu.ph)',
        desc: 'Casio calculator.',
        reportedBy: 'leaver-test',
        status: 'active',
        claimed: false,
        createdAt: now,
      }
    );
    fs.writeFileSync(paths.items, JSON.stringify(items));
    const claims = JSON.parse(originals.claims);
    claims.push(
      {
        id: 'claim-leaver-pending',
        itemId: 11,
        claimantId: 'leaver-test',
        claimantName: 'Leaver',
        claimantEmail: 'leaver@my.cspc.edu.ph',
        status: 'pending',
        proof: 'Private proof',
        createdAt: now,
      },
      {
        id: 'claim-leaver-decided',
        itemId: 11,
        claimantId: 'leaver-test',
        claimantName: 'Leaver',
        claimantEmail: 'leaver@my.cspc.edu.ph',
        claimantContact: '0917',
        status: 'rejected',
        proof: 'Private proof',
        createdAt: now,
        notification: { id: 'n1', message: 'x', read: false, timestamp: now },
      },
      {
        id: 'claim-on-their-found-item',
        itemId: 203,
        claimantId: 'student-test',
        claimantName: 'Test Student',
        status: 'approved',
        proof: 'Mine',
        createdAt: now,
        reviewedAt: now,
        meetup: { 'student-test': { status: 'pending', createdAt: now } },
      }
    );
    fs.writeFileSync(paths.claims, JSON.stringify(claims));

    const deleteAccount = (cookie, body) =>
      fetch(`${baseUrl}/api/auth/delete-account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify(body),
      });
    assert.equal((await deleteAccount(null, { password: studentPassword, confirm: 'DELETE' })).status, 401);
    const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
    assert.equal((await deleteAccount(adminCookie, { password: adminPassword, confirm: 'DELETE' })).status, 403);

    const cookie = await login('leaver@my.cspc.edu.ph', studentPassword);
    assert.equal((await deleteAccount(cookie, { password: studentPassword })).status, 400, 'DELETE must be typed');
    assert.equal((await deleteAccount(cookie, { password: 'WrongPass1!', confirm: 'DELETE' })).status, 400);
    assert.ok(read('users').some((user) => user.id === 'leaver-test'));

    const deleted = await deleteAccount(cookie, { password: studentPassword, confirm: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).success, true);

    assert.equal(
      read('users').some((user) => user.id === 'leaver-test'),
      false
    );
    assert.equal(read('users').length, JSON.parse(originals.users).length, 'no other account is touched');
    const session = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
    assert.equal((await session.json()).authenticated, false);
    const signInAgain = await postJson(
      `${baseUrl}/api/auth/login`,
      JSON.stringify({ email: 'leaver@my.cspc.edu.ph', password: studentPassword })
    );
    assert.equal(signInAgain.status, 401);

    const itemsAfter = read('items');
    assert.equal(
      itemsAfter.some((item) => item.id === 201 || item.id === 202),
      false,
      'belongings and lost reports are deleted'
    );
    const found = itemsAfter.find((item) => item.id === 203);
    assert.equal(found.reportedBy, 'guest');
    assert.doesNotMatch(JSON.stringify(found), /leaver/i, 'no personal detail stays on the kept found report');
    assert.equal(itemsAfter.length, JSON.parse(originals.items).length + 1);

    const claimsAfter = read('claims');
    assert.equal(
      claimsAfter.some((claim) => claim.id === 'claim-leaver-pending'),
      false
    );
    const decided = claimsAfter.find((claim) => claim.id === 'claim-leaver-decided');
    assert.equal(decided.claimantName, 'Deleted account');
    assert.doesNotMatch(JSON.stringify({ ...decided, id: '' }), /leaver|0917|Private proof/i);
    assert.equal(claimsAfter.find((claim) => claim.id === 'claim-on-their-found-item').meetup, undefined);
  } finally {
    Object.entries(paths).forEach(([name, file]) => fs.writeFileSync(file, originals[name]));
  }
});

test('production requires a secret and persists secure sessions', async () => {
  process.env.NODE_ENV = 'production';
  delete process.env.SESSION_SECRET;
  assert.throws(createApp, /SESSION_SECRET must be configured in production/);

  process.env.SESSION_SECRET = 'production-test-session-secret';
  const productionServer = createApp().listen(0);
  await new Promise((resolve) => productionServer.once('listening', resolve));
  try {
    const productionUrl = `http://127.0.0.1:${productionServer.address().port}`;
    const loginResponse = await fetch(`${productionUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: JSON.stringify({ email: 'admin@cspc.edu.ph', password: adminPassword }),
    });
    assert.equal(loginResponse.status, 200, await loginResponse.clone().text());
    // An administrator is signed in by the password alone, so this response sets the session cookie.
    const cookieHeader = loginResponse.headers.get('set-cookie');
    assert.match(cookieHeader, /Secure/i);
    assert.match(cookieHeader, /SameSite=Lax/i);
    const sessionCookie = cookieHeader.split(';')[0];
    const sessionResponse = await fetch(`${productionUrl}/api/auth/me`, { headers: { Cookie: sessionCookie } });
    assert.equal((await sessionResponse.json()).authenticated, true);
    assert.ok(fs.readdirSync(path.join(dataDir, 'sessions')).length > 0);
  } finally {
    await new Promise((resolve, reject) => productionServer.close((error) => (error ? reject(error) : resolve())));
    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-only-session-secret';
  }
});

test('missing Supabase configuration does not silently fall back to JSON files', () => {
  const keys = ['DATABASE_URL', 'SUPABASE_DB_URL'];
  const originalEnvironment = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    keys.forEach((key) => delete process.env[key]);
    const postgresStore = require('../services/postgresStore');
    assert.equal(postgresStore.isConfigured(), false);
  } finally {
    keys.forEach((key) => {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    });
  }
});

test('production admin password reset is explicit and only affects the configured admin', async () => {
  const usersPath = path.join(dataDir, 'users.json');
  const originalUsers = fs.readFileSync(usersPath, 'utf8');
  const originalStudentPasswordHash = JSON.parse(originalUsers).find(
    (user) => user.email === 'student@my.cspc.edu.ph'
  ).passwordHash;
  const environmentKeys = ['NODE_ENV', 'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'ADMIN_PASSWORD_RESET'];
  const originalEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));

  try {
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_EMAIL = 'admin@cspc.edu.ph';
    process.env.ADMIN_PASSWORD = 'NewAdminPassword123!';
    process.env.ADMIN_PASSWORD_RESET = 'true';

    const authRoutes = require('../routes/authRoutes');
    authRoutes.ensureDefaultAdminAccount();

    const users = JSON.parse(fs.readFileSync(usersPath, 'utf8'));
    const admin = users.find((user) => user.email === 'admin@cspc.edu.ph');
    const student = users.find((user) => user.email === 'student@my.cspc.edu.ph');
    assert.equal(await bcrypt.compare('NewAdminPassword123!', admin.passwordHash), true);
    assert.equal(student.passwordHash, originalStudentPasswordHash);

    process.env.ADMIN_PASSWORD_RESET = 'false';
    process.env.ADMIN_PASSWORD = 'DifferentAdminPassword456!';
    authRoutes.ensureDefaultAdminAccount();
    const unchangedAdmin = JSON.parse(fs.readFileSync(usersPath, 'utf8')).find(
      (user) => user.email === 'admin@cspc.edu.ph'
    );
    assert.equal(await bcrypt.compare('NewAdminPassword123!', unchangedAdmin.passwordHash), true);
    assert.equal(await bcrypt.compare('DifferentAdminPassword456!', unchangedAdmin.passwordHash), false);
  } finally {
    fs.writeFileSync(usersPath, originalUsers);
    environmentKeys.forEach((key) => {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    });
  }
});

test('production startup requires Supabase configuration', async () => {
  const childEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    SESSION_SECRET: 'test-module-start-secret',
    ADMIN_EMAIL: 'admin@cspc.edu.ph',
    ADMIN_PASSWORD: 'ProductionStrongTestPass1!',
  };
  ['DATABASE_URL', 'SUPABASE_DB_URL'].forEach((key) => delete childEnvironment[key]);
  const child = spawn(process.execPath, ['-e', "require('./server')"], {
    cwd: path.join(__dirname, '..'),
    env: childEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  const processExit = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not exit. Logs: ${logs}`)), 3500);
    child.stdout.on('data', (chunk) => {
      logs += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      logs += chunk.toString();
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });

  const { code } = await processExit;
  assert.equal(code, 1);
  assert.match(logs, /DATABASE_URL is required in production for Supabase PostgreSQL/);
});

test('reference codes are never reused, even after a report is deleted', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const created = [];
  const report = async () => {
    const response = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { Cookie: studentCookie },
      body: reportFormData(null, { title: 'Steel thermos flask', desc: 'Dented steel thermos flask.' }),
    });
    assert.equal(response.status, 201);
    const { item } = await response.json();
    created.push(item);
    return item;
  };
  const remove = (item) =>
    fetch(`${baseUrl}/api/items/${item.id}`, { method: 'DELETE', headers: { Cookie: adminCookie } });

  try {
    const first = await report();
    const second = await report();
    assert.match(first.refCode, /^CSPC-LF-\d{4}-[2-9A-HJKMNP-Z]{5}$/);
    assert.notEqual(first.refCode, second.refCode);

    // The old scheme numbered reports by how many existed, so deleting one made the next repeat a code.
    assert.equal((await remove(first)).status, 200);
    const third = await report();
    assert.notEqual(third.refCode, first.refCode);
    assert.notEqual(third.refCode, second.refCode);

    const belonging = await fetch(`${baseUrl}/api/items/register-belonging`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      body: JSON.stringify({ title: 'Scientific calculator', category: 'Electronics' }),
    });
    assert.equal(belonging.status, 201);
    const registered = (await belonging.json()).item;
    created.push(registered);
    assert.match(registered.refCode, /^CSPC-REG-QR-[2-9A-HJKMNP-Z]{6}$/);
  } finally {
    for (const item of created) await remove(item);
  }
});

test('finder alerts about one belonging are limited so its owner cannot be flooded', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const belonging = await fetch(`${baseUrl}/api/items/register-belonging`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    body: JSON.stringify({ title: 'Flood test earphones', category: 'Electronics' }),
  });
  assert.equal(belonging.status, 201);
  const { item } = await belonging.json();
  const alert = () =>
    postJson(
      `${baseUrl}/api/items/anonymous-notify`,
      JSON.stringify({ refCode: item.refCode, message: 'I found this near the gate.' })
    );

  try {
    for (let count = 0; count < 6; count += 1) assert.equal((await alert()).status, 200);
    const blocked = await alert();
    assert.equal(blocked.status, 429);
    assert.match((await blocked.json()).message, /several alerts/);

    const inbox = await fetch(`${baseUrl}/api/items/my-notifications`, { headers: { Cookie: studentCookie } });
    const { notifications } = await inbox.json();
    assert.equal(notifications.filter((entry) => entry.refCode === item.refCode).length, 6);
  } finally {
    await fetch(`${baseUrl}/api/items/${item.id}`, { method: 'DELETE', headers: { Cookie: studentCookie } });
  }
});

test('the admin script turns a student-domain account into an administrator who can sign in', async (t) => {
  const usersPath = path.join(dataDir, 'users.json');
  const originalUsers = fs.readFileSync(usersPath);
  t.after(() => fs.writeFileSync(usersPath, originalUsers));
  const users = JSON.parse(originalUsers);
  users.push(fixtureUser('officer-test', 'officer@my.cspc.edu.ph', studentPassword, 'student'));
  fs.writeFileSync(usersPath, JSON.stringify(users));

  const environment = { ...process.env, NODE_ENV: 'test', DATA_DIR: dataDir };
  ['DATABASE_URL', 'SUPABASE_DB_URL'].forEach((key) => delete environment[key]);
  const runScript = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'manage-admin.js'), ...args], {
        env: environment,
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      child.on('close', (code) => resolve({ code, output }));
    });

  const refused = await runScript('officer@my.cspc.edu.ph', 'short@2025');
  assert.equal(refused.code, 1);
  assert.match(refused.output, /does not meet the administrator password rules/);
  assert.equal(JSON.parse(fs.readFileSync(usersPath)).find((user) => user.id === 'officer-test').role, 'student');

  const outsider = await runScript('someone@gmail.com', 'LongEnoughPass1!');
  assert.equal(outsider.code, 1);

  const promoted = await runScript('officer@my.cspc.edu.ph', 'short@2025', '--allow-weak');
  assert.equal(promoted.code, 0, promoted.output);
  assert.match(promoted.output, /Existing account made an administrator/);
  assert.doesNotMatch(promoted.output, /short@2025/);

  const cookie = await login('officer@my.cspc.edu.ph', 'short@2025');
  const session = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).json();
  assert.equal(session.user.id, 'officer-test', 'the same account is kept');
  assert.equal(session.user.role, 'admin');
  const adminOnly = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: cookie } });
  assert.equal(adminOnly.status, 200);
});

test('verified administrators and students both sign in with the password alone', async () => {
  const signIn = (email, password) => postJson(`${baseUrl}/api/auth/login`, JSON.stringify({ email, password }));

  const admin = await signIn('admin@cspc.edu.ph', adminPassword);
  assert.equal(admin.status, 200);
  const adminBody = await admin.json();
  assert.equal(adminBody.otpRequired, undefined, 'no code is asked of an administrator');
  assert.equal(adminBody.user.role, 'admin');
  const adminCookie = admin.headers.get('set-cookie').split(';')[0];
  const directory = await fetch(`${baseUrl}/api/auth/users`, { headers: { Cookie: adminCookie } });
  assert.equal(directory.status, 200, 'the session is fully signed in');

  // A wrong password still gets nothing.
  const wrong = await signIn('admin@cspc.edu.ph', 'WrongPass1!');
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).user, undefined);

  // A verified student signs in the same way, no code.
  const student = await signIn('student@my.cspc.edu.ph', studentPassword);
  assert.equal(student.status, 200);
  const studentBody = await student.json();
  assert.equal(studentBody.otpRequired, undefined, 'no code is asked of a verified student');
  assert.equal(studentBody.user.role, 'student');
});

test('My Reports lists only the signed-in student’s own lost and found reports, in every state', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const items = JSON.parse(originalItems);
  const claimedOwn = items.find((entry) => entry.refCode === 'CSPC-LF-2026-018');
  claimedOwn.claimed = true;
  claimedOwn.status = 'claimed';
  fs.writeFileSync(itemsPath, JSON.stringify(items));

  const guest = await fetch(`${baseUrl}/api/items?type=mine`);
  assert.equal(guest.status, 401);

  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const response = await fetch(`${baseUrl}/api/items?type=mine`, { headers: { Cookie: studentCookie } });
  assert.equal(response.status, 200);
  const { items: mine } = await response.json();
  assert.ok(mine.length > 0);
  for (const item of mine) {
    assert.ok(['lost', 'found'].includes(item.type), 'registered belongings stay in My Belongings');
    assert.equal(String(item.reportedBy), 'student-test');
    assert.equal(typeof item.ownerSummary.alertCount, 'number');
    assert.equal(typeof item.ownerSummary.unreadAlertCount, 'number');
    assert.equal(typeof item.ownerSummary.matchCount, 'number');
  }
  assert.ok(
    mine.some((item) => item.refCode === 'CSPC-LF-2026-018'),
    'claimed reports stay visible to their owner'
  );

  const otherCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const otherMine = await (await fetch(`${baseUrl}/api/items?type=mine`, { headers: { Cookie: otherCookie } })).json();
  assert.equal(
    otherMine.items.some((item) => String(item.reportedBy) === 'student-test'),
    false,
    'another student never sees someone else’s reports here'
  );

  const publicFeed = await (await fetch(`${baseUrl}/api/items`, { headers: { Cookie: otherCookie } })).json();
  const someoneElses = publicFeed.items.find((item) => item.refCode === 'CSPC-LF-2026-017');
  if (someoneElses) assert.equal(Object.hasOwn(someoneElses, 'ownerSummary'), false);
});

test('a student can edit their own open lost/found report, with the same limits as posting', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const otherCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const items = JSON.parse(originalItems);
  const own = items.find((entry) => entry.refCode === 'CSPC-LF-2026-017');
  // Start from an open report whatever earlier tests left behind.
  own.claimed = false;
  own.status = 'active';
  fs.writeFileSync(itemsPath, JSON.stringify(items));
  const edit = {
    title: 'Edited navy umbrella',
    category: 'Others',
    location: 'Library 2nd floor',
    desc: 'Navy folding umbrella with a white strap.',
    verification: 'Initials on the strap',
  };
  const send = (cookie, body, id = own.id) =>
    fetch(`${baseUrl}/api/items/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });

  assert.equal((await send(otherCookie, edit)).status, 403, 'only the reporter can edit');
  assert.equal((await send(ownerCookie, { ...edit, title: 'x' })).status, 400);
  assert.equal((await send(ownerCookie, { ...edit, category: 'Spaceships' })).status, 400);

  const saved = await send(ownerCookie, edit);
  assert.equal(saved.status, 200);
  const stored = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).find((entry) => entry.id === own.id);
  assert.equal(stored.title, edit.title);
  assert.equal(stored.verification, edit.verification);
  assert.equal(stored.type, own.type, 'the report type and reference code cannot change');
  assert.equal(stored.refCode, own.refCode);

  const registered = await send(ownerCookie, edit, 12);
  assert.equal(registered.status, 404, 'registered belongings keep their own edit route');

  const claimedItems = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
  const claimed = claimedItems.find((entry) => entry.id === own.id);
  claimed.claimed = true;
  claimed.status = 'claimed';
  fs.writeFileSync(itemsPath, JSON.stringify(claimedItems));
  assert.equal((await send(ownerCookie, edit)).status, 409, 'a returned report is reopened before editing');
});

test('students flag a listing once each; it hides from every public view at the threshold of distinct accounts', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const items = JSON.parse(originalItems);
  const target = items.find((entry) => entry.refCode === 'CSPC-LF-2026-017');
  Object.assign(target, { status: 'active', claimed: false, flags: [], hiddenByFlags: false });
  fs.writeFileSync(itemsPath, JSON.stringify(items));

  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const flaggers = [
    await login('match.student@my.cspc.edu.ph', studentPassword),
    await login('flag.student@my.cspc.edu.ph', studentPassword),
    await login('admin@cspc.edu.ph', adminPassword),
  ];
  const flag = (cookie, body = { reason: 'scam' }) =>
    fetch(`${baseUrl}/api/items/${target.id}/flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    });
  const feed = async (cookie, query = '') =>
    (await (await fetch(`${baseUrl}/api/items${query}`, { headers: cookie ? { Cookie: cookie } : {} })).json()).items;
  const feedHas = async (cookie, query) => (await feed(cookie, query)).some((item) => item.id === target.id);

  assert.equal((await flag(null)).status, 401, 'guests cannot flag');
  assert.equal((await flag(ownerCookie)).status, 403, 'nobody flags their own listing');
  assert.equal((await flag(flaggers[0], { reason: 'not-a-reason' })).status, 400);
  assert.equal((await flag(flaggers[0], { reason: 'spam', note: 'x'.repeat(301) })).status, 400);

  assert.equal((await flag(flaggers[0])).status, 201);
  const repeat = await flag(flaggers[0], { reason: 'duplicate' });
  assert.equal(repeat.status, 200);
  assert.equal((await repeat.json()).alreadyFlagged, true, 'a repeat flag from the same account is not counted');
  assert.equal(await feedHas(flaggers[1]), true, 'one account cannot hide a listing');

  const viewerItem = (await feed(flaggers[0])).find((item) => item.id === target.id);
  assert.equal(viewerItem.viewerFlagged, true, 'the card can show "Reported" to the student who flagged it');
  assert.equal(Object.hasOwn(viewerItem, 'flags'), false, 'flag records never reach other students');

  assert.equal((await flag(flaggers[1], { reason: 'scam', note: 'Asked for GCash first' })).status, 201);
  const third = await flag(flaggers[2], { reason: 'duplicate' });
  assert.equal((await third.json()).hidden, true);

  for (const query of ['', '?type=lost', '?status=active', `?search=${encodeURIComponent(target.title)}`]) {
    assert.equal(await feedHas(null, query), false, `hidden from guests (${query || 'all'})`);
    assert.equal(await feedHas(flaggers[1], query), false, `hidden from students (${query || 'all'})`);
  }
  assert.equal((await fetch(`${baseUrl}/api/items/${target.id}`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/items/qr-lookup/${target.refCode}`)).status, 404);
  const alert = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refCode: target.refCode, message: 'Found it' }),
  });
  assert.equal(alert.status, 404, 'a hidden listing cannot be used to reach the poster');

  const mine = (await feed(ownerCookie, '?type=mine')).find((item) => item.id === target.id);
  assert.ok(mine, 'the poster still sees it in My Reports');
  assert.equal(mine.ownerSummary.hidden, true);
  assert.equal(mine.ownerSummary.flagCount, 3);
  assert.equal(Object.hasOwn(mine, 'flags'), false, 'the poster never learns who flagged it');

  const stored = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).find((entry) => entry.id === target.id);
  assert.equal(new Set(stored.flags.map((entry) => entry.userId)).size, 3, 'one stored flag per account');
  const hideLog = stored.activityLog.find((entry) => entry.action === 'Hidden after community reports');
  assert.equal(hideLog.actorId, 'community', 'the activity log does not name the last flagger');
});

test('admins review reported listings: keep or hide, and the poster and reporters hear the outcome', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const items = JSON.parse(originalItems);
  const target = items.find((entry) => entry.refCode === 'CSPC-LF-2026-017');
  Object.assign(target, { status: 'active', claimed: false, flags: [], hiddenByFlags: false, notifications: [] });
  delete target.moderation;
  fs.writeFileSync(itemsPath, JSON.stringify(items));

  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const adminCookie = await login('admin@cspc.edu.ph', adminPassword);
  const reporters = [
    await login('match.student@my.cspc.edu.ph', studentPassword),
    await login('flag.student@my.cspc.edu.ph', studentPassword),
    adminCookie,
  ];
  const request = (cookie, url, method = 'GET', body) =>
    fetch(`${baseUrl}${url}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const queue = async () => (await (await request(adminCookie, '/api/items/moderation/reports')).json());
  const review = (cookie, decision, note) => request(cookie, `/api/items/${target.id}/moderation`, 'PATCH', { decision, note });
  const feedHas = async (cookie) =>
    (await (await request(cookie, '/api/items')).json()).items.some((item) => item.id === target.id);
  const mine = async () =>
    (await (await request(ownerCookie, '/api/items?type=mine')).json()).items.find((item) => item.id === target.id);
  const notifications = async (cookie) => (await (await request(cookie, '/api/items/my-notifications')).json()).notifications;

  assert.equal((await request(reporters[0], '/api/items/moderation/reports')).status, 403, 'students cannot see the queue');
  assert.equal((await review(reporters[0], 'hide')).status, 403, 'students cannot decide');

  // One report: the listing stays up but is in the queue, without the reporter's account.
  await request(reporters[0], `/api/items/${target.id}/flags`, 'POST', { reason: 'scam', note: 'Asked for GCash first' });
  let entry = (await queue()).reports.find((report) => report.id === target.id);
  assert.equal(entry.reportCount, 1);
  assert.equal(entry.hidden, false);
  assert.deepEqual(entry.reasons, { scam: 1 });
  assert.deepEqual(Object.keys(entry.notes[0]).sort(), ['createdAt', 'note', 'reason'], 'no reporter identity in the queue');
  assert.equal(await feedHas(reporters[1]), true);

  // Three reports: hidden while it waits for review; the poster sees "pending".
  await request(reporters[1], `/api/items/${target.id}/flags`, 'POST', { reason: 'spam' });
  await request(reporters[2], `/api/items/${target.id}/flags`, 'POST', { reason: 'scam' });
  entry = (await queue()).reports.find((report) => report.id === target.id);
  assert.equal(entry.hidden, true);
  assert.equal(entry.reportCount, 3);
  assert.equal((await mine()).ownerSummary.review, 'pending');

  assert.equal((await review(adminCookie, 'remove')).status, 400, 'only keep or hide');

  // Keep: visible again, reports dismissed, everyone told.
  const kept = await review(adminCookie, 'keep', 'Checked with the SAO, this is a real report.');
  assert.equal(kept.status, 200);
  assert.equal(await feedHas(reporters[1]), true, 'kept listings are public again');
  assert.equal((await queue()).reports.some((report) => report.id === target.id), false, 'no longer waiting');
  assert.equal((await queue()).reviewed.find((report) => report.id === target.id).review.status, 'kept');
  const ownerNote = (await notifications(ownerCookie)).find((n) => n.notificationType === 'moderation');
  assert.match(ownerNote.message, /visible on campus listings again/);
  assert.match(ownerNote.message, /Checked with the SAO/, "the poster gets the admin's note");
  assert.equal((await mine()).ownerSummary.alertCount, 0, 'review notices are not counted as finder alerts');
  const outcome = (await notifications(reporters[0])).find((n) => n.notificationType === 'report-outcome');
  assert.equal(outcome.outcome, 'dismissed');
  assert.equal(outcome.read, false);
  assert.doesNotMatch(outcome.message, /SAO/, 'reporters do not get the note meant for the poster');
  const viewerCard = (await (await request(reporters[0], '/api/items')).json()).items.find((item) => item.id === target.id);
  assert.equal(viewerCard.viewerReportReviewed, true);

  // The same student cannot report it again, so one person cannot re-hide it.
  const again = await request(reporters[0], `/api/items/${target.id}/flags`, 'POST', { reason: 'spam' });
  assert.equal((await again.json()).alreadyFlagged, true);
  assert.equal(await feedHas(reporters[1]), true);
  assert.equal((await review(adminCookie, 'keep')).status, 409, 'nothing to keep');

  // Reporters can mark the outcome read and delete it.
  const reference = { kind: 'flag', recordId: String(target.id), id: outcome.id };
  assert.equal((await (await request(reporters[0], '/api/items/notifications/read', 'PATCH', { notificationIds: [reference] })).json()).updatedCount, 1);
  assert.equal((await notifications(reporters[0])).find((n) => n.id === outcome.id).read, true);
  assert.equal((await (await request(reporters[0], '/api/items/notifications', 'DELETE', { notificationIds: [reference] })).json()).deletedCount, 1);
  assert.equal((await notifications(reporters[0])).some((n) => n.id === outcome.id), false);

  // Hide (reversing the earlier decision): out of public views, poster sees "removed".
  assert.equal((await review(adminCookie, 'hide', 'Duplicate of another post.')).status, 200);
  assert.equal(await feedHas(reporters[1]), false);
  assert.equal((await fetch(`${baseUrl}/api/items/${target.id}`)).status, 404);
  const removed = await mine();
  assert.equal(removed.ownerSummary.review, 'removed');
  assert.equal(Object.hasOwn(removed, 'moderation'), false, 'the review record stays on the admin side');
  const hiddenNote = (await notifications(ownerCookie)).filter((n) => n.notificationType === 'moderation')[0];
  assert.match(hiddenNote.message, /hid it from campus listings/);

  const stored = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).find((item) => item.id === target.id);
  assert.ok(stored.flags.every((flag) => flag.status === 'dismissed'), 'earlier reports keep their outcome');
  assert.ok(stored.activityLog.some((log) => log.action === 'Hidden after admin review'));
  assert.ok(stored.activityLog.some((log) => log.action === 'Kept after admin review'));
});

test('editing a report keeps its identity, QR and alerts, swaps the photo, and re-checks matches on save', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const finderCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const png = (seed) =>
    new Blob(
      [
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=',
          'base64'
        ),
        Buffer.from(seed),
      ],
      { type: 'image/png' }
    );

  // A lost report (with a photo) that does not match anything yet.
  const lostResponse = await fetch(`${baseUrl}/api/items`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: reportFormData(png('first'), {
      type: 'lost',
      title: 'Grey pencil case',
      category: 'School Supplies',
      location: 'Gymnasium',
      desc: 'Plain grey zip pencil case with two pens inside.',
    }),
  });
  assert.equal(lostResponse.status, 201);
  const lost = (await lostResponse.json()).item;
  const firstPhoto = lost.photo;

  // Someone else's found report that the edited version will match.
  const found = (
    await (
      await fetch(`${baseUrl}/api/items`, {
        method: 'POST',
        headers: { Cookie: finderCookie },
        body: reportFormData(null, {
          type: 'found',
          title: 'Rose gold wristwatch',
          category: 'Jewelry',
          location: 'Library',
          desc: 'Rose gold wristwatch with a cracked face and a brown leather strap.',
        }),
      })
    ).json()
  ).item;

  // A finder alert that must survive the edit.
  const alert = await fetch(`${baseUrl}/api/items/anonymous-notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refCode: lost.refCode, message: 'Is this yours? It is at the gym office.' }),
  });
  assert.equal(alert.status, 200);

  const edit = (fields, photo) => {
    const form = new FormData();
    Object.entries(fields).forEach(([key, value]) => form.set(key, value));
    if (photo) form.set('photo', photo, 'replacement.png');
    return fetch(`${baseUrl}/api/items/${lost.id}`, { method: 'PATCH', headers: { Cookie: ownerCookie }, body: form });
  };
  const matching = {
    title: 'Rose gold wristwatch',
    category: 'Jewelry',
    location: 'Library',
    locationDetails: 'Reading area, 2nd floor',
    desc: 'Rose gold wristwatch with a cracked face and a brown leather strap.',
    verification: 'Engraved initials on the back',
  };

  const saved = await edit(matching, png('second'));
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.ok(result.matchCount >= 1, 'the edited details are matched on save');
  assert.equal(result.newMatchCount, 1, 'the owner gets one new possible-match alert');
  assert.equal(result.potentialMatch.id, found.id);

  const stored = () => JSON.parse(fs.readFileSync(itemsPath, 'utf8')).find((entry) => entry.id === lost.id);
  const afterEdit = stored();
  assert.equal(afterEdit.id, lost.id);
  assert.equal(afterEdit.refCode, lost.refCode, 'the reference code (and so the QR sticker) is unchanged');
  assert.equal(afterEdit.createdAt, lost.createdAt);
  assert.equal(afterEdit.locationDetails, matching.locationDetails);
  assert.ok(
    afterEdit.notifications.some((entry) => /gym office/.test(entry.message)),
    'finder alerts received before the edit are kept'
  );
  assert.equal(
    afterEdit.notifications.filter((entry) => entry.notificationType === 'match' && entry.matchItemId === found.id).length,
    1
  );
  assert.ok(afterEdit.matches.some((match) => match.itemId === found.id), 'the match is linked on the report');
  assert.notEqual(afterEdit.photo, firstPhoto, 'the photo was replaced');
  assert.equal(fs.existsSync(path.join(dataDir, 'uploads', path.basename(firstPhoto))), false, 'the old photo file is removed');

  const qr = await fetch(`${baseUrl}/api/items/qr-lookup/${lost.refCode}`);
  assert.equal((await qr.json()).item.title, matching.title, 'the old QR code shows the updated report');

  // Saving again (photo removed) does not alert the same match twice.
  const again = await edit({ ...matching, desc: `${matching.desc} Last seen at noon.`, removePhoto: 'true' });
  const againResult = await again.json();
  assert.equal(againResult.newMatchCount, 0, 'an already-alerted match is not alerted again');
  assert.equal(stored().photo, '', 'the photo can be removed');

  const other = await fetch(`${baseUrl}/api/items/${lost.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: finderCookie },
    body: JSON.stringify(matching),
  });
  assert.equal(other.status, 403, 'only the poster can edit');
});

test('a rejected report edit does not leave its uploaded photo behind', async (t) => {
  const itemsPath = path.join(dataDir, 'items.json');
  const originalItems = fs.readFileSync(itemsPath);
  t.after(() => fs.writeFileSync(itemsPath, originalItems));
  const items = JSON.parse(originalItems);
  const target = items.find((entry) => entry.refCode === 'CSPC-LF-2026-017');
  Object.assign(target, { status: 'active', claimed: false, hiddenByFlags: false });
  fs.writeFileSync(itemsPath, JSON.stringify(items));

  const uploadsDir = path.join(dataDir, 'uploads');
  const filesBefore = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII=',
    'base64'
  );
  const editForm = (fields) => {
    const form = new FormData();
    Object.entries(fields).forEach(([key, value]) => form.set(key, value));
    form.set('photo', new Blob([png], { type: 'image/png' }), 'edit.png');
    return form;
  };
  const valid = {
    title: 'Lost green notebook',
    category: 'Books & Documents',
    location: 'Library',
    desc: 'Green notebook with a fabric cover.',
  };

  // Not the poster, and a bad field: both are refused after the photo was stored.
  const otherCookie = await login('match.student@my.cspc.edu.ph', studentPassword);
  const notOwner = await fetch(`${baseUrl}/api/items/${target.id}`, {
    method: 'PATCH',
    headers: { Cookie: otherCookie },
    body: editForm(valid),
  });
  assert.equal(notOwner.status, 403);
  const ownerCookie = await login('student@my.cspc.edu.ph', studentPassword);
  const invalid = await fetch(`${baseUrl}/api/items/${target.id}`, {
    method: 'PATCH',
    headers: { Cookie: ownerCookie },
    body: editForm({ ...valid, title: 'x' }),
  });
  assert.equal(invalid.status, 400);

  // The cleanup runs just after each response finishes; allow for a slow test machine.
  const newFiles = () =>
    (fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []).filter((file) => !filesBefore.has(file));
  for (let waited = 0; newFiles().length && waited < 3000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const leftover = newFiles();
  assert.deepEqual(leftover, [], 'photos from refused edits are removed');
  const stored = JSON.parse(fs.readFileSync(itemsPath, 'utf8')).find((entry) => entry.id === target.id);
  assert.equal(stored.title, target.title, 'a refused edit changes nothing');
});

test('API responses are never cached, so a saved edit is never hidden behind a stale list', async () => {
  const studentCookie = await login('student@my.cspc.edu.ph', studentPassword);
  for (const url of ['/api/items', '/api/items?type=mine', '/api/items/stats', '/api/auth/me']) {
    const response = await fetch(`${baseUrl}${url}`, { headers: { Cookie: studentCookie } });
    assert.equal(response.headers.get('cache-control'), 'no-store', url);
  }
});
