import { initializeApp } from 'firebase/app';
import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signOut, signInAnonymously } from 'firebase/auth';
import { getFirestore, doc, getDoc, setDoc, updateDoc, collection, getDocs, query, where, orderBy, addDoc, documentId, onSnapshot, runTransaction } from 'firebase/firestore';
import firebaseAppletConfig from '../firebase-applet-config.json';
import { isAllowedEmail } from './allowed-emails.js';
import { credentialsMatch } from './reception-login.js';
import { addCalendarDays, eachCalendarDate } from './madrid-dates.js';
import { mergeDayRooms } from './room-merge.js';
import * as madridDates from './madrid-dates.js';

const firebaseConfig = {
  ...firebaseAppletConfig,
  firestoreDatabaseId: firebaseAppletConfig.firestoreDatabaseId || "ai-studio-planningcomplexo-7f348efa-1b24-4897-9746-18d7a6eacd36"
};

let _memConfigCache = {};
let _memConfigTime = 0;
let _memDailyCache = {};
let _loadedSnapshots = {};
let _memChatMessages = [];
let _chatUnsubscribe = null;
let _oldDbQuotaExceeded = false;

const app = initializeApp(firebaseConfig);
const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const oldDb = getFirestore(app, "ai-studio-generated-7f348efa-1b24-4897-9746-18d7a6eacd36");
const auth = getAuth(app);

const mailboxProvider = new GoogleAuthProvider();
mailboxProvider.addScope('https://www.googleapis.com/auth/calendar.events');
mailboxProvider.addScope('https://www.googleapis.com/auth/gmail.readonly');
mailboxProvider.setCustomParameters({ prompt: 'select_account' });

const loginProvider = new GoogleAuthProvider();
loginProvider.setCustomParameters({ prompt: 'select_account' });

let authResolved = false;
let googleAccessToken = null;
try {
  const keysToRemove = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (k.startsWith('planing_day_') || k.startsWith('cached_app_config') || k === 'cached_credentials' || k === 'creds_xacobeo_admin_v1' || k === 'localMode')) {
      keysToRemove.push(k);
    }
  }
  keysToRemove.forEach(k => {
    try { localStorage.removeItem(k); } catch (e) {}
  });
  googleAccessToken = localStorage.getItem('google_access_token');
  if (googleAccessToken === 'null' || googleAccessToken === 'undefined' || googleAccessToken === '') googleAccessToken = null;
  const tokenTime = localStorage.getItem('google_access_token_time');
  if (tokenTime && (Date.now() - parseInt(tokenTime)) > 50 * 60 * 1000) {
    googleAccessToken = null;
  }
} catch (e) {}

function receptionSessionActive() {
  try { return sessionStorage.getItem('rx_logged_in') === 'true'; } catch (e) { return false; }
}

function markReceptionSession() {
  try { sessionStorage.setItem('rx_logged_in', 'true'); } catch (e) {}
}

function clearReceptionSession() {
  try { sessionStorage.removeItem('rx_logged_in'); } catch (e) {}
}

function userMayUseApp(user) {
  if (!user) return false;
  if (user.isAnonymous && receptionSessionActive()) return true;
  return !!(user.emailVerified && isAllowedEmail(user.email));
}

function acceptAuthUser(user) {
  if (userMayUseApp(user)) {
    window.currentAuthUser = user;
    return user;
  }
  window.currentAuthUser = null;
  if (user && !user.isAnonymous) {
    signOut(auth).catch(() => {});
  }
  return null;
}

const authPromise = new Promise((resolve) => {
  onAuthStateChanged(auth, (user) => {
    authResolved = true;
    resolve(acceptAuthUser(user));
  });
});
window.whenAuthReady = authPromise;
window.firebaseAuth = auth;
window.madridToday = madridDates.madridToday;
window.madridTimeHHMM = madridDates.madridTimeHHMM;
window.madridHour = madridDates.madridHour;
window.addCalendarDays = madridDates.addCalendarDays;
window.eachCalendarDate = madridDates.eachCalendarDate;
window.madridDateString = madridDates.madridDateString;

const ensureAuth = async () => {
  if (!authResolved) await authPromise;
  if (receptionSessionActive() && !auth.currentUser) {
    try { await signInAnonymously(auth); } catch (e) {}
  }
  const user = auth.currentUser;
  if (userMayUseApp(user)) return;
  if (receptionSessionActive()) return;
  throw new Error('Tes que entrar.');
};

async function readMainConfig() {
  const ref = doc(db, 'config', 'main');
  try {
    const snap = await getDoc(ref);
    return snap.exists() ? snap.data() : null;
  } catch (error) {
    const code = error && error.code;
    const message = String(error && error.message || '');
    const denied = code === 'permission-denied' || message.includes('permission') || message.includes('PERMISSION_DENIED');
    if (!denied) throw error;
    await signInAnonymously(auth);
    const snap = await getDoc(ref);
    return snap.exists() ? snap.data() : null;
  }
}

async function ensureAnonymousSession() {
  if (auth.currentUser && (auth.currentUser.isAnonymous || userMayUseApp(auth.currentUser))) return auth.currentUser;
  try {
    const result = await signInAnonymously(auth);
    return result.user;
  } catch (error) {
    console.warn('Auth anónimo non dispoñible:', error && error.message ? error.message : error);
    return null;
  }
}

async function signInWithGoogle({ mailbox = false } = {}) {
  const result = await signInWithPopup(auth, mailbox ? mailboxProvider : loginProvider);
  const user = acceptAuthUser(result.user);
  if (!user) {
    throw new Error('Este correo non ten acceso. Pídelle á dirección que o engada á lista de correos permitidos.');
  }
  if (mailbox) {
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (credential && credential.accessToken) {
      googleAccessToken = credential.accessToken;
      try {
        localStorage.setItem('google_access_token', googleAccessToken);
        localStorage.setItem('google_access_token_time', Date.now().toString());
      } catch (e) {}
    }
  }
  return user;
}

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
};

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

const getTenantPrefix = () => {
  let estId = 'default';
  try {
    estId = localStorage.getItem('currentEstablishmentId') || 'default';
  } catch (e) {}
  if (estId !== 'default') {
    return `establishments/${estId}/`;
  }
  return '';
};

