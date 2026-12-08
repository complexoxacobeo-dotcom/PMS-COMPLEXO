// Comproba usuario e contrasinal contra o documento config/main.
// O contrasinal non está no código: chega no obxecto `config` lido de Firestore.

export function credentialsMatch(config, email, password) {
  const creds = config && config.credentials;
  if (!creds || creds.user == null || creds.pass == null) return false;
  const storedUser = String(creds.user).trim();
  const storedPass = String(creds.pass);
  if (!storedUser || storedPass === '') return false;

  const lowerEmail = String(email || '').trim().toLowerCase();
  const inputUser = lowerEmail.replace(/@xacobeo\.com$/, '');
  const cleanPass = String(password == null ? '' : password).trim();
  const cfgUser = storedUser.toLowerCase().replace(/@xacobeo\.com$/, '');

  const userOk = inputUser === cfgUser || lowerEmail === cfgUser;
  const passOk = password === creds.pass || cleanPass === storedPass.trim();
  return userOk && passOk;
}
