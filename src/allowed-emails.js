// LISTA DE CORREOS CON ACCESO Á APP
//
// Para darlle acceso a recepción:
//   1. Engade o correo aquí, en minúsculas (quita as // da liña).
//   2. Engade o MESMO correo na función isSignedInAllowed() de firestore.rules.
//   3. Publica primeiro a app nova e, SÓ DESPOIS, desprega as regras de Firestore.
//
// As regras son as que pechan a base de datos. Esta lista só evita que a
// interface deixe pasar unha conta que as regras van rexeitar.

export const ALLOWED_EMAILS = [
  'complexoxacobeo@gmail.com',
  // 'recepcion.albergue@gmail.com',
  // 'recepcion.hotel@gmail.com',
];

export function isAllowedEmail(email) {
  if (!email || typeof email !== 'string') return false;
  return ALLOWED_EMAILS.includes(email.trim().toLowerCase());
}
