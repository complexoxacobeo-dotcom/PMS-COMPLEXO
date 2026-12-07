// Mestura de habitacións dun día sen cambiar a forma gardada:
// dailyData/{data} = { rooms: [ { id, bedId, number, clientName, ... } ] }
//
// Tres copias:
//   base     = o que este navegador cargou
//   incoming = o que quere gardar
//   server   = o que hai agora en Firestore
// Se este navegador non tocou unha habitación, queda a versión do servidor
// (a outra recepción ou a sincronización iCal).

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

export function roomId(room) {
  return room && room.id != null ? String(room.id) : '';
}

export function isBlankBooking(room) {
  if (!room) return true;
  const name = String(room.clientName || '').trim();
  const status = room.status || 'free';
  return name === '' && (status === 'free' || status === '');
}

export function mergeDayRooms(serverRooms, incomingRooms, baseRooms) {
  const server = Array.isArray(serverRooms) ? serverRooms : [];
  const incoming = Array.isArray(incomingRooms) ? incomingRooms : [];
  const base = Array.isArray(baseRooms) ? baseRooms : null;

  const baseById = new Map();
  if (base) {
    for (const room of base) {
      const id = roomId(room);
      if (id) baseById.set(id, stableStringify(room));
    }
  }

  const incomingById = new Map();
  for (const room of incoming) {
    const id = roomId(room);
    if (id) incomingById.set(id, room);
  }

  const seen = new Set();
  const out = [];

  for (const serverRoom of server) {
    const id = roomId(serverRoom);
    if (!id) {
      out.push(serverRoom);
      continue;
    }
    seen.add(id);
    const inc = incomingById.get(id);
    if (!inc) {
      out.push(serverRoom);
      continue;
    }
    const baseValue = base ? baseById.get(id) : undefined;
    if (base && baseValue !== undefined && stableStringify(inc) === baseValue) {
      out.push(serverRoom);
      continue;
    }
    // Cama baleira xerada en local que o servidor xa ten ocupada: non a pisar.
    if ((baseValue === undefined) && isBlankBooking(inc) && !isBlankBooking(serverRoom)) {
      out.push(serverRoom);
      continue;
    }
    out.push(inc);
  }

  for (const [id, inc] of incomingById) {
    if (!seen.has(id)) out.push(inc);
  }

  return out;
}
