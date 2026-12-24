// Offline checks for keeping auth.json in S3. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { S3AuthStore, s3ConfigFrom } from '../src/s3-auth-store.js';

const dir = mkdtempSync(join(tmpdir(), 'alexa-mcp-test-'));
process.env.ALEXA_MCP_AUTH_DIR = dir;
const { AlexaClient } = await import('../src/alexa-client.js');
const { createServer } = await import('../src/server.js');
const file = join(dir, 'auth.json');
test.after(() => rmSync(dir, { recursive: true, force: true }));

const s3Error = (name, status) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

/** One S3 object with ETags and IfMatch. */
function fakeS3(body, extra = {}) {
  const s3 = {
    body, version: 1, puts: [], fail: null,
    async send(command) {
      const { input } = command;
      if (command.constructor.name === 'GetObjectCommand') {
        if (s3.body === null) throw s3Error('NoSuchKey', 404);
        const text = s3.body;
        return { ETag: `"${s3.version}"`, ...extra, Body: { transformToString: async () => text } };
      }
      s3.puts.push(input);
      if (s3.fail) throw s3.fail;
      if (input.IfMatch !== `"${s3.version}"`) throw s3Error('PreconditionFailed', 412);
      s3.body = input.Body;
      return { ETag: `"${++s3.version}"` };
    },
  };
  return s3;
}
const storeOn = (s3) => new S3AuthStore({ bucket: 'b', key: 'k' }, s3);

const registration = (tokenDate) => ({
  localCookie: 'csrf=1', refreshToken: `r${tokenDate}`, tokenDate, amazonPage: 'amazon.com',
  macDms: { adp_token: 'a', device_private_key: 'p' },
});
const auth = (tokenDate) =>
  JSON.stringify({ cookie: 'csrf=1', formerRegistrationData: registration(tokenDate) });

/** A client whose init() refreshes the session, the way alexa-remote2 does. */
function refreshingClient(authStore) {
  const c = new AlexaClient({ authStore });
  c.alexa.init = (options, cb) => {
    c.initOptions = options;
    c.alexa.cookieData = registration(2);
    c.alexa.emit('cookie');
    cb(null);
  };
  return c;
}

test('S3 settings: both or neither', () => {
  assert.equal(s3ConfigFrom({}), null);
  assert.deepEqual(s3ConfigFrom({ ALEXA_MCP_S3_BUCKET: 'b', ALEXA_MCP_S3_KEY: 'k' }), { bucket: 'b', key: 'k' });
  assert.throws(() => s3ConfigFrom({ ALEXA_MCP_S3_BUCKET: 'b' }), /both/);
  assert.throws(() => s3ConfigFrom({ ALEXA_MCP_S3_KEY: 'k' }), /both/);
});

test('startup reads S3, and a refresh reaches S3 and the local file', async () => {
  const s3 = fakeS3(auth(1), { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: 'key-1' });
  const c = refreshingClient(storeOn(s3));
  await c.init();
  assert.equal(c.initOptions.cookie.refreshToken, 'r1');
  assert.equal(c.initOptions.acceptLanguage, 'en-US');
  await c.flushAuth();
  assert.equal(JSON.parse(s3.body).formerRegistrationData.refreshToken, 'r2');
  assert.equal(s3.puts[0].ServerSideEncryption, 'aws:kms');
  assert.equal(s3.puts[0].SSEKMSKeyId, 'key-1');
  assert.equal(readFileSync(file, 'utf8'), s3.body);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('without S3, a refresh only goes to the local file', async () => {
  rmSync(file, { force: true });
  const c = refreshingClient(null);
  await assert.rejects(c.init(), /npm run auth/);
  c._writeAuthFile(auth(1));
  await c.init();
  await c.flushAuth();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).formerRegistrationData.refreshToken, 'r2');
});

test('a missing object or a failed read stops startup, without falling back to a local file', async () => {
  assert.ok(existsSync(file));
  await assert.rejects(refreshingClient(storeOn(fakeS3(null))).init(), /No auth\.json at s3:\/\/b\/k/);
  const denied = { send: async () => { throw s3Error('AccessDenied', 403); } };
  await assert.rejects(refreshingClient(storeOn(denied)).init(), /AccessDenied, HTTP 403/);
});

test('a failed upload is kept and tried again', async (t) => {
  t.mock.method(console, 'error', () => {});
  const s3 = fakeS3('old');
  const store = storeOn(s3);
  await store.pull();
  s3.fail = s3Error('InternalError', 500);
  store.save('new');
  await store.flush();
  assert.equal(s3.body, 'old');
  assert.equal(await store.pull(), 'new'); // not the stale copy
  s3.fail = null;
  await store.flush();
  assert.equal(s3.body, 'new');
});

test('a newer copy in S3 is never overwritten', async (t) => {
  t.mock.method(console, 'error', () => {});
  const s3 = fakeS3('old');
  const store = storeOn(s3);
  await store.pull();
  s3.body = 'new login';
  s3.version++;
  store.save('refresh of the old login');
  await store.flush();
  assert.equal(s3.body, 'new login');
});

test('an upload whose response was lost counts as saved', async () => {
  const s3 = fakeS3('old');
  const store = storeOn(s3);
  await store.pull();
  s3.body = 'one'; // the first try arrived, the SDK retried it
  s3.version++;
  store.save('one');
  await store.flush();
  store.save('two');
  await store.flush();
  assert.equal(s3.body, 'two');
});

test('a tool call answers only after the refreshed session is saved', async (t) => {
  let saved = false;
  t.mock.method(AlexaClient.prototype, 'getLists', async () => []);
  t.mock.method(AlexaClient.prototype, 'flushAuth', async () => {
    await new Promise((r) => setTimeout(r, 20));
    saved = true;
  });
  const server = createServer();
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: 'alexa_list_lists', arguments: {} });
  assert.equal(saved, true);
  const { tools } = await client.listTools();
  assert.ok(tools.find((x) => x.name === 'alexa_delete_list_item').annotations.destructiveHint);
  assert.ok(tools.find((x) => x.name === 'alexa_complete_list_item'));
  await client.close();
});
