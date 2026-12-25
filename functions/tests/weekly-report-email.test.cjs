const test = require('node:test');
const assert = require('node:assert/strict');
const { configuredWeeklyReportSender, deliverWeeklyReportEmail } = require('../lib/weeklyReportEmail.js');
const sender = 'KidsGuard <report@example.com>';
const week = '2026-12-20';
function fake({fail = false, throws = false} = {}) {
  const claims = new Set(), calls = [], finishes = [];
  return {
    calls, finishes, claims,
    claim: async key => {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    send: async (message, key) => {
      calls.push({message, key});
      if (throws) throw Error('timeout');
      return {error: fail ? {name: 'daily_quota_exceeded'} : null};
    },
    finish: async (key, state) => finishes.push({key, state}),
  };
}

test('disabled and Resend sandbox sender cannot send or claim', async () => {
  const d = fake();
  for (const x of [undefined, '', 'KidsGuard <onboarding@resend.dev>', 'Onboarding@RESEND.DEV']) {
    assert.equal(configuredWeeklyReportSender(x), null);
    assert.equal(await deliverWeeklyReportEmail(x, 'test@example.com', week, d), 'disabled');
  }
  assert.equal(d.calls.length, 0);
  assert.equal(d.claims.size, 0);
});

test('overlapping families and runs send only once to the same normalized inbox per week', async () => {
  const d = fake();
  const results = await Promise.all(Array.from({length: 200}, (_, i) =>
    deliverWeeklyReportEmail(sender, i % 2 ? 'TEST@example.com' : ' test@example.com ', week, d)));
  assert.equal(results.filter(x => x === 'sent').length, 1);
  assert.equal(results.filter(x => x === 'duplicate').length, 199);
  assert.equal(d.calls.length, 1);
  assert.equal(d.finishes[0].state, 'sent');
  assert.match(d.calls[0].key, /^weekly-report-[a-f0-9]{64}$/);
  assert.doesNotMatch(d.calls[0].message.html, /screen time|safety alerts|familyId/i);
});

test('new week and a different verified recipient get separate reminders', async () => {
  const d = fake();
  assert.equal(await deliverWeeklyReportEmail(sender, 'a@example.com', week, d), 'sent');
  assert.equal(await deliverWeeklyReportEmail(sender, 'b@example.com', week, d), 'sent');
  assert.equal(await deliverWeeklyReportEmail(sender, 'a@example.com', '2026-12-27', d), 'sent');
  assert.equal(d.calls.length, 3);
});

test('provider rejection and ambiguous timeout retain the claim without reporting success', async () => {
  for (const options of [{fail: true}, {throws: true}]) {
    const d = fake(options);
    assert.equal(await deliverWeeklyReportEmail(sender, 'test@example.com', week, d), 'failed');
    assert.equal(d.finishes[0].state, 'failed');
    assert.equal(await deliverWeeklyReportEmail(sender, 'test@example.com', week, d), 'duplicate');
    assert.equal(d.calls.length, 1);
  }
});

test('malformed email or report ID is not sent', async () => {
  const d = fake();
  assert.equal(await deliverWeeklyReportEmail(sender, 'bad', week, d), 'invalid-recipient');
  assert.equal(await deliverWeeklyReportEmail(sender, 'test@example.com', '<bad>', d), 'invalid-recipient');
  assert.equal(d.calls.length, 0);
});

test('scheduled handler keeps report generation and app notification before optional email', () => {
  const {readFileSync} = require('node:fs');
  const source = readFileSync(require('node:path').join(__dirname, '../src/index.ts'), 'utf8');
  const start = source.indexOf('export const generateWeeklySafetyReports =');
  const end = source.indexOf('async function listParentBillingInvoicesHandler', start);
  const handler = source.slice(start, end);
  assert.match(handler, /\.pubsub\.schedule\("0 8 \* \* 1"\)/);
  assert.match(handler, /\.timeZone\("Europe\/Berlin"\)/);
  assert.ok(handler.indexOf('await buildWeeklySafetyReport') < handler.indexOf('await notifyParent'));
  assert.ok(handler.indexOf('await notifyParent') < handler.indexOf('if (from && resend && !emailUnavailable)'));
  assert.match(handler, /KIDSGUARD_WEEKLY_REPORT_FROM/);
  assert.match(handler, /new Date\(context.timestamp\)/);
  assert.doesNotMatch(handler, /from:\s*"KidsGuard <onboarding@resend.dev>"/);
});

test('existing family export archive API still produces a ZIP after dependency security refresh', async () => {
  const {ZipArchive} = await import('archiver');
  const {Writable} = require('node:stream');
  const {finished} = require('node:stream/promises');
  const chunks = [];
  const output = new Writable({write(chunk, _encoding, done) { chunks.push(chunk); done(); }});
  const archive = new ZipArchive({zlib: {level: 9}});
  archive.pipe(output);
  archive.append('<p>synthetic</p>', {name:'KidsGuard-Family-Data.html'});
  archive.append('{"synthetic":true}', {name:'KidsGuard-Family-Data.json'});
  await archive.finalize();
  await finished(output);
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.ok(bytes.includes(Buffer.from('KidsGuard-Family-Data.html')));
  assert.ok(bytes.includes(Buffer.from('KidsGuard-Family-Data.json')));
});
