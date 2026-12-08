# Planning do Complexo Xacobeo

Aplicación de recepción do Complexo Xacobeo (albergue) e do Hotel Triacastela. A interface está en galego e as datas van en horario de Madrid.

A app de verdade é `index.html` (a pantalla) xunto con `src/firebase-backend.js` (Firestore) e `server.ts` (Express: Gemini, Telegram e o proxy dos calendarios iCal). O que había de React non se usa.

## O que fai falta para publicala

A recepción segue entrando co usuario `xacobeo` e o contrasinal que xa está en Firestore (`config/main`). Ese contrasinal non vai no código. Google queda como botón opcional.

As regras novas piden que haxa unha sesión de Firebase (`request.auth != null`). A app, despois de acertar o contrasinal, intenta abrir unha sesión anónima en segundo plano. Se o proveedor Anonymous está apagado, ese intento falla e ignórase: a lista de habitacións cárgase igual. **Non despregues as regras ata activar o proveedor Anonymous.** Se as regras saen antes, ou sen ese proveedor, a recepción non pode ler o contrasinal e ninguén entra.

1. Publica primeiro a app (comando de Cloud Run máis abaixo). Mentres as regras de produción sigan abertas (`allow read, write: if true`), o login de `xacobeo` funciona igual ca agora, aínda que Anonymous non estea activado.
2. No servizo de Cloud Run pon estas variables (non van no comando):
   - `GEMINI_API_KEY` — clave de Gemini
   - `TELEGRAM_BOT_TOKEN` — o token do bot que xa se usa (o mesmo de sempre; non hai que rotalo)
   - `TELEGRAM_CHAT_ID` — id do chat do equipo (o que usabades, empeza por `-`)
3. Comproba que `xacobeo` entra na app publicada.
4. En Firebase Authentication, activa o proveedor **Anonymous**. Google só fai falta se queredes o botón opcional; nese caso tamén o dominio de Cloud Run en Authorized domains:
   `planning-complexo-xacobeo-505162152462.europe-west1.run.app`
5. Volve comprobar o login de `xacobeo` (agora xa debe quedar unha sesión anónima).
6. Só entón, desprega as regras:
   `firebase deploy --only firestore --project tarefas-complexo`
   O `firebase.json` apunta ás dúas bases (a de produción `ai-studio-planningcomplexo-…` e a antiga `ai-studio-generated-…`).

Se non ides activar Anonymous, **non despregues as regras**: deixádeas como están en produción. Unhas regras que esixan sesión sen ese proveedor pechan a recepción.

## Quen pode entrar

Recepción: usuario `xacobeo` e o contrasinal de `config/main`. Pódese cambiar dende a pantalla de acceso; o novo valor volve a gardarse nese documento, non no repositorio.

Google é opcional. Se se usa, o correo ten que estar verificado e na lista de `src/allowed-emails.js` (agora `complexoxacobeo@gmail.com`). As regras non miran o correo: calquera sesión de Firebase (anónima ou Google) pode ler e escribir. A pantalla é a que comproba o contrasinal. Unha chamada directa a `signInAnonymously` tería o mesmo acceso ca unha sesión xa aberta; é o máximo que se pode pechar sen sacar o contrasinal de `config/main`.

## Como arrincala en local

```bash
npm install
```

Copia `.env.example` a `.env` e enche as tres variables de arriba. Despois:

```bash
npm run dev
```

Abre `http://localhost:3000`. Entra con `xacobeo` e o contrasinal de `config/main`. O botón de Google é opcional.

`npm run build` xera `dist/` (a web e `dist/server.cjs`). `npm start` arrinca esa versión.

## Datos

Firestore, proxecto `tarefas-complexo`, base `ai-studio-planningcomplexo-7f348efa-1b24-4897-9746-18d7a6eacd36`.

Cada día está en `dailyData/AAAA-MM-DD` (e en `establishments/{id}/dailyData` no hotel) cun array `rooms`. Os campos de cada habitación non cambian: `bedId`, `number`, `clientName`, `clientPhone`, `checkIn`, `checkOut`, `guests`, `price`, `agency`, `observations`, `status`, e os demais que xa había. Ao gardar, mestúrase habitación por habitación: o que esta pantalla non tocou non pisa o que gardou a outra recepción.

A clave web de Firebase que vai en `firebase-applet-config.json` non é un segredo (o navegador ten que tela). O contrasinal de recepción segue en `config/main` e a app non o borra. Ao gardar a configuración, se o envío non trae contrasinal, só se actualiza o id do calendario.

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

As variables `GEMINI_API_KEY`, `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` póñense no servizo (Cloud Run → Variables), non no comando de arriba. `TELEGRAM_BOT_TOKEN` é o token que xa usa o bot. Non despregues as regras de Firestore ata activar Anonymous e comprobar que `xacobeo` entra.

`/__/auth/handler` en `tarefas-complexo.firebaseapp.com` responde. `/__/firebase/init.json` dá 404 porque non hai un sitio de Firebase Hosting publicado. Esta app non carga ese ficheiro: a configuración vai en `firebase-applet-config.json`. O login de recepción non depende diso. O botón opcional de Google, se o usades, precisa o proveedor Google, o dominio de Cloud Run en Authorized domains, e no cliente OAuth as orixes `https://planning-complexo-xacobeo-505162152462.europe-west1.run.app` e `https://tarefas-complexo.firebaseapp.com`, coa redirección `https://tarefas-complexo.firebaseapp.com/__/auth/handler`.
