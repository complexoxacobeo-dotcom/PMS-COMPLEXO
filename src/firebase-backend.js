import { initializeApp } from 'firebase/app';
import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, signInAnonymously } from 'firebase/auth';
import { getFirestore, doc, getDoc, setDoc, collection, getDocs, updateDoc, query, where, orderBy, addDoc, documentId, onSnapshot } from 'firebase/firestore';
import firebaseAppletConfig from '../firebase-applet-config.json';

const firebaseConfig = {
  ...firebaseAppletConfig,
  firestoreDatabaseId: firebaseAppletConfig.firestoreDatabaseId || "ai-studio-planningcomplexo-7f348efa-1b24-4897-9746-18d7a6eacd36"
};

let _memConfigCache = {};
let _memConfigTime = 0;
let _memDailyCache = {};
let _memChatMessages = [];
let _chatUnsubscribe = null;
let _oldDbQuotaExceeded = false;

const app = initializeApp(firebaseConfig);
const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const oldDb = getFirestore(app, "ai-studio-generated-7f348efa-1b24-4897-9746-18d7a6eacd36");
const auth = getAuth(app);
const provider = new GoogleAuthProvider();
provider.addScope('https://www.googleapis.com/auth/calendar.events');
provider.addScope('https://www.googleapis.com/auth/gmail.readonly');

let authResolved = false;
let googleAccessToken = null;
try {
  // Limpar todas as claves planing_day_* e cached_app_config* de localStorage
  // que encheron o límite de 5MB do navegador e provocaban datos antigos/borrados
  const keysToRemove = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (k.startsWith('planing_day_') || k.startsWith('cached_app_config'))) {
      keysToRemove.push(k);
    }
  }
  keysToRemove.forEach(k => {
    try { localStorage.removeItem(k); } catch(e) {}
  });
  if (!localStorage.getItem('creds_xacobeo_admin_v1')) {
    localStorage.setItem('cached_credentials', JSON.stringify({ user: 'xacobeo', pass: 'admin' }));
    localStorage.setItem('creds_xacobeo_admin_v1', '1');
  }
  localStorage.setItem('localMode', 'true');
  googleAccessToken = localStorage.getItem('google_access_token');
  if (googleAccessToken === 'null' || googleAccessToken === 'undefined' || googleAccessToken === '') googleAccessToken = null;
  const tokenTime = localStorage.getItem('google_access_token_time');
  if (tokenTime && (Date.now() - parseInt(tokenTime)) > 50 * 60 * 1000) {
      googleAccessToken = null;
  }
} catch(e) {}
let authPromise = new Promise((resolve) => {
  onAuthStateChanged(auth, (user) => {
    authResolved = true;
    resolve(user);
  });
});

const ensureAuth = async () => {
  if (!authResolved) {
    await authPromise;
  }
};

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
  } catch(e) {}
  if (estId !== 'default') {
    return `establishments/${estId}/`;
  }
  return '';
};

