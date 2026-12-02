// server/test/api/storage.test.ts — unit tests for Supabase storage drivers and driver switching.

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { imageStore, setImageStore, supabaseImageStore } from '../../src/storage/images.ts';
import { privateStore, setPrivateStore, supabasePrivateStore } from '../../src/storage/private.ts';
import { setSupabaseStorageClient } from '../../src/storage/supabase.ts';

function fakeSupabase(): { client: SupabaseClient; buckets: Set<string>; objects: Map<string, Buffer> } {
  const buckets = new Set<string>();
  const objects = new Map<string, Buffer>();

  const client = {
    storage: {
      async listBuckets() {
        return { data: [...buckets].map((name) => ({ id: name, name })), error: null };
      },
      async createBucket(name: string) {
        buckets.add(name);
        return { data: { name }, error: null };
      },
      from(bucket: string) {
        return {
          async upload(key: string, body: Buffer | Uint8Array) {
            objects.set(`${bucket}/${key}`, Buffer.from(body));
            return { data: { path: key }, error: null };
          },
          async download(key: string) {
            const found = objects.get(`${bucket}/${key}`);
            if (!found) {
              return { data: null, error: { message: 'Object not found', statusCode: '404' } };
            }
            return {
              data: new Blob([new Uint8Array(found)]),
              error: null,
            };
          },
          async remove(keys: string[]) {
            for (const k of keys) objects.delete(`${bucket}/${k}`);
            return { data: [], error: null };
          },
        };
      },
    },
  } as unknown as SupabaseClient;

  return { client, buckets, objects };
}

describe('storage drivers (supabase & switching)', () => {
  const savedMedia = process.env['MEDIA_STORE'];
  const savedPrivate = process.env['PRIVATE_STORE'];
  const savedKycKey = process.env['KYC_ENCRYPTION_KEY'];
  const TEST_KYC_KEY = Buffer.alloc(32, 7).toString('base64');

  afterEach(() => {
    setImageStore(null);
    setPrivateStore(null);
    setSupabaseStorageClient(null);
    if (savedMedia === undefined) delete process.env['MEDIA_STORE'];
    else process.env['MEDIA_STORE'] = savedMedia;
    if (savedPrivate === undefined) delete process.env['PRIVATE_STORE'];
    else process.env['PRIVATE_STORE'] = savedPrivate;
    if (savedKycKey === undefined) delete process.env['KYC_ENCRYPTION_KEY'];
    else process.env['KYC_ENCRYPTION_KEY'] = savedKycKey;
  });

  it('supabaseImageStore puts and reads images behind /api/media/<storeId>/<name>', async () => {
    const fake = fakeSupabase();
    setSupabaseStorageClient(fake.client);

    const store = supabaseImageStore('test-media');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const url = await store.put('store-1', pngBytes, 'png');

    assert.match(url, /^\/api\/media\/store-1\/[0-9a-f]{32}\.png$/);
    assert.ok(fake.buckets.has('test-media'));

    const name = url.split('/').pop()!;
    const readBack = await store.read('store-1', name);
    assert.ok(readBack !== null);
    assert.equal(readBack.kind, 'png');
    assert.deepEqual(readBack.bytes, pngBytes);

    assert.equal(await store.read('store-1', '0'.repeat(32) + '.png'), null);
    assert.equal(await store.read('store-1', '../escape.png'), null);
  });

  it('supabasePrivateStore seals, reads, and deletes encrypted blobs', async () => {
    process.env['KYC_ENCRYPTION_KEY'] = TEST_KYC_KEY;
    const fake = fakeSupabase();
    setSupabaseStorageClient(fake.client);

    const store = supabasePrivateStore('test-private');
    const secret = Buffer.from('sensitive-id-document');
    const { key, keyId } = await store.put(secret);

    assert.match(key, /^[0-9a-f]{32}\.bin$/);
    assert.ok(fake.buckets.has('test-private'));

    const storedCiphertext = fake.objects.get(`test-private/${key}`);
    assert.ok(storedCiphertext !== undefined);
    assert.notDeepEqual(storedCiphertext, secret);

    const opened = await store.read(key, keyId);
    assert.deepEqual(opened, secret);

    await store.delete(key);
    assert.equal(await store.read(key, keyId), null);
  });

  it('selects supabase driver when MEDIA_STORE=supabase / PRIVATE_STORE=supabase', async () => {
    process.env['MEDIA_STORE'] = 'supabase';
    process.env['PRIVATE_STORE'] = 'supabase';
    process.env['KYC_ENCRYPTION_KEY'] = TEST_KYC_KEY;

    const fake = fakeSupabase();
    setSupabaseStorageClient(fake.client);

    const url = await imageStore().put('store-2', Buffer.from([0xff, 0xd8, 0xff]), 'jpg');
    assert.match(url, /^\/api\/media\/store-2\/[0-9a-f]{32}\.jpg$/);
    assert.equal(fake.objects.size, 1);

    const { key, keyId } = await privateStore().put(Buffer.from('kyc'));
    assert.equal(fake.objects.size, 2);
    assert.deepEqual(await privateStore().read(key, keyId), Buffer.from('kyc'));
  });
});