function dayDocRef(prefix, date) {
  return doc(db, prefix ? `${prefix}dailyData` : 'dailyData', date);
}

function rememberSnapshot(prefix, date, rooms) {
  _loadedSnapshots[`${prefix}|${date}`] = JSON.parse(JSON.stringify(rooms || []));
}

function storeDayCache(prefix, date, rooms) {
  const copy = JSON.parse(JSON.stringify(rooms || []));
  _memDailyCache[`${prefix}|${date}`] = copy;
  _loadedSnapshots[`${prefix}|${date}`] = JSON.parse(JSON.stringify(copy));
  return copy;
}

function ensureDaySkeleton(rooms, baseRooms) {
  (baseRooms || []).forEach(base => {
    if (base.type === 'hostel') {
      for (let j = 1; j <= (base.totalBeds || 16); j++) {
        const literaNum = Math.ceil(j / 2);
        const isTop = (j % 2 === 0);
        const bedCode = `${literaNum}${isTop ? 'A' : 'B'}`;
        const bedObjId = `${base.id}_${bedCode}`;
        if (!rooms.find(d => d.id === bedObjId)) {
          rooms.push({
            id: bedObjId, baseId: base.id, number: base.number, bedId: bedCode, roomName: base.roomName, type: 'bed', bedCode: bedCode, status: 'free', price: base.bedPrice || 15,
            clientName: '', guests: 1, agency: '', checkIn: '', checkOut: '', paidCash: 0, paidCard: 0, paidAgency: 0, paidTransfer: 0, accountSettled: false, observations: '', cleaningStatus: 'clean', groupId: '',
            services: { breakfast: {qty:0, price:0}, dinner: {qty:0, price:0}, picnic: {qty:0, price:0}, halfBoard: {qty:0, price:0}, fullBoard: {qty:0, price:0}, laundry: {active:false, price:0}, mochilas: {qty:0, price:0}, outros: {qty:0, price:0}, parking: false, taxi: false }
          });
        }
      }
    } else if (!rooms.find(d => d.id === base.id)) {
      rooms.push({
        id: base.id, baseId: base.id, number: base.number, roomName: base.roomName, type: base.type, status: 'free', price: 0,
        clientName: '', guests: 1, agency: '', checkIn: '', checkOut: '', paidCash: 0, paidCard: 0, paidAgency: 0, paidTransfer: 0, accountSettled: false, observations: '', cleaningStatus: 'clean', groupId: '',
        services: { breakfast: {qty:0, price:0}, dinner: {qty:0, price:0}, picnic: {qty:0, price:0}, halfBoard: {qty:0, price:0}, fullBoard: {qty:0, price:0}, laundry: {active:false, price:0}, mochilas: {qty:0, price:0}, outros: {qty:0, price:0}, parking: false, taxi: false },
        features: base.features || [], bedConfig: base.bedConfig, zoneColor: base.zoneColor
      });
    }
  });
  return rooms;
}

async function loadBaseRooms(prefix) {
  const cacheKey = `|${prefix}`;
  let baseRooms = (_memConfigCache[cacheKey] && _memConfigCache[cacheKey].config && _memConfigCache[cacheKey].config.baseRooms) || [];
  if (baseRooms.length === 0) {
    const cfgDoc = await getDoc(doc(db, prefix ? prefix.replace(/\/$/, '') : 'config', prefix ? 'config/main' : 'main'));
    if (cfgDoc.exists()) baseRooms = cfgDoc.data().baseRooms || [];
  }
  return baseRooms;
}

async function writeDayRooms(date, incomingRooms, replace) {
  await ensureAuth();
  const prefix = getTenantPrefix();
  const key = `${prefix}|${date}`;
  if (!replace && !Object.prototype.hasOwnProperty.call(_loadedSnapshots, key)) {
    throw new Error('Non se cargou este día dende a base de datos. Recarga a páxina antes de gardar, para non borrar reservas.');
  }
  const base = Object.prototype.hasOwnProperty.call(_loadedSnapshots, key) ? _loadedSnapshots[key] : null;
  const ref = dayDocRef(prefix, date);
  const merged = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const serverRooms = snap.exists() && Array.isArray(snap.data().rooms) ? snap.data().rooms : [];
    const next = (replace || !snap.exists()) ? incomingRooms : mergeDayRooms(serverRooms, incomingRooms, base);
    tx.set(ref, { rooms: next });
    return next;
  });
  return storeDayCache(prefix, date, merged);
}

async function patchDayRooms(date, mutator) {
  await ensureAuth();
  const prefix = getTenantPrefix();
  const ref = dayDocRef(prefix, date);
  const outcome = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const rooms = snap.exists() && Array.isArray(snap.data().rooms) ? JSON.parse(JSON.stringify(snap.data().rooms)) : [];
    const next = mutator(rooms);
    if (next === false) return { wrote: false, rooms };
    const finalRooms = next || rooms;
    tx.set(ref, { rooms: finalRooms });
    return { wrote: true, rooms: finalRooms };
  });
  if (outcome.wrote) storeDayCache(prefix, date, outcome.rooms);
  return outcome.rooms;
}

