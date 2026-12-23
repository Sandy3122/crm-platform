// Makes the key pair of your client. Keep the private key in your secret store; send only the public key to the clinic.
// Run: node make-key.mjs
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  return {
    /** the value of `public_jwk` when the clinic registers your client */
    publicJwk: { kty, crv, x, y },
    /** never send this anywhere */
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { publicJwk, privateKeyPem } = makeKeyPair();
  console.log('Public key, send this to the clinic:');
  console.log(JSON.stringify(publicJwk, null, 2));
  console.log('Private key, keep this secret:');
  console.log(privateKeyPem);
}
