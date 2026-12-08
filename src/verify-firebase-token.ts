import crypto from 'crypto';
import { isAllowedEmail } from './allowed-emails.js';
import firebaseConfig from '../firebase-applet-config.json';

const PROJECT_ID = firebaseConfig.projectId;
const CERT_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

type CertCache = { certs: Record<string, string>; expiresAt: number };
let certCache: CertCache | null = null;

function decodePart(part: string): any {
  const padded = part.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

async function googleCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (certCache && certCache.expiresAt > now + 5000) return certCache.certs;
  const response = await fetch(CERT_URL);
  if (!response.ok) throw new Error('Non se puideron obter as claves de Firebase.');
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAge = /max-age=(\d+)/.exec(cacheControl);
  const ttlMs = (maxAge ? Number(maxAge[1]) : 3600) * 1000;
  const certs = await response.json() as Record<string, string>;
  certCache = { certs, expiresAt: now + ttlMs };
  return certs;
}

export type VerifiedUser = { uid: string; email: string };

export async function verifyFirebaseIdToken(token: string): Promise<VerifiedUser> {
  if (!token || token.split('.').length !== 3) {
    throw new Error('Token non válido');
  }
  const [headerPart, payloadPart, signaturePart] = token.split('.');
  const header = decodePart(headerPart);
  const payload = decodePart(payloadPart);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Algoritmo non válido');

  const certs = await googleCerts();
  const cert = certs[header.kid];
  if (!cert) throw new Error('Clave de sinatura descoñecida');

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerPart}.${payloadPart}`);
  verifier.end();
  const signature = Buffer.from(signaturePart.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!verifier.verify(cert, signature)) throw new Error('Sinatura non válida');

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now) throw new Error('Token caducado');
  if (typeof payload.iat !== 'number' || payload.iat > now + 300) throw new Error('Token no futuro');
  if (payload.aud !== PROJECT_ID) throw new Error('Proxecto incorrecto');
  if (payload.iss !== `https://securetoken.google.com/${PROJECT_ID}`) throw new Error('Emisor incorrecto');
  if (!payload.sub) throw new Error('Token sen usuario');
  const provider = payload.firebase && payload.firebase.sign_in_provider;
  if (provider === 'anonymous') {
    return { uid: String(payload.sub), email: '' };
  }
  if (payload.email_verified !== true) throw new Error('Correo non verificado');
  const email = String(payload.email || '').toLowerCase();
  if (!isAllowedEmail(email)) throw new Error('Correo non autorizado');
  return { uid: String(payload.sub), email };
}
