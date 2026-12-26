// Match PEM labels (including OpenSSH, RSA, EC, encrypted and bare PKCS#8),
// not the browser's *source code* for checking PEM delimiters. Never print bytes.
const forbidden =
  /TENANCY_(?:APPLICATION_TOKEN|DOTLOCKER_SERVICE_TOKEN)|DOTLOCKER_S3_SECRET_KEY|-----BEGIN (?:[A-Z0-9_-]+ )*PRIVATE KEY-----|(?:ENVX|DOTENV)_PRIVATE_KEY\w*\s*=|better-sqlite3|node:child_process|@aws-sdk\/client-s3/i;
export function assertPublicAsset(path, text) {
  if (forbidden.test(text)) throw new Error(`private dependency or binding in ${path}`);
}
