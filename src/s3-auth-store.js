// Optional S3 home for auth.json, for hosts with no lasting disk (AWS Lambda).
// Enabled by ALEXA_MCP_S3_BUCKET and ALEXA_MCP_S3_KEY; without them the server
// only uses the local file.

/** Read the S3 settings: null when unset, an error when only one is set. */
export function s3ConfigFrom(env) {
  const bucket = env.ALEXA_MCP_S3_BUCKET;
  const key = env.ALEXA_MCP_S3_KEY;
  if (!bucket && !key) return null;
  if (!bucket || !key) {
    throw new Error('Set both ALEXA_MCP_S3_BUCKET and ALEXA_MCP_S3_KEY, or neither.');
  }
  return { bucket, key };
}

const statusOf = (err) => err?.$metadata?.httpStatusCode;

// Never log the error message or the content: the object is a login session.
const warn = (what, err) =>
  console.error(`auth.json in S3: ${what} (${err?.name || 'Error'}, HTTP ${statusOf(err) ?? '-'})`);

export class S3AuthStore {
  constructor({ bucket, key }, s3) {
    this.bucket = bucket;
    this.key = key;
    this._s3 = s3;
    this._etag = null;
    this._encryption = {};
    this._pending = null;
  }

  get location() {
    return `s3://${this.bucket}/${this.key}`;
  }

  async _send(command, input) {
    // Loaded on first use, so local-file users never load the AWS SDK.
    const sdk = await import('@aws-sdk/client-s3');
    this._s3 ??= new sdk.S3Client({
      requestHandler: { connectionTimeout: 3000, requestTimeout: 5000, throwOnRequestTimeout: true },
    });
    return this._s3.send(new sdk[command]({ Bucket: this.bucket, Key: this.key, ...input }));
  }

  async _get() {
    const res = await this._send('GetObjectCommand');
    return { res, body: await res.Body.transformToString() };
  }

  _remember(res) {
    this._etag = res.ETag;
    // Write back with the encryption the object already has. Otherwise a PUT
    // falls back to the bucket default, which can drop a customer KMS key.
    this._encryption = res.ServerSideEncryption
      ? { ServerSideEncryption: res.ServerSideEncryption, SSEKMSKeyId: res.SSEKMSKeyId }
      : {};
  }

  /** The stored auth.json text, or null if there is no object. */
  async pull() {
    await this.flush();
    // An unsaved refresh is newer than whatever S3 holds.
    if (this._pending !== null) return this._pending;
    try {
      const { res, body } = await this._get();
      this._remember(res);
      return body;
    } catch (err) {
      if (err?.name === 'NoSuchKey') return null;
      throw new Error(
        `Could not read ${this.location} (${err?.name || 'Error'}, HTTP ${statusOf(err) ?? '-'}).`
      );
    }
  }

  /** Queue a refreshed auth.json and start uploading it. */
  save(body) {
    this._pending = body;
    void this.flush();
  }

  /**
   * Wait until the queued auth.json is in S3. Never rejects: a failed upload
   * stays queued and the next flush tries it again.
   */
  flush() {
    this._flushing ??= this._drain().finally(() => {
      this._flushing = null;
    });
    return this._flushing;
  }

  async _drain() {
    while (this._pending !== null) {
      const body = this._pending;
      try {
        await this._put(body);
      } catch (err) {
        warn('upload failed, will retry on the next tool call', err);
        return;
      }
      if (this._pending === body) this._pending = null;
    }
  }

  async _put(body) {
    try {
      const res = await this._send('PutObjectCommand', {
        Body: body,
        ContentType: 'application/json',
        // Only replace the copy this process read, so it can't overwrite a
        // newer login or another process's refresh.
        IfMatch: this._etag,
        ...this._encryption,
      });
      this._etag = res.ETag;
    } catch (err) {
      if (statusOf(err) !== 412) throw err;
      // An SDK retry after a lost response also ends in 412, but then the
      // object is this very upload.
      const { res, body: current } = await this._get();
      if (current === body) this._remember(res);
      else warn('a newer copy is already there, so this refresh was not saved', err);
    }
  }
}
