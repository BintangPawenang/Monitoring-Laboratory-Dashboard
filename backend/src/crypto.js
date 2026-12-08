const crypto = require("crypto");
const { encryptionKey } = require("./config");

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map(b => b.toString("base64")).join(".");
}

function decrypt(value) {
  if (typeof value !== "string") throw new Error("Invalid encrypted credential format.");
  const parts = value.split(".");
  if (parts.length !== 3 || parts.some(p => !p)) {
    throw new Error("Corrupted encrypted credential payload.");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

module.exports = { encrypt, decrypt };