export const firebaseBackend = {
  validarQR: async (date, qrId, type, qty, user) => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const docRef = doc(db, prefix ? `${prefix}consumptions` : "consumptions", date);
      const docSnap = await getDoc(docRef);
      const data = docSnap.exists() ? docSnap.data() : {};
      
      const key = `${qrId}_${type}`;
      if (data[key]) {
        return { success: false, error: 'Xa consumido', info: data[key] };
      }
      
      const updateData = {
         [key]: {
            consumedAt: new Date().toISOString(),
            validatedBy: user,
            qty: qty
         }
      };
      
      await setDoc(docRef, updateData, { merge: true });
      return { success: true, info: updateData[key] };
    } catch(e) {
      handleFirestoreError(e, OperationType.WRITE, 'validarQR');
      return { success: false, error: e.message };
    }
  },
  getConsumptions: async (date) => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const docSnap = await getDoc(doc(db, prefix ? `${prefix}consumptions` : "consumptions", date));
      return docSnap.exists() ? docSnap.data() : {};
    } catch(e) {
      console.warn(e);
      return {};
    }
  },

  getGoogleAccessToken: () => googleAccessToken,
  doEmailLogin: async (email, password) => {
    const config = await readMainConfig();
    if (!credentialsMatch(config, email, password)) {
      clearReceptionSession();
      if (auth.currentUser && auth.currentUser.isAnonymous) {
        try { await signOut(auth); } catch (e) {}
      }
      throw new Error('Credenciais incorrectas');
    }
    markReceptionSession();
    const user = await ensureAnonymousSession();
    window.currentAuthUser = user || window.currentAuthUser || { uid: 'local', isAnonymous: true };
    return { uid: (user && user.uid) || 'local', email: email || (config.credentials && config.credentials.user) || '' };
  },
  saveCredentials: async (newUser, newPass) => {
    const cleanUser = String(newUser || '').trim();
    const cleanPass = String(newPass || '').trim();
    if (!cleanUser || !cleanPass) throw new Error('Falta o usuario ou o contrasinal.');
    await ensureAuth();
    let calendarId = '';
    try {
      const current = await readMainConfig();
      if (current && current.credentials && current.credentials.calendarId) calendarId = current.credentials.calendarId;
    } catch (e) {}
    const creds = { user: cleanUser, pass: cleanPass, calendarId };
    await setDoc(doc(db, 'config', 'main'), { credentials: creds }, { merge: true });
    _memConfigCache = {};
    _memConfigTime = 0;
    return { success: true, credentials: creds };
  },
  doEmailRegister: async (email, password) => {
    const cleanUser = String(email || '').trim().replace(/@xacobeo\.com$/i, '');
    return firebaseBackend.saveCredentials(cleanUser, String(password || '').trim());
  },
  getInitialData: async (date) => {

    try {
      const rootPrefix = '';
      const prefix = getTenantPrefix();
      const memDayKey = `${prefix}|${date}`;

      let rootConfig = {};
      let config = null;
      let dayData = null;
      let firestoreFailed = false;
      let dayDocExists = false;
      let configDocExists = false;

      try {
        await ensureAuth();
        const now = Date.now();
        const cacheKey = `${rootPrefix}|${prefix}`;
        let rootConfigDoc = null;
        let configDoc = null;
        let dayDoc = null;

        if (_memConfigCache[cacheKey] && (now - _memConfigTime < 60000)) {
          rootConfig = _memConfigCache[cacheKey].rootConfig;
          config = JSON.parse(JSON.stringify(_memConfigCache[cacheKey].config));
          configDocExists = true;
          dayDoc = await getDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", date));
        } else {
          const rootConfigReq = getDoc(doc(db, "config", "main"));
          const configReq = prefix === rootPrefix ? rootConfigReq : getDoc(doc(db, prefix.replace(/\/$/, ''), "config/main"));
          const dayReq = getDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", date));

          [rootConfigDoc, configDoc, dayDoc] = await Promise.all([rootConfigReq, configReq, dayReq]);

          const rawRoot = rootConfigDoc.exists() ? rootConfigDoc.data() : {};
          rootConfig = rawRoot;
          const defaultEsts = [
            { name: 'Complexo Xacobeo', id: 'default' },
            { name: 'Hotel', id: 'est_1784370423693' }
          ];
          const rawEsts = rootConfig.establishments || rootConfig.userEstablishments;
          const userEstablishments = (Array.isArray(rawEsts) && rawEsts.length >= 2) ? rawEsts : defaultEsts;
          
          configDocExists = configDoc.exists();
          config = configDocExists ? configDoc.data() : null;
          if (config) {
            config.userEstablishments = userEstablishments;
            config.empregados = rootConfig.empregados || config.empregados || [];
            if (!config.credentials && rootConfig.credentials) config.credentials = rootConfig.credentials;
            if (rootConfig.agencies) {
                config.agencies = rootConfig.agencies;
            }
            _memConfigCache[cacheKey] = { rootConfig, config };
            _memConfigTime = now;
          }
        }
        
        dayDocExists = !!(dayDoc && dayDoc.exists());
        dayData = dayDocExists ? dayDoc.data().rooms : null;
      } catch(fsErr) {
        const authMsg = String(fsErr && fsErr.message || '');
        if (authMsg.includes('Tes que entrar') || authMsg.includes('non ten acceso')) throw fsErr;
        firestoreFailed = true;
        console.warn("Firestore getDoc aviso (cota/conexión):", fsErr.message);
      }

      if (!config) {
        const cacheKey = `${rootPrefix}|${prefix}`;
        if (_memConfigCache[cacheKey] && _memConfigCache[cacheKey].config) {
          config = JSON.parse(JSON.stringify(_memConfigCache[cacheKey].config));
        } else {
          config = {
            baseRooms: [],
            agencies: [],
            userEstablishments: [
              { name: 'Complexo Xacobeo', id: 'default' },
              { name: 'Hotel', id: 'est_1784370423693' }
            ],
            credentials: { calendarId: '' },
            extrasPrices: {},
            pushConfig: {}
          };
        }
      }

      if (dayDocExists && Array.isArray(dayData)) {
        _memDailyCache[memDayKey] = JSON.parse(JSON.stringify(dayData));
      } else if (firestoreFailed && _memDailyCache[memDayKey]) {
        dayData = JSON.parse(JSON.stringify(_memDailyCache[memDayKey]));
      } else if (!firestoreFailed && !dayDocExists && !_oldDbQuotaExceeded) {
        try {
          const oldDayDoc = await getDoc(doc(oldDb, prefix ? `${prefix}dailyData` : "dailyData", date));
          if (oldDayDoc.exists() && Array.isArray(oldDayDoc.data().rooms)) {
            dayData = oldDayDoc.data().rooms;
            _memDailyCache[memDayKey] = JSON.parse(JSON.stringify(dayData));
            setDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", date), { rooms: dayData }).catch((err) => { console.warn("Non se puido copiar o día dende a base antiga:", err && err.message ? err.message : err); });
          }
        } catch (oldErr) {
          if (oldErr && (oldErr.code === 'resource-exhausted' || String(oldErr.message).includes('Quota'))) {
            _oldDbQuotaExceeded = true;
          }
        }
      }

      if (!dayData) dayData = [];
      if (!firestoreFailed) {
        rememberSnapshot(prefix, date, Array.isArray(dayData) ? dayData : []);
      }

      if (Array.isArray(dayData)) {
          dayData.forEach(r => {
              if (r.clientName && r.clientName.toLowerCase().includes('reserva ical')) {
                  r.clientName = 'Verifica e introduce o nome';
              }
          });
      }
      return { config, dayData, firestoreFailed };

    } catch(e) {
      const authMsg = String(e && e.message || '');
      if (authMsg.includes('Tes que entrar')) throw e;
      console.error("Erro en getInitialData:", e);
      return { config: { baseRooms: [], agencies: [] }, dayData: [], firestoreFailed: true };
    }
  },
  saveDayData: async (date, json, mode) => {
    const parsedRooms = JSON.parse(json);
    await writeDayRooms(date, parsedRooms, mode === 'replace');
    return true;
  },
  propagarReserva: async (inD, outD, bedIds, updatedRooms, checkInDateStr) => {
    const prefix = getTenantPrefix();
    const start = String(inD || '').slice(0, 10);
    const end = String(outD || '').slice(0, 10);
    let dates = [];
    if (start && end && end > start) dates = eachCalendarDate(start, addCalendarDays(end, -1));
    if (checkInDateStr) dates = dates.filter(d => d !== String(checkInDateStr).slice(0, 10));
    if (!dates.length) return true;

    await ensureAuth();
    const baseRooms = await loadBaseRooms(prefix);
    for (const dStr of dates) {
      await patchDayRooms(dStr, (rooms) => {
        ensureDaySkeleton(rooms, baseRooms);
        (updatedRooms || []).forEach(ur => {
          const copy = JSON.parse(JSON.stringify(ur));
          const idx = rooms.findIndex(r => r.id === copy.id);
          if (idx !== -1) rooms[idx] = copy;
          else rooms.push(copy);
        });
        return rooms;
      });
    }
    return true;
  },
  saveAppConfig: async (json) => {
    const data = JSON.parse(json);
    let calendarOnly = null;
    if (data.credentials && !data.credentials.pass) {
      calendarOnly = data.credentials.calendarId || '';
      delete data.credentials;
    }
    const prefix = getTenantPrefix();
    await ensureAuth();
    if (data.userEstablishments || data.agencies || data.empregados || data.credentials) {
      const updates = {};
      if (data.userEstablishments) updates.establishments = data.userEstablishments;
      if (data.agencies) updates.agencies = data.agencies;
      if (data.empregados) updates.empregados = data.empregados;
      if (data.credentials) updates.credentials = data.credentials;
      await setDoc(doc(db, 'config', 'main'), updates, { merge: true });
    }
    if (calendarOnly != null) {
      try {
        await updateDoc(doc(db, 'config', 'main'), { 'credentials.calendarId': calendarOnly });
      } catch (e) {}
    }
    await setDoc(doc(db, prefix ? prefix.replace(/\/$/, '') : 'config', prefix ? 'config/main' : 'main'), data);
    _memConfigCache = {};
    _memConfigTime = 0;
    return true;
  },
  forceUpdateIcalName: async (uid, checkIn, noches, clientName, phone, email, agency) => {
    const start = String(checkIn || '').slice(0, 10);
    const count = Number(noches) || 0;
    if (!start || count <= 0) throw new Error('Datas de reserva non válidas.');
    const dates = eachCalendarDate(start, addCalendarDays(start, count - 1));
    for (const date of dates) {
      await patchDayRooms(date, (dia) => {
        let modified = false;
        for (const room of dia) {
          if (room.icalUid === uid && (room.status === 'reserved' || room.status === 'occupied')) {
            if (clientName) room.clientName = clientName;
            if (phone) room.clientPhone = phone;
            if (email) room.clientEmail = email;
            if (agency) room.agency = agency;
            modified = true;
          }
        }
        return modified ? dia : false;
      });
    }
    return { success: true };
  },
  freeIcalReservation: async (uid, checkIn, noches, targetBaseId, oldClientName) => {
    const start = String(checkIn || '').slice(0, 10);
    const count = Number(noches) || 0;
    if (!start || count <= 0) throw new Error('Datas de reserva non válidas.');
    const dates = eachCalendarDate(start, addCalendarDays(start, count - 1));
    for (const date of dates) {
      await patchDayRooms(date, (dia) => {
        let modified = false;
        for (const room of dia) {
          const matchUid = uid && room.icalUid === uid;
          const matchFallback = targetBaseId && room.id === targetBaseId && (room.status === 'reserved' || room.status === 'occupied') && (!oldClientName || room.clientName === oldClientName);
          if (matchUid || matchFallback) {
            room.status = 'free';
            room.clientName = '';
            room.clientEmail = '';
            room.clientPhone = '';
            room.agency = '';
            room.price = room.type === 'bed' ? 15 : 0;
            room.paidAgency = 0;
            room.icalUid = '';
            room.groupId = '';
            modified = true;
          }
        }
        return modified ? dia : false;
      });
    }
    return { success: true };
  },
  autoAssignReservation: async (resObj) => {
    try {
      if (!googleAccessToken && !resObj.isIcal) return { error: true, message: 'NOT_LOGGED_IN_GOOGLE' };
      const prefix = getTenantPrefix();
      if (!resObj.checkIn || !resObj.noches || resObj.noches <= 0) {
        return { error: true, message: 'Datas de reserva non válidas.' };
      }
      const checkIn = String(resObj.checkIn).slice(0, 10);
      const dates = eachCalendarDate(checkIn, addCalendarDays(checkIn, Number(resObj.noches) - 1));
      if (!dates.length) return { error: true, message: 'Datas de reserva non válidas.' };
      const checkOut = addCalendarDays(checkIn, Number(resObj.noches));

      await ensureAuth();
      const baseRooms = await loadBaseRooms(prefix);
      let isAlbergue = resObj.roomInfo && resObj.roomInfo.toLowerCase().includes('albergue');
      let isHotel = resObj.establecimiento && resObj.establecimiento.toLowerCase().includes('hotel');
      if (!isAlbergue && !isHotel && resObj.roomInfo) {
        isAlbergue = resObj.roomInfo.toLowerCase().includes('cama');
      }
      const reqPersonas = resObj.personas || 1;
      const refs = dates.map(d => dayDocRef(prefix, d));

      const outcome = await runTransaction(db, async (tx) => {
        const snaps = [];
        for (const ref of refs) snaps.push(await tx.get(ref));
        const daysData = snaps.map(s => (s.exists() && Array.isArray(s.data().rooms)) ? JSON.parse(JSON.stringify(s.data().rooms)) : []);
        for (const dia of daysData) ensureDaySkeleton(dia, baseRooms);

        let assignedIds = [];
        if (resObj.targetBaseId) {
          const base = baseRooms.find(b => b.id === resObj.targetBaseId);
          if (base && base.type === 'hostel') {
            const freeBedIds = [];
            const allBedIds = daysData[0].filter(r => r.baseId === resObj.targetBaseId).map(r => r.id);
            for (const bid of allBedIds) {
              let isFree = true;
              for (const dia of daysData) {
                const r = dia.find(d => d.id === bid);
                if (!r || r.status !== 'free') { isFree = false; break; }
              }
              if (isFree) freeBedIds.push(bid);
            }
            if (freeBedIds.length < reqPersonas) {
              return { error: `Non hai ${reqPersonas} camas libres en albergue para estas datas.` };
            }
            assignedIds = freeBedIds.slice(0, reqPersonas);
          } else {
            let isFree = true;
            for (const dia of daysData) {
              const r = dia.find(d => d.id === resObj.targetBaseId);
              if (!r || r.status !== 'free') { isFree = false; break; }
            }
            if (!isFree) return { error: `Habitación ${resObj.targetBaseId} xa ocupada nesas datas.` };
            assignedIds = [resObj.targetBaseId];
          }
        } else if (isAlbergue || reqPersonas > 4) {
          const freeBedIds = [];
          const allBedIds = daysData[0].filter(r => r.type === 'bed').map(r => r.id);
          for (const bid of allBedIds) {
            let isFree = true;
            for (const dia of daysData) {
              const r = dia.find(d => d.id === bid);
              if (!r || r.status !== 'free') { isFree = false; break; }
            }
            if (isFree) freeBedIds.push(bid);
          }
          if (freeBedIds.length < reqPersonas) {
            return { error: `Non hai ${reqPersonas} camas libres en albergue para estas datas.` };
          }
          assignedIds = freeBedIds.slice(0, reqPersonas);
        } else {
          const freeRoomIds = [];
          const allRoomIds = daysData[0].filter(r => r.type !== 'bed' && r.type !== 'hostel').map(r => r.id);
          for (const rid of allRoomIds) {
            let isFree = true;
            for (const dia of daysData) {
              const r = dia.find(d => d.id === rid);
              if (!r || r.status !== 'free') { isFree = false; break; }
            }
            if (isFree) freeRoomIds.push(rid);
          }
          if (freeRoomIds.length === 0) {
            return { error: 'Non hai habitacións privadas libres para estas datas.' };
          }
          assignedIds = [freeRoomIds[0]];
        }

        const isMulti = assignedIds.length > 1;
        const commonGroupId = isMulti ? 'GRP-' + Date.now() : '';
        const pPerBed = (resObj.total || 0) / assignedIds.length;
        const agencyPerBed = (resObj.paidAgency || 0) / assignedIds.length;

        for (let i = 0; i < dates.length; i++) {
          const dia = daysData[i];
          assignedIds.forEach(aid => {
            const room = dia.find(d => d.id === aid);
            if (!room) return;
            room.status = 'occupied';
            room.clientName = resObj.clientName || 'Reserva Automática';
            room.clientEmail = resObj.clientEmail || '';
            room.clientPhone = resObj.clientPhone || '';
            room.checkIn = checkIn;
            room.checkOut = checkOut;
            room.guests = isMulti || room.type === 'bed' ? 1 : reqPersonas;
            room.agency = resObj.agency || '';
            room.icalUid = resObj.uid || '';
            room.price = pPerBed;
            room.paidAgency = agencyPerBed;
            if (isMulti) room.groupId = commonGroupId;
            if (!room.services) room.services = {};
            ['breakfast', 'dinner', 'picnic', 'halfBoard', 'fullBoard', 'mochilas', 'outros'].forEach(s => {
              if (!room.services[s]) room.services[s] = { qty: 0, price: 0 };
            });
            if (!room.services.laundry) room.services.laundry = { active: false, price: 0 };
          });
          tx.set(refs[i], { rooms: dia });
        }
        return { assignedIds, daysData };
      });

      if (outcome && outcome.error) return { error: true, message: outcome.error };
      dates.forEach((d, i) => storeDayCache(prefix, d, outcome.daysData[i]));
      return { success: true, assignedIds: outcome.assignedIds, dates };
    } catch (e) {
      if (e && e.message !== 'NOT_LOGGED_IN_GOOGLE' && (!e.message || (!e.message.includes('xa ocupada') && !e.message.includes('Non hai')))) console.error(e);
      throw e;
    }
  },
  autoCancelReservation: async (resObj) => {
    try {
      if (!googleAccessToken) return { error: true, message: 'NOT_LOGGED_IN_GOOGLE' };
      const prefix = getTenantPrefix();
      if (!resObj.checkIn || !resObj.noches) {
        return { error: true, message: 'Datas de reserva non válidas para cancelar.' };
      }
      const checkIn = String(resObj.checkIn).slice(0, 10);
      const dates = eachCalendarDate(checkIn, addCalendarDays(checkIn, Number(resObj.noches) - 1));
      if (!dates.length) return { error: true, message: 'Datas de reserva non válidas para cancelar.' };
      await ensureAuth();
      const refs = dates.map(d => dayDocRef(prefix, d));
      const outcome = await runTransaction(db, async (tx) => {
        const snaps = [];
        for (const ref of refs) snaps.push(await tx.get(ref));
        const daysData = snaps.map(s => (s.exists() && Array.isArray(s.data().rooms)) ? JSON.parse(JSON.stringify(s.data().rooms)) : []);
        let canceledCount = 0;
        const dirty = [];
        for (let i = 0; i < dates.length; i++) {
          let modified = false;
          daysData[i].forEach(r => {
            if (r.clientName && resObj.clientName && r.clientName.trim().toLowerCase() === resObj.clientName.trim().toLowerCase()) {
              r.status = 'free';
              r.clientName = '';
              r.clientEmail = '';
              r.checkIn = '';
              r.checkOut = '';
              r.agency = '';
              r.price = 0;
              r.paidAgency = 0;
              r.groupId = '';
              modified = true;
              canceledCount += 1;
            }
          });
          dirty.push(modified);
          if (modified) tx.set(refs[i], { rooms: daysData[i] });
        }
        if (canceledCount === 0) {
          return { error: 'Non se atoparon habitacións asociadas a este nome (' + resObj.clientName + ') nas datas indicadas.' };
        }
        return { canceledCount, daysData, dirty };
      });
      if (outcome && outcome.error) return { error: true, message: outcome.error };
      dates.forEach((d, i) => {
        if (outcome.dirty[i]) storeDayCache(prefix, d, outcome.daysData[i]);
      });
      return { success: true, canceledCount: outcome.canceledCount };
    } catch (e) {
      if (e && e.message !== 'NOT_LOGGED_IN_GOOGLE' && (!e.message || (!e.message.includes('xa ocupada') && !e.message.includes('Non hai')))) console.error(e);
      throw e;
    }
  },

  fetchPendingReservationEmails: async () => {

    try {
      if (!googleAccessToken) throw new Error("Acceso a Gmail denegado. Pecha a sesión e volve entrar premendo o botón azul de \"Iniciar sesión con Google\".");
      const queryStr = encodeURIComponent('-in:spam -in:trash (reserva OR reservas OR disponibilidad OR availability OR booking OR habitación OR room)');
      const searchRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${queryStr}&maxResults=30`, {
          headers: { Authorization: `Bearer ${googleAccessToken}` }
      });
      const searchData = await searchRes.json();
      if (searchData.error) throw new Error("Erro de permisos de Gmail: " + (searchData.error.message || "Acceso denegado."));
      if (!searchData.messages) return [];
      
      const emailPromises = searchData.messages.map(async (msg) => {
          const emailData = await firebaseBackend.readReservationEmail(msg.id);
          if (emailData) {
              const hasReply = await firebaseBackend.checkIfThreadHasHotelReply(emailData.threadId);
              if (!hasReply) {
                  const sender = (emailData.sender || "").toLowerCase();
                  if (!sender.includes('complexoxacobeo@gmail.com') && !sender.includes('no-reply') && !sender.includes('noreply')) {
                      return emailData;
                  }
              }
          }
          return null;
      });
      const results = await Promise.all(emailPromises);
      return results.filter(e => e !== null);
    } catch(e) {
      
      throw e;
    }
  },

  readReservationEmail: async (messageId) => {
      try {
          if (!googleAccessToken) return null;
          const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`, {
              headers: { Authorization: `Bearer ${googleAccessToken}` }
          });
          const msgData = await msgRes.json();
          if (msgData.error) return null;
          
          let subject = '';
          let sender = '';
          let dateStr = '';
          if (msgData.payload && msgData.payload.headers) {
              const subjHeader = msgData.payload.headers.find(h => h.name === 'Subject');
              if (subjHeader) subject = subjHeader.value;
              const senderHeader = msgData.payload.headers.find(h => h.name === 'From');
              if (senderHeader) sender = senderHeader.value;
              const dateHeader = msgData.payload.headers.find(h => h.name === 'Date');
              if (dateHeader) dateStr = dateHeader.value;
          }
          
          let rawBody = '';
          if (msgData.payload.parts) {
              const part = msgData.payload.parts.find(p => p.mimeType === 'text/plain');
              if (part && part.body && part.body.data) {
                  rawBody = part.body.data;
              } else if (msgData.payload.parts[0] && msgData.payload.parts[0].parts) {
                  const subPart = msgData.payload.parts[0].parts.find(p => p.mimeType === 'text/plain');
                  if (subPart && subPart.body && subPart.body.data) {
                      rawBody = subPart.body.data;
                  }
              }
          } else if (msgData.payload.body && msgData.payload.body.data) {
              rawBody = msgData.payload.body.data;
          }
          let textBody = '';
          if (rawBody) {
              textBody = decodeURIComponent(escape(atob(rawBody.replace(/-/g, '+').replace(/_/g, '/'))));
          }
          
          return {
              id: msgData.id,
              threadId: msgData.threadId,
              subject,
              sender,
              date: dateStr,
              body: textBody,
              snippet: msgData.snippet
          };
      } catch(e) {
          console.error("Error reading email", e);
          return null;
      }
  },

  checkIfThreadHasHotelReply: async (threadId) => {
      try {
          if (!googleAccessToken) return false;
          const threadRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}`, {
              headers: { Authorization: `Bearer ${googleAccessToken}` }
          });
          const threadData = await threadRes.json();
          if (!threadData.messages) return false;
          
          for (let i = 1; i < threadData.messages.length; i++) {
              const msg = threadData.messages[i];
              if (msg.payload && msg.payload.headers) {
                  const senderHeader = msg.payload.headers.find(h => h.name === 'From');
                  if (senderHeader && senderHeader.value.toLowerCase().includes('complexoxacobeo@gmail.com')) {
                      return true;
                  }
              }
          }
          return false;
      } catch(e) {
          console.error("Error checking thread", e);
          return false;
      }
  },
  
obterIncidencias: async () => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const q = query(collection(db, prefix + 'incidencias'), orderBy('timestamp', 'desc'));
      const snap = await getDocs(q);
      let res = [];
      snap.forEach(d => {
          let data = d.data();
          data.id = d.id;
          res.push(data);
      });
      return res;
    } catch(e) { console.error(e); return []; }
  },
  gardarIncidencia: async (obj) => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const now = new Date();
      await addDoc(collection(db, prefix + "incidencias"), {
          tipo: obj.tipo, aloxamento: obj.aloxamento, descricion: obj.descricion, 
          asignado: obj.asignado || "",
          dataLimite: obj.data || "",
          foto: obj.foto || "",
          rexistradaPor: obj.receptionist || "App",
          data: now.toLocaleString("gl-ES", { timeZone: "Europe/Madrid" }),
          estado: "Pendente",
          timestamp: now.getTime()
      });
      return true;
    } catch (e) {
      console.warn("Firestore gardarIncidencia aviso:", e?.message || e);
      return true;
    }
  },
  gardarIncidenciaOLD: async (tipo, aloxamento, descricion, receptionist) => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const now = new Date();
      await addDoc(collection(db, prefix + 'incidencias'), {
          tipo, aloxamento, descricion, 
          rexistradaPor: receptionist,
          data: now.toLocaleString('gl-ES', { timeZone: 'Europe/Madrid' }),
          estado: 'Pendente',
          timestamp: now.getTime()
      });
      return true;
    } catch(e) { console.error(e); return false; }
  },
  verificarIncidenciasActivas: async () => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const q = query(collection(db, prefix + 'incidencias'), where('estado', '==', 'Pendente'));
      const snap = await getDocs(q);
      return !snap.empty;
    } catch(e) { return false; }
  },
  marcarIncidenciaResolta: async (id, receptionist) => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      await updateDoc(doc(db, prefix + 'incidencias', id), {
          estado: 'Resolto',
          resoltaPor: receptionist,
          dataResolucion: new Date().toLocaleString('gl-ES', { timeZone: 'Europe/Madrid' })
      });
      return true;
    } catch(e) { console.error(e); return false; }
  },
  gardarVaucher: async (agency, tipo, pNum, clientName, qty, persoa) => {
    return true;
  },
  gardarPecheCaixa: async (caixa, date, receptionist) => {
    try {
      const prefix = getTenantPrefix();
      try {
        localStorage.setItem(`peche_caixa_${prefix}_${date}`, JSON.stringify({ caixa, receptionist, timestamp: Date.now() }));
      } catch(e) {}
      try {
        await ensureAuth();
        await setDoc(doc(db, prefix + 'pecheCaixa', date), { caixa, receptionist, timestamp: new Date().getTime() });
      } catch(fsErr) {
        console.warn("Firestore pecheCaixa aviso:", fsErr.message);
      }
      return true;
    } catch(e) { console.error(e); return true; }
  },
  obterDatosInformes: async (startDate, endDate) => {
    try {
      await ensureAuth();
      const prefix = getTenantPrefix();
      const colName = prefix ? `${prefix}dailyData` : "dailyData";
      const q = (startDate && endDate)
        ? query(collection(db, colName), where(documentId(), '>=', startDate), where(documentId(), '<=', endDate))
        : query(collection(db, colName));
      const snap = await getDocs(q);
      let res = [];
      snap.forEach(d => {
          const date = d.id;
          if (date >= startDate && date <= endDate) {
              const data = d.data();
              if (data.rooms) {
                  data.rooms.forEach(r => {
                      if (r.status !== 'free' && r.clientName) {
                          if (r.checkIn === date || !r.checkIn) {
                              let row = { ...r, dataRexistro: date };
                              res.push(row);
                          }
                      }
                  });
              }
          }
      });
      return res;
    } catch(e) { console.error(e); return []; }
  },
  signInWithGoogle,
  doGoogleLogin: () => signInWithGoogle({ mailbox: false }),
  connectGoogleMailbox: () => signInWithGoogle({ mailbox: true }),
  subscribePmsChat: (onMessagesUpdate) => {
    try {
      if (_chatUnsubscribe) {
        try { _chatUnsubscribe(); } catch (e) {}
        _chatUnsubscribe = null;
      }
      const chatDocRef = doc(db, "pmsChat", "global");
      _chatUnsubscribe = onSnapshot(chatDocRef, (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data() || {};
          const msgs = Array.isArray(data.messages) ? data.messages : [];
          _memChatMessages = msgs;
          if (typeof onMessagesUpdate === 'function') {
            onMessagesUpdate(msgs);
          }
        } else {
          _memChatMessages = [];
          if (typeof onMessagesUpdate === 'function') {
            onMessagesUpdate([]);
          }
        }
      }, (err) => {
        console.warn("Aviso no listener de chat PMS:", err?.message || err);
      });
      return _chatUnsubscribe;
    } catch (e) {
      console.warn("Erro ao subscribir ao chat PMS:", e);
      return null;
    }
  },
  sendPmsChatMessage: async (msgObj) => {
    try {
      await ensureAuth();
      const chatDocRef = doc(db, "pmsChat", "global");
      let currentMsgs = Array.isArray(_memChatMessages) ? [..._memChatMessages] : [];
      if (currentMsgs.length === 0) {
        try {
          const snap = await getDoc(chatDocRef);
          if (snap.exists() && Array.isArray(snap.data().messages)) {
            currentMsgs = [...snap.data().messages];
          }
        } catch (e) {}
      }
      const newMsg = {
        id: msgObj.id || ('msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
        text: String(msgObj.text || '').trim().slice(0, 600),
        sender: String(msgObj.sender || 'Recepción').trim().slice(0, 80),
        establishment: String(msgObj.establishment || 'Complexo Xacobeo').trim().slice(0, 80),
        timeStr: msgObj.timeStr || new Date().toLocaleTimeString('gl-ES', { hour: '2-digit', minute: '2-digit' }),
        timestamp: Date.now()
      };
      if (!newMsg.text) return { success: false };
      if (!currentMsgs.some(m => m.id === newMsg.id)) {
        currentMsgs.push(newMsg);
      }
      if (currentMsgs.length > 60) {
        currentMsgs = currentMsgs.slice(-60);
      }
      _memChatMessages = currentMsgs;
      await setDoc(chatDocRef, { messages: currentMsgs, updatedAt: Date.now() });
      return { success: true, message: newMsg };
    } catch (e) {
      console.warn("Erro enviando mensaxe ao chat PMS:", e);
      return { success: false, error: e?.message || String(e) };
    }
  },
  clearPmsChat: async () => {
    try {
      await ensureAuth();
      const chatDocRef = doc(db, "pmsChat", "global");
      _memChatMessages = [];
      await setDoc(chatDocRef, { messages: [], updatedAt: Date.now() });
      return { success: true };
    } catch (e) {
      console.warn("Erro limpando chat PMS:", e);
      return { success: false };
    }
  }
};

class GoogleScriptRun {
  constructor() {
    this._success = null;
    this._failure = null;
  }
  withSuccessHandler(cb) {
    this._success = cb;
    return this;
  }
  withFailureHandler(cb) {
    this._failure = cb;
    return this;
  }
  
  async doEmailLogin(email, password) {
    try {
      const user = await firebaseBackend.doEmailLogin(email, password);
      if (this._success) this._success(user);
    } catch(e) { 
        if (e.message !== "NOT_LOGGED_IN_GOOGLE") {
            console.error(e); 
        }
        if(this._failure) this._failure(e); 
    }
  }
  async doEmailRegister(email, password) {
    try {
      const user = await firebaseBackend.doEmailRegister(email, password);
      if (this._success) this._success(user);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async saveCredentials(newUser, newPass) {
    try {
      const res = await firebaseBackend.saveCredentials(newUser, newPass);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async propagarReserva(inD, outD, bedIds, updatedRooms, checkInDateStr) {
    try {
      const res = await firebaseBackend.propagarReserva(inD, outD, bedIds, updatedRooms, checkInDateStr);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
    return this;
  }
  async getInitialData(date) {
    try {
      const res = await firebaseBackend.getInitialData(date);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  getGoogleAccessToken() {
    return firebaseBackend.getGoogleAccessToken();
  }
  async saveDayData(date, json, mode) {
    try {
      const res = await firebaseBackend.saveDayData(date, json, mode);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async saveAppConfig(json) {
    try {
      const res = await firebaseBackend.saveAppConfig(json);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async verificarIncidenciasActivas() {
    try {
      const res = await firebaseBackend.verificarIncidenciasActivas();
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async gardarVaucher(agency, tipo, pNum, clientName, qty, persoa) {
    try {
      const res = await firebaseBackend.gardarVaucher(agency, tipo, pNum, clientName, qty, persoa);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async gardarPecheCaixa(caixa, date, receptionist) {
    try {
      const res = await firebaseBackend.gardarPecheCaixa(caixa, date, receptionist);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  
  
    async forceUpdateIcalName(uid, checkIn, noches, clientName, phone, email, agency) {
    return await firebaseBackend.forceUpdateIcalName(uid, checkIn, noches, clientName, phone, email, agency);
  }
  async freeIcalReservation(uid, checkIn, noches, targetBaseId, oldClientName) {
      const res = await firebaseBackend.freeIcalReservation(uid, checkIn, noches, targetBaseId, oldClientName);
      if (res && res.error) throw new Error(res.message);
      return res;
  }

  async autoAssignReservation(resObj) {
    try {
      const res = await firebaseBackend.autoAssignReservation(resObj);
      if (res && res.error) { if (this._failure) this._failure({ message: res.message }); return; }
      if (this._success) this._success(res);
    } catch(e) { 
      if (e && e.message !== "NOT_LOGGED_IN_GOOGLE" && (!e.message || (!e.message.includes("xa ocupada") && !e.message.includes("Non hai")))) console.error(e); 
      if(this._failure) this._failure(e); 
    }
  }
  async autoCancelReservation(resObj) {
    try {
      const res = await firebaseBackend.autoCancelReservation(resObj);
      if (res && res.error) { if (this._failure) this._failure({ message: res.message }); return; }
      if (this._success) this._success(res);
    } catch(e) { 
      if (e && e.message !== "NOT_LOGGED_IN_GOOGLE" && (!e.message || (!e.message.includes("xa ocupada") && !e.message.includes("Non hai")))) console.error(e); 
      if(this._failure) this._failure(e); 
    }
  }

  
  async fetchPendingReservationEmails() {
    if (this._success) {
       firebaseBackend.fetchPendingReservationEmails().then(this._success).catch(this._failure);
    } else {
       return firebaseBackend.fetchPendingReservationEmails();
    }
  }
  async readReservationEmail(msgId) {
    if (this._success) {
       firebaseBackend.readReservationEmail(msgId).then(this._success).catch(this._failure);
    } else {
       return firebaseBackend.readReservationEmail(msgId);
    }
  }
  async checkIfThreadHasHotelReply(threadId) {
    if (this._success) {
       firebaseBackend.checkIfThreadHasHotelReply(threadId).then(this._success).catch(this._failure);
    } else {
       return firebaseBackend.checkIfThreadHasHotelReply(threadId);
    }
  }

  async obterIncidencias() {
    try {
      const res = await firebaseBackend.obterIncidencias();
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async gardarIncidencia(obj) {
    try {
      const res = await firebaseBackend.gardarIncidencia(obj);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async marcarIncidenciaResolta(id, receptionist) {
    try {
      const res = await firebaseBackend.marcarIncidenciaResolta(id, receptionist);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async obterDatosInformes(startDate, endDate) {
    try {
      const res = await firebaseBackend.obterDatosInformes(startDate, endDate);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
  async marcarIncidenciaResolta(id, receptionist) {
    try {
      const res = await firebaseBackend.marcarIncidenciaResolta(id, receptionist);
      if (this._success) this._success(res);
    } catch(e) { console.error(e); if(this._failure) this._failure(e); }
  }
}

// Make it available globally
Object.defineProperty(window, 'google', {
  value: {
    get script() {
      return {
        get run() {
          return new GoogleScriptRun();
        }
      };
    }
  }
});

window.firebaseBackend = firebaseBackend;
window.credentialsMatch = credentialsMatch;
window.doGoogleLogin = () => signInWithGoogle({ mailbox: false });
window.connectGoogleMailbox = () => signInWithGoogle({ mailbox: true });