let localMode = true;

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
    try {
      const lowerEmail = (email || '').trim().toLowerCase();
      const inputUser = lowerEmail.replace(/@xacobeo\.com$/, '');
      const cleanPass = (password || '').trim();

      // 1. Check live config/main in Firestore first so password changes take effect immediately
      let config = null;
      try {
        const configDoc = await getDoc(doc(db, "config", "main"));
        config = configDoc.exists() ? configDoc.data() : null;
      } catch (dbErr) {
        console.warn("Could not fetch config/main for credentials check", dbErr);
      }

      if (config && config.credentials && config.credentials.user && config.credentials.pass) {
        const cfgUser = String(config.credentials.user).trim().toLowerCase().replace(/@xacobeo\.com$/, '');
        const cfgPass = String(config.credentials.pass).trim();
        if ((inputUser === cfgUser || lowerEmail === cfgUser) && (password === config.credentials.pass || cleanPass === cfgPass)) {
          try {
            localStorage.setItem('cached_credentials', JSON.stringify(config.credentials));
            localStorage.setItem('localMode', 'true');
          } catch (e) {}
          localMode = true;
          return { uid: 'local', email: email };
        }
      }

      // 2. Check cached credentials from localStorage
      try {
        const cachedCredsStr = localStorage.getItem('cached_credentials');
        if (cachedCredsStr) {
          const cachedCreds = JSON.parse(cachedCredsStr);
          if (cachedCreds && cachedCreds.user && cachedCreds.pass) {
            const cUser = String(cachedCreds.user).trim().toLowerCase().replace(/@xacobeo\.com$/, '');
            const cPass = String(cachedCreds.pass).trim();
            if ((inputUser === cUser || lowerEmail === cUser) && (password === cachedCreds.pass || cleanPass === cPass)) {
              localMode = true;
              return { uid: 'local', email: email };
            }
          }
        }
      } catch (cacheErr) {}

      // 3. Built-in fallback credentials (xacobeo / admin)
      if ((inputUser === 'xacobeo' && cleanPass === 'admin') ||
          (inputUser === 'admin' && cleanPass === 'admin') ||
          (lowerEmail === 'complexoxacobeo@gmail.com' && cleanPass === 'admin')) {
        localMode = true;
        try { localStorage.setItem('localMode', 'true'); } catch(e) {}
        return { uid: 'local', email: email };
      }

      throw new Error("Credenciais incorrectas");
    } catch(e) {
      throw e;
    }
  },
  saveCredentials: async (newUser, newPass) => {
    const cleanUser = String(newUser || 'xacobeo').trim();
    const cleanPass = String(newPass || 'admin').trim();
    const creds = { user: cleanUser, pass: cleanPass, calendarId: '' };
    try {
      localStorage.setItem('cached_credentials', JSON.stringify(creds));
    } catch(e) {}
    await ensureAuth();
    await Promise.all([
      setDoc(doc(db, "config", "main"), { credentials: creds }, { merge: true }),
      setDoc(doc(db, "establishments/est_1784370423693/config", "main"), { credentials: creds }, { merge: true }).catch(() => {})
    ]);
    _memConfigCache = {};
    _memConfigTime = 0;
    return { success: true, credentials: creds };
  },
  doEmailRegister: async (email, password) => {
    const cleanUser = String(email || 'xacobeo').trim().replace(/@xacobeo\.com$/i, '');
    const cleanPass = String(password || 'admin').trim();
    await firebaseBackend.saveCredentials(cleanUser, cleanPass);
    return { uid: 'local', email };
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

          rootConfig = rootConfigDoc.exists() ? rootConfigDoc.data() : {};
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
            if (rootConfig.credentials) {
              config.credentials = rootConfig.credentials;
            }
            if (config.credentials) {
              try {
                localStorage.setItem('cached_credentials', JSON.stringify(config.credentials));
              } catch (e) {}
            }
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
            credentials: { user: 'xacobeo', pass: 'admin' },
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
            setDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", date), { rooms: dayData }).catch(() => {});
          }
        } catch (oldErr) {
          if (oldErr && (oldErr.code === 'resource-exhausted' || String(oldErr.message).includes('Quota'))) {
            _oldDbQuotaExceeded = true;
          }
        }
      }

      if (!dayData) dayData = [];

      if (Array.isArray(dayData)) {
          dayData.forEach(r => {
              if (r.clientName && r.clientName.toLowerCase().includes('reserva ical')) {
                  r.clientName = 'Verifica e introduce o nome';
              }
          });
      }
      return { config, dayData, firestoreFailed };

    } catch(e) {
      console.error("Erro en getInitialData:", e);
      return { config: { baseRooms: [], agencies: [] }, dayData: [], firestoreFailed: true };
    }
  },
  saveDayData: async (date, json) => {
    try {
      const prefix = getTenantPrefix();
      const parsedRooms = JSON.parse(json);
      _memDailyCache[`${prefix}|${date}`] = parsedRooms;

      try {
        await ensureAuth();
        await setDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", date), { rooms: parsedRooms });
      } catch(fsErr) {
        console.warn("Firestore setDoc aviso:", fsErr.message);
      }
      return true;
    } catch(e) {
      console.warn("saveDayData aviso:", e);
      return true;
    }
  },
  propagarReserva: async (inD, outD, bedIds, updatedRooms, checkInDateStr) => {
    try {
      const prefix = getTenantPrefix();
      const startDate = new Date(inD);
      const endDate = new Date(outD);
      
      let curr = new Date(startDate);
      curr.setHours(12,0,0,0);
      let end = new Date(endDate);
      end.setHours(12,0,0,0);
      
      const dates = [];
      while (curr < end) {
        dates.push(curr.toISOString().split('T')[0]);
        curr.setDate(curr.getDate() + 1);
      }

      await ensureAuth();
      const cacheKey = `|${prefix}`;
      let baseRooms = (_memConfigCache[cacheKey] && _memConfigCache[cacheKey].config && _memConfigCache[cacheKey].config.baseRooms) || [];
      if (baseRooms.length === 0) {
        try {
          const cfgDoc = await getDoc(doc(db, prefix ? prefix.replace(/\/$/, '') : "config", prefix ? "config/main" : "main"));
          if (cfgDoc.exists()) baseRooms = cfgDoc.data().baseRooms || [];
        } catch(e) {}
      }

      for (const dStr of dates) {
        // Se dStr xa é checkInDateStr e xa foi gardado por saveDayData en memoria, non sobrescribir o día completo con datos parciais
        if (checkInDateStr && dStr === checkInDateStr && _memDailyCache[`${prefix}|${dStr}`] && _memDailyCache[`${prefix}|${dStr}`].length > 0) {
          continue;
        }

        let rooms = [];
        try {
          const dayRef = doc(db, prefix ? `${prefix}dailyData` : "dailyData", dStr);
          const dayDoc = await getDoc(dayRef);
          if (dayDoc.exists() && Array.isArray(dayDoc.data().rooms)) {
            rooms = dayDoc.data().rooms;
          }
        } catch(e) {
          if (_memDailyCache[`${prefix}|${dStr}`]) {
            rooms = JSON.parse(JSON.stringify(_memDailyCache[`${prefix}|${dStr}`]));
          }
        }

        // Garantir estrutura completa de baseRooms se o día era novo ou incompleto
        baseRooms.forEach(base => {
          if (base.type === 'hostel') {
            for (let j = 1; j <= (base.totalBeds || 16); j++) {
              let literaNum = Math.ceil(j / 2);
              let isTop = (j % 2 === 0);
              let bedCode = `${literaNum}${isTop ? 'A' : 'B'}`;
              let bedObjId = `${base.id}_${bedCode}`;
              if (!rooms.find(d => d.id === bedObjId)) {
                rooms.push({
                  id: bedObjId, baseId: base.id, number: base.number, bedId: bedCode, roomName: base.roomName, type: 'bed', bedCode: bedCode, status: 'free', price: base.bedPrice || 15,
                  clientName: '', guests: 1, agency: '', checkIn: '', checkOut: '', paidCash: 0, paidCard: 0, paidAgency: 0, paidTransfer: 0, accountSettled: false, observations: '', cleaningStatus: 'clean', groupId: '',
                  services: { breakfast: {qty:0, price:0}, dinner: {qty:0, price:0}, picnic: {qty:0, price:0}, halfBoard: {qty:0, price:0}, fullBoard: {qty:0, price:0}, laundry: {active:false, price:0}, mochilas: {qty:0, price:0}, outros: {qty:0, price:0}, parking: false, taxi: false }
                });
              }
            }
          } else {
            if (!rooms.find(d => d.id === base.id)) {
              rooms.push({
                id: base.id, baseId: base.id, number: base.number, roomName: base.roomName, type: base.type, status: 'free', price: 0,
                clientName: '', guests: 1, agency: '', checkIn: '', checkOut: '', paidCash: 0, paidCard: 0, paidAgency: 0, paidTransfer: 0, accountSettled: false, observations: '', cleaningStatus: 'clean', groupId: '',
                services: { breakfast: {qty:0, price:0}, dinner: {qty:0, price:0}, picnic: {qty:0, price:0}, halfBoard: {qty:0, price:0}, fullBoard: {qty:0, price:0}, laundry: {active:false, price:0}, mochilas: {qty:0, price:0}, outros: {qty:0, price:0}, parking: false, taxi: false },
                features: base.features || [], bedConfig: base.bedConfig, zoneColor: base.zoneColor
              });
            }
          }
        });

        updatedRooms.forEach(ur => {
          const idx = rooms.findIndex(r => r.id === ur.id);
          if (idx !== -1) {
            rooms[idx] = JSON.parse(JSON.stringify(ur));
          } else {
            rooms.push(JSON.parse(JSON.stringify(ur)));
          }
        });

        _memDailyCache[`${prefix}|${dStr}`] = rooms;

        try {
          const dayRef = doc(db, prefix ? `${prefix}dailyData` : "dailyData", dStr);
          await setDoc(dayRef, { rooms: rooms });
        } catch(fsErr) {
          console.warn("Firestore propagarReserva aviso para data " + dStr + ":", fsErr.message);
        }
      }
      return true;
    } catch(e) {
      console.warn("propagarReserva aviso:", e);
      return true;
    }
  },
  saveAppConfig: async (json) => {
    try {
      const data = JSON.parse(json);
      const prefix = getTenantPrefix();
      try {
        if (data.credentials) {
          localStorage.setItem('cached_credentials', JSON.stringify(data.credentials));
        }
      } catch (e) {}

      try {
        await ensureAuth();
        if (data.userEstablishments || data.agencies || data.credentials) {
          const updates = {};
          if (data.userEstablishments) updates.establishments = data.userEstablishments;
          if (data.agencies) updates.agencies = data.agencies;
          if (data.empregados) updates.empregados = data.empregados;
          if (data.credentials) updates.credentials = data.credentials;
          await setDoc(doc(db, "config", "main"), updates, { merge: true });
        }

        await setDoc(doc(db, prefix ? prefix.replace(/\/$/, '') : "config", prefix ? "config/main" : "main"), data);
        _memConfigCache = {};
        _memConfigTime = 0;
      } catch(fsErr) {
        console.warn("Firestore saveAppConfig aviso:", fsErr.message);
      }
      return true;
    } catch(e) {
      console.warn("saveAppConfig aviso:", e);
      return true;
    }
  },
  
  
    forceUpdateIcalName: async (uid, checkIn, noches, clientName, phone, email, agency) => {
    try {
        const prefix = getTenantPrefix();
        const dates = [];
        const startDate = new Date(checkIn);
        for (let i = 0; i < noches; i++) {
            let d = new Date(startDate);
            d.setDate(d.getDate() + i);
            dates.push(d.toISOString().split('T')[0]);
        }
        for (const date of dates) {
            let dia = _memDailyCache[`${prefix}|${date}`] ? JSON.parse(JSON.stringify(_memDailyCache[`${prefix}|${date}`])) : [];

            try {
              await ensureAuth();
              const dayRef = doc(db, prefix ? `${prefix}dailyData` : "dailyData", date);
              const dayDoc = await getDoc(dayRef);
              if (dayDoc.exists()) dia = dayDoc.data().rooms || dia;
            } catch(e) {}

            if (dia && dia.length > 0) {
                let modified = false;
                for (let i = 0; i < dia.length; i++) {
                    let room = dia[i];
                    if (room.icalUid === uid && (room.status === 'reserved' || room.status === 'occupied')) {
                        if (clientName) room.clientName = clientName;
                        if (phone) room.clientPhone = phone;
                        if (email) room.clientEmail = email;
                        if (agency) room.agency = agency;
                        modified = true;
                    }
                }
                if (modified) {
                    _memDailyCache[`${prefix}|${date}`] = dia;
                    try {
                        await ensureAuth();
                        const dayRef = doc(db, prefix ? `${prefix}dailyData` : "dailyData", date);
                        await setDoc(dayRef, { rooms: dia });
                    } catch(fsErr) {
                        console.warn("Firestore forceUpdateIcalName aviso:", fsErr.message);
                    }
                }
            }
        }
        return { success: true };
    } catch (e) {
        console.warn("forceUpdateIcalName aviso:", e);
        return { success: true };
    }
  },
  freeIcalReservation: async (uid, checkIn, noches, targetBaseId, oldClientName) => {
    try {
      const prefix = getTenantPrefix();
      const dates = [];
      const startDate = new Date(checkIn);
      for (let i = 0; i < noches; i++) {
          let d = new Date(startDate);
          d.setDate(d.getDate() + i);
          dates.push(d.toISOString().split('T')[0]);
      }
      for (const date of dates) {
          let dia = _memDailyCache[`${prefix}|${date}`] ? JSON.parse(JSON.stringify(_memDailyCache[`${prefix}|${date}`])) : [];

          try {
            await ensureAuth();
            const dayRef = doc(db, prefix ? `${prefix}dailyData` : "dailyData", date);
            const dayDoc = await getDoc(dayRef);
            if (dayDoc.exists()) dia = dayDoc.data().rooms || dia;
          } catch(e) {}

          if (dia && dia.length > 0) {
              let modified = false;
              for (let i = 0; i < dia.length; i++) {
                  let room = dia[i];
                  
                  let matchUid = (uid && room.icalUid === uid);
                  let matchFallback = (targetBaseId && room.id === targetBaseId && (room.status === 'reserved' || room.status === 'occupied') && (!oldClientName || room.clientName === oldClientName));
                  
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
              if (modified) {
                  _memDailyCache[`${prefix}|${date}`] = dia;
                  try {
                      await ensureAuth();
                      const dayRef = doc(db, prefix ? `${prefix}dailyData` : "dailyData", date);
                      await setDoc(dayRef, { rooms: dia });
                  } catch(fsErr) {
                      console.warn("Firestore freeIcalReservation aviso:", fsErr.message);
                  }
              }
          }
      }
      return { success: true };
    } catch (e) {
      console.warn("freeIcalReservation aviso:", e);
      return { success: true };
    }
  },

  autoAssignReservation: async (resObj) => {
    try {
      if (!googleAccessToken && !resObj.isIcal) return { error: true, message: "NOT_LOGGED_IN_GOOGLE" };
      const prefix = getTenantPrefix();

      if (!resObj.checkIn || !resObj.noches || resObj.noches <= 0) {
          return { error: true, message: "Datas de reserva non válidas." };
      }

      const inD = new Date(resObj.checkIn);
      const outD = new Date(resObj.checkIn);
      outD.setDate(outD.getDate() + resObj.noches);

      const configDoc = await getDoc(doc(db, prefix ? prefix.replace(/\/$/, '') : "config", prefix ? "config/main" : "main"));
      const config = configDoc.exists() ? configDoc.data() : { baseRooms: [] };
      const baseRooms = config.baseRooms || [];

      let isAlbergue = resObj.roomInfo && resObj.roomInfo.toLowerCase().includes('albergue');
      let isHotel = resObj.establecimiento && resObj.establecimiento.toLowerCase().includes('hotel');
      if (!isAlbergue && !isHotel && resObj.roomInfo) {
          isAlbergue = resObj.roomInfo.toLowerCase().includes('cama');
      }

      let reqPersonas = resObj.personas || 1;

      let curr = new Date(inD);
      curr.setHours(12,0,0,0);
      let end = new Date(outD);
      end.setHours(12,0,0,0);
      const dates = [];
      while (curr < end) {
        dates.push(curr.toISOString().split('T')[0]);
        curr.setDate(curr.getDate() + 1);
      }

      const dayDocs = [];
      for (let i = 0; i < dates.length; i += 30) {
          const chunk = dates.slice(i, i + 30);
          const docs = await Promise.all(chunk.map(d => getDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", d))));
          dayDocs.push(...docs);
      }
      let daysData = dayDocs.map(d => d.exists() ? d.data().rooms : []);
      
      for (let i = 0; i < daysData.length; i++) {
         let dia = daysData[i];
         baseRooms.forEach(base => {
             if (base.type === 'hostel') {
                 for (let j = 1; j <= (base.totalBeds || 16); j++) {
                     let literaNum = Math.ceil(j / 2);
                     let isTop = (j % 2 === 0);
                     let bedCode = `${literaNum}${isTop ? 'A' : 'B'}`;
                     let bedObjId = `${base.id}_${bedCode}`;
                     if (!dia.find(d => d.id === bedObjId)) {
                         dia.push({
                             
                                 id: bedObjId, baseId: base.id, number: base.number, bedId: bedCode, roomName: base.roomName, type: 'bed', bedCode: bedCode, status: 'free', price: base.bedPrice || 15,
                                 clientName: '', guests: 1, agency: '', checkIn: '', checkOut: '', paidCash: 0, paidCard: 0, paidAgency: 0, paidTransfer: 0, accountSettled: false, observations: '', cleaningStatus: 'clean', groupId: '',
                                 services: { breakfast: {qty:0, price:0}, dinner: {qty:0, price:0}, picnic: {qty:0, price:0}, halfBoard: {qty:0, price:0}, fullBoard: {qty:0, price:0}, laundry: {active:false, price:0}, mochilas: {qty:0, price:0}, outros: {qty:0, price:0}, parking: false, taxi: false }

                         });
                     }
                 }
             } else {
                 if (!dia.find(d => d.id === base.id)) {
                     dia.push({
                         
                                 id: base.id, baseId: base.id, number: base.number, roomName: base.roomName, type: base.type, status: 'free', price: 0,
                                 clientName: '', guests: 1, agency: '', checkIn: '', checkOut: '', paidCash: 0, paidCard: 0, paidAgency: 0, paidTransfer: 0, accountSettled: false, observations: '', cleaningStatus: 'clean', groupId: '',
                                 services: { breakfast: {qty:0, price:0}, dinner: {qty:0, price:0}, picnic: {qty:0, price:0}, halfBoard: {qty:0, price:0}, fullBoard: {qty:0, price:0}, laundry: {active:false, price:0}, mochilas: {qty:0, price:0}, outros: {qty:0, price:0}, parking: false, taxi: false },
                                 features: base.features || [], bedConfig: base.bedConfig, zoneColor: base.zoneColor

                     });
                 }
             }
         });
      }

      let assignedIds = [];

      if (resObj.targetBaseId) {
          // It's a specific room/hostel assignment from iCal
          let base = baseRooms.find(b => b.id === resObj.targetBaseId);
          if (base && base.type === 'hostel') {
              let freeBedIds = [];
              let allBedIds = daysData[0].filter(r => r.baseId === resObj.targetBaseId).map(r => r.id);
              for (const bid of allBedIds) {
                  let isFree = true;
                  for (const dia of daysData) {
                      let r = dia.find(d => d.id === bid);
                      if (!r || r.status !== 'free') { isFree = false; break; }
                  }
                  if (isFree) freeBedIds.push(bid);
              }
              if (freeBedIds.length < reqPersonas) {
                  return { error: true, message: `Non hai ${reqPersonas} camas libres en albergue para estas datas.` };
              }
              assignedIds = freeBedIds.slice(0, reqPersonas);
          } else {
              let isFree = true;
              for (const dia of daysData) {
                  let r = dia.find(d => d.id === resObj.targetBaseId);
                  if (!r || r.status !== 'free') { isFree = false; break; }
              }
              if (isFree) {
                  assignedIds = [resObj.targetBaseId];
              } else {
                  return { error: true, message: `Habitación ${resObj.targetBaseId} xa ocupada nesas datas.` };
              }
          }
      } else if (isAlbergue || reqPersonas > 4) {
          let freeBedIds = [];
          let allBedIds = daysData[0].filter(r => r.type === 'bed').map(r => r.id);
          for (const bid of allBedIds) {
              let isFree = true;
              for (const dia of daysData) {
                  let r = dia.find(d => d.id === bid);
                  if (!r || r.status !== 'free') { isFree = false; break; }
              }
              if (isFree) {
                  freeBedIds.push(bid);
              }
          }
          if (freeBedIds.length < reqPersonas) {
              return { error: true, message: `Non hai ${reqPersonas} camas libres en albergue para estas datas.` };
          }
          assignedIds = freeBedIds.slice(0, reqPersonas);
      } else {
          let freeRoomIds = [];
          let allRoomIds = daysData[0].filter(r => r.type !== 'bed' && r.type !== 'hostel').map(r => r.id);
          for (const rid of allRoomIds) {
              let isFree = true;
              for (const dia of daysData) {
                  let r = dia.find(d => d.id === rid);
                  if (!r || r.status !== 'free') { isFree = false; break; }
              }
              if (isFree) {
                  freeRoomIds.push(rid);
              }
          }
          if (freeRoomIds.length === 0) {
              return { error: true, message: `Non hai habitacións privadas libres para estas datas.` };
          }
          assignedIds = [freeRoomIds[0]];
      }

      let isMulti = assignedIds.length > 1;
      let commonGroupId = isMulti ? 'GRP-' + Date.now() : '';
      let pPerBed = (resObj.total || 0) / assignedIds.length;
      let agencyPerBed = (resObj.paidAgency || 0) / assignedIds.length;

      for (let i = 0; i < dates.length; i++) {
          let dia = daysData[i];
          assignedIds.forEach(aid => {
              let room = dia.find(d => d.id === aid);
              if (room) {
                  room.status = 'occupied';
                  room.clientName = resObj.clientName || 'Reserva Automática';
                  room.clientEmail = resObj.clientEmail || '';
                  room.clientPhone = resObj.clientPhone || '';
                  room.checkIn = resObj.checkIn;
                  room.checkOut = outD.toISOString().split('T')[0];
                  room.guests = isMulti || room.type === 'bed' ? 1 : reqPersonas;
                  room.agency = resObj.agency || '';
                  room.icalUid = resObj.uid || '';
                  room.price = pPerBed;
                  room.paidAgency = agencyPerBed;
                  if (isMulti) room.groupId = commonGroupId;
                  
                  if (!room.services) room.services = {};
                  ['breakfast', 'dinner', 'picnic', 'halfBoard', 'fullBoard', 'mochilas', 'outros'].forEach(s => {
                      if (!room.services[s]) room.services[s] = {qty:0, price:0};
                  });
                  if (!room.services.laundry) room.services.laundry = {active:false, price:0};
              }
          });
          _memDailyCache[`${prefix}|${dates[i]}`] = dia;
          try {
              await setDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", dates[i]), { rooms: dia });
          } catch(fsErr) {
              console.warn("Firestore autoAssign setDoc aviso:", fsErr.message);
          }
      }

      

      return { success: true, assignedIds, dates };
    } catch(e) { if (e && e.message !== "NOT_LOGGED_IN_GOOGLE" && (!e.message || (!e.message.includes("xa ocupada") && !e.message.includes("Non hai")))) console.error(e); throw e; }
  },

  autoCancelReservation: async (resObj) => {
      try {
        if (!googleAccessToken) return { error: true, message: "NOT_LOGGED_IN_GOOGLE" };
        const prefix = getTenantPrefix();

        if (!resObj.checkIn || !resObj.noches) {
             return { error: true, message: "Datas de reserva non válidas para cancelar." };
        }

        const inD = new Date(resObj.checkIn);
        const outD = new Date(resObj.checkIn);
        outD.setDate(outD.getDate() + resObj.noches);

        let curr = new Date(inD);
        curr.setHours(12,0,0,0);
        let end = new Date(outD);
        end.setHours(12,0,0,0);
        const dates = [];
        while (curr < end) {
            dates.push(curr.toISOString().split('T')[0]);
            curr.setDate(curr.getDate() + 1);
        }

        const dayDocs = await Promise.all(dates.map(d => getDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", d))));
        let daysData = dayDocs.map(d => d.exists() ? d.data().rooms : []);

        let canceledCount = 0;

        for (let i = 0; i < dates.length; i++) {
            let dia = daysData[i];
            let modified = false;
            dia.forEach(r => {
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
                    canceledCount++;
                }
            });
            if (modified) {
                _memDailyCache[`${prefix}|${dates[i]}`] = dia;
                try {
                    await setDoc(doc(db, prefix ? `${prefix}dailyData` : "dailyData", dates[i]), { rooms: dia });
                } catch(fsErr) {
                    console.warn("Firestore autoCancel setDoc aviso:", fsErr.message);
                }
            }
        }

        if (canceledCount === 0) {
            return { error: true, message: "Non se atoparon habitacións asociadas a este nome ("+resObj.clientName+") nas datas indicadas." };
        }

        

        return { success: true, canceledCount };
      } catch(e) { if (e && e.message !== "NOT_LOGGED_IN_GOOGLE" && (!e.message || (!e.message.includes("xa ocupada") && !e.message.includes("Non hai")))) console.error(e); throw e; }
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
  doGoogleLogin: async () => {
    try {
      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (credential) {
        googleAccessToken = credential.accessToken;
        try {
          localStorage.setItem('google_access_token', googleAccessToken);
          localStorage.setItem('google_access_token_time', Date.now().toString());
        } catch(e) {}
      }
      return result.user;
    } catch (e) {
      if (e && e.code !== 'auth/cancelled-popup-request' && e.code !== 'auth/popup-blocked') {
        console.error(e);
      }
      throw e;
    }
  },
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
  async saveDayData(date, json) {
    try {
      const res = await firebaseBackend.saveDayData(date, json);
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
window.doGoogleLogin = firebaseBackend.doGoogleLogin;
