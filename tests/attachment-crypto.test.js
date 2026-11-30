import assert from "node:assert/strict";
import test from "node:test";
import { decryptAttachment, encryptAttachment } from "matrix-encrypt-attachment";

function asArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

test("encrypted Matrix attachments can be decrypted by the recipient", async () => {
  const original = new TextEncoder().encode("private attachment contents");
  const encrypted = await encryptAttachment(asArrayBuffer(original));
  const decrypted = await decryptAttachment(encrypted.data, encrypted.info);

  assert.deepEqual(new Uint8Array(decrypted), original);
});

test("encrypted Matrix attachments reject modified ciphertext", async () => {
  const encrypted = await encryptAttachment(asArrayBuffer(new Uint8Array([1, 2, 3, 4])));
  const modified = Buffer.from(encrypted.data);
  modified[0] ^= 1;

  await assert.rejects(decryptAttachment(modified, encrypted.info), /sha256 hash/i);
});
