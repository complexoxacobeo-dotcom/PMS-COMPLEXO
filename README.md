# Planning do Complexo Xacobeo

Aplicación de recepción do Complexo Xacobeo (albergue) e do Hotel Triacastela. A interface está en galego e as datas van en horario de Madrid.

A app de verdade é `index.html` (a pantalla) xunto con `src/firebase-backend.js` (Firestore) e `server.ts` (Express: Gemini, Telegram e o proxy dos calendarios iCal). O que había de React non se usa.

## O que fai falta para publicala

Non despregues as regras de Firestore ata que **esta** versión da app estea xa en marcha. Se as regras se publican antes, a app vella (a que entra con contrasinal) queda fóra e ninguén pode traballar.

1. En Firebase Authentication, activa o proveedor **Google**.
2. En Authentication → Settings → Authorized domains, engade o dominio de Cloud Run:
   `planning-complexo-xacobeo-505162152462.europe-west1.run.app`
3. No servizo de Cloud Run (ou nos segredos de AI Studio) pon estas variables:
   - `GEMINI_API_KEY` — clave de Gemini
   - `TELEGRAM_BOT_TOKEN` — token novo do bot (rótao en BotFather; o vello estivo no código)
   - `TELEGRAM_CHAT_ID` — id do chat do equipo (o que usabades, empeza por `-`)
4. Publica **primeiro** a app nova.
5. Despois, e só despois, desprega as regras:
   `firebase deploy --only firestore --project tarefas-complexo`
   O `firebase.json` apunta ás dúas bases (a de produción `ai-studio-planningcomplexo-…` e a antiga `ai-studio-generated-…`) para que as dúas queden pechadas.

## Quen pode entrar

Só contas de Google da lista. A primeira é `complexoxacobeo@gmail.com`.

Para engadir recepción, o **mesmo** correo (en minúsculas) ten que estar nos dous sitios:

- `src/allowed-emails.js` (quita as `//` da liña ou engade outra)
- `firestore.rules`, dentro de `isSignedInAllowed()`

Despois hai que volver a publicar a app **e** as regras. A interface soa non pode dar de alta correos: se puidese, calquera que entrase podería invitar a máis xente.

## Como arrincala en local

```bash
npm install
```

Copia `.env.example` a `.env` e enche as tres variables de arriba. Despois:

```bash
npm run dev
```

Abre `http://localhost:3000`. Para entrar fai falta a conta de Google da lista, e o proxecto de Firebase ten que ter o proveedor Google activado. En local, `localhost` xa adoita estar nos dominios autorizados.

`npm run build` xera `dist/` (a web e `dist/server.cjs`). `npm start` arrinca esa versión.

## Datos

Firestore, proxecto `tarefas-complexo`, base `ai-studio-planningcomplexo-7f348efa-1b24-4897-9746-18d7a6eacd36`.

Cada día está en `dailyData/AAAA-MM-DD` (e en `establishments/{id}/dailyData` no hotel) cun array `rooms`. Os campos de cada habitación non cambian: `bedId`, `number`, `clientName`, `clientPhone`, `checkIn`, `checkOut`, `guests`, `price`, `agency`, `observations`, `status`, e os demais que xa había. Ao gardar, mestúrase habitación por habitación: o que esta pantalla non tocou non pisa o que gardou a outra recepción.

A clave web de Firebase que vai en `firebase-applet-config.json` non é un segredo (o navegador ten que tela). O que pecha os datos son as regras e a lista de correos.

A primeira vez que alguén entra coa app nova, se en `config/main` aínda está gardado o contrasinal antigo, a app bórrao e deixa só o id do Google Calendar. Non hai que facelo a man.

## Calendarios iCal

`/api/proxy-ical` só descarga hosts da lista de `src/ical-hosts.js` (Booking, Airbnb, Expedia, Google Calendar, e outras canles que xa se usaban). Para unha canle nova, engade alí o dominio e volve a publicar o servidor.

## Publicar en Cloud Run

A imaxe constrúese co `Dockerfile` da raíz (`npm ci`, `npm run build`, arranque con `node dist/server.cjs` no porto `PORT`, 8080 en Cloud Run).

```bash
gcloud run deploy planning-complexo-xacobeo \
  --source . \
  --project tarefas-complexo \
  --region europe-west1 \
  --port 8080 \
  --allow-unauthenticated
```

As variables `GEMINI_API_KEY`, `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` póñense no servizo (Cloud Run → Variables), non no comando de arriba. Non despregues as regras de Firestore ata comprobar que a entrada con Google funciona.

`/__/auth/handler` en `tarefas-complexo.firebaseapp.com` responde. `/__/firebase/init.json` dá 404 porque non hai un sitio de Firebase Hosting publicado. Esta app non carga ese ficheiro: a configuración vai en `firebase-applet-config.json`. O que fai falta para o popup é o proveedor Google activo, o dominio de Cloud Run en Authorized domains, e no cliente OAuth de Google Cloud as orixes `https://planning-complexo-xacobeo-505162152462.europe-west1.run.app` e `https://tarefas-complexo.firebaseapp.com`, coa redirección `https://tarefas-complexo.firebaseapp.com/__/auth/handler`.
