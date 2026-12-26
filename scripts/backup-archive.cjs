"use strict";
const {randomBytes, createCipheriv, createDecipheriv} = require("node:crypto");
const {gzipSync, gunzipSync} = require("node:zlib");
const header = Buffer.from("CHATPLUS-BACKUP-1\n");
const maxBytes = 32 * 1024 * 1024;

function seal(plain, key) {
  if (!Buffer.isBuffer(plain) || !plain.length || plain.length > maxBytes) throw Error("Invalid backup size");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(gzipSync(plain)), cipher.final()]);
  return Buffer.concat([header, nonce, cipher.getAuthTag(), body]);
}

function openArchive(data, key) {
  const start = header.length;
  if (data.length <= start + 28 || data.length > maxBytes + 65536 ||
      !data.subarray(0, start).equals(header)) throw Error("Invalid archive");
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(start, start+12));
  cipher.setAAD(header);
  cipher.setAuthTag(data.subarray(start+12, start+28));
  const packed = Buffer.concat([cipher.update(data.subarray(start+28)), cipher.final()]);
  return gunzipSync(packed, {maxOutputLength:maxBytes});
}
module.exports = {seal, openArchive};
