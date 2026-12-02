// server/src/storage/supabase.ts — Supabase Storage client shared by storage/images.ts and
// storage/private.ts when MEDIA_STORE=supabase or PRIVATE_STORE=supabase.
//
// Lazily created on first use so a server configured for `local` or `minio` never needs
// SUPABASE_* configured at all.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let client: SupabaseClient | null = null;

function requiredUrl(): string {
  const v = process.env['SUPABASE_URL'] ?? process.env['VITE_SUPABASE_URL'];
  if (v === undefined || v.trim() === '') {
    throw new Error('SUPABASE_URL (or VITE_SUPABASE_URL) is not set; a Supabase-backed store needs it');
  }
  return v.trim();
}

function requiredKey(): string {
  const v = process.env['SUPABASE_SERVICE_ROLE_KEY'];
  if (v === undefined || v.trim() === '') {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set; a Supabase-backed store needs it');
  }
  return v.trim();
}

export function supabaseStorageClient(): SupabaseClient {
  client ??= createClient(requiredUrl(), requiredKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}

const ensured = new Set<string>();

/** Creates the bucket (private) if it does not exist yet. Checked once per bucket per process. */
export async function ensureSupabaseBucket(bucket: string): Promise<void> {
  if (ensured.has(bucket)) return;
  const c = supabaseStorageClient();
  const { data: buckets, error: listError } = await c.storage.listBuckets();
  if (listError) {
    throw new Error(`Supabase listBuckets failed: ${listError.message}`);
  }
  const exists = buckets.some((b) => b.name === bucket || b.id === bucket);
  if (!exists) {
    const { error: createError } = await c.storage.createBucket(bucket, { public: false });
    if (createError && !/already exists/i.test(createError.message)) {
      throw new Error(`Supabase createBucket(${bucket}) failed: ${createError.message}`);
    }
  }
  ensured.add(bucket);
}

/** Test seam: swap or reset the cached client and bucket cache. */
export function setSupabaseStorageClient(next: SupabaseClient | null): void {
  client = next;
  ensured.clear();
}

