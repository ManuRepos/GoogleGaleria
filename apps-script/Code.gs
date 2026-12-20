/**
 * Galería de fotos · servidor en Google Apps Script (v26.2)
 *
 * Trabaja en tu Google Drive con esta estructura:
 *   Mi unidad/Fotos/<Álbum>/<Álbum> AAAA-MM.zip      → todas las fotos de ese mes en un solo archivo
 *                                                     (si pasa de ~40 MB sigue en "<Álbum> AAAA-MM (2).zip")
 *   Mi unidad/Fotos/<Álbum>/galeria.json             → registros, notas, fechas
 *   Mi unidad/Fotos/<Álbum>/_miniaturas/AAAA-MM.json → vistas previas chicas
 *   Mi unidad/Fotos/<Álbum>/_papelera/               → lo que borrás desde la galería
 *   Mi unidad/Fotos/<Álbum>/videos/<video>.mp4       → los videos, sueltos (uno por archivo, se suben en pedazos)
 *
 * Uso con el enlace del script: Implementar → Aplicación web → Ejecutar como "Yo" · Acceso "Solo yo".
 *
 * Uso como app instalada (PWA) o con el HTML suelto: poné una CLAVE larga acá abajo y creá OTRA
 * implementación con acceso "Cualquier usuario". En la galería: ⚙ Ajustes → URL de esa implementación + clave.
 * Con CLAVE puesta, todo pedido (también desde el enlace) tiene que traer la clave correcta.
 */

const CARPETA_RAIZ = 'Fotos';   // carpeta dentro de "Mi unidad"
const CLAVE = '';               // vacío = solo desde el enlace "Solo yo". Para la app: una clave larga, ej. 'una-clave-larga-que-inventes-vos'

const LIMITE_ZIP = 40 * 1024 * 1024;   // Apps Script no maneja bien archivos más grandes
const FOTOS_API = 'https://photospicker.googleapis.com/v1';
const ARCH_JSON = 'galeria.json';

// Muestra la galería (archivo HTML "index" de este proyecto).
function doGet() {
  const t = HtmlService.createTemplateFromFile('index');
  t.urlScript = ScriptApp.getService().getUrl();
  return t.evaluate()
    .setTitle('Galería')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// Llamadas desde la galería abierta desde el enlace (google.script.run): ya entraste con tu cuenta.
function api(req) {
  try {
    req = req || {};
    if (CLAVE && req.clave !== CLAVE) return { ok: false, error: 'Clave incorrecta: escribila en ⚙ Ajustes' };
    return manejar_(req);
  }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
}

// Llamadas desde el HTML suelto (fetch): exigen CLAVE.
function doPost(e) {
  let r;
  try {
    const req = JSON.parse(e.postData.contents);
    if (!CLAVE) r = { ok: false, error: 'Para usar el HTML suelto poné una CLAVE en Code.gs (o abrí la galería desde el enlace del script).' };
    else if (req.clave !== CLAVE) r = { ok: false, error: 'Clave incorrecta' };
    else r = manejar_(req);
  } catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
  return ContentService.createTextOutput(JSON.stringify(r)).setMimeType(ContentService.MimeType.JSON);
}

function manejar_(req) {
  const raiz = carpetaRaiz_();
  switch (req.accion) {
    case 'ping':
      return { ok: true, raiz: raiz.getName(), url: raiz.getUrl() };

    // Todos los álbumes (carpetas de Fotos que tienen galeria.json)
    case 'leer': {
      const albumes = [], carpetas = [];
      const it = raiz.getFolders();
      while (it.hasNext()) {
        const c = it.next();
        if (c.isTrashed()) continue;
        carpetas.push(c.getName());
        const f = ultimo_(c, ARCH_JSON);
        if (!f) continue;
        try { albumes.push({ carpeta: c.getName(), datos: JSON.parse(f.getBlob().getDataAsString('UTF-8')), archivos: listar_(c, '') }); } catch (e) {}
      }
      return { ok: true, raiz: raiz.getName(), albumes: albumes, carpetas: carpetas };
    }

    // Empezar de cero: la carpeta del álbum va a la papelera de Drive y queda una nueva con el registro vacío
    case 'reiniciarAlbum': {
      const lock = LockService.getScriptLock(); lock.waitLock(30000);
      try {
        const nombre = limpiar_(req.carpeta);
        const it = raiz.getFoldersByName(nombre);
        while (it.hasNext()) { const f = it.next(); if (!f.isTrashed()) f.setTrashed(true); }
        raiz.createFolder(nombre).createFile(Utilities.newBlob(JSON.stringify(req.datos), 'application/json', ARCH_JSON));
        return { ok: true };
      } finally { lock.releaseLock(); }
    }

    // Guarda el registro del álbum. La versión anterior queda en la papelera de Drive (30 días).
    case 'guardar': {
      const lock = LockService.getScriptLock();
      lock.waitLock(30000);
      try {
        const c = sub_(raiz, limpiar_(req.carpeta));
        const viejos = archivos_(c, ARCH_JSON);
        c.createFile(Utilities.newBlob(JSON.stringify(req.datos), 'application/json', ARCH_JSON));
        viejos.forEach(function (f) { f.setTrashed(true); });
      } finally { lock.releaseLock(); }
      return { ok: true };
    }

    case 'subirArchivo': {
      const d = destino_(raiz, req.carpeta, req.ruta);
      const ya = archivos_(d.carpeta, d.nombre)[0];
      if (ya) return { ok: true, fileId: ya.getId(), existia: true };
      const blob = Utilities.newBlob(Utilities.base64Decode(req.base64), req.mime || 'image/jpeg', d.nombre);
      return { ok: true, fileId: d.carpeta.createFile(blob).getId() };
    }

    case 'bajarArchivo': {
      const f = buscar_(raiz, req.carpeta, req.ruta);
      if (!f) return { ok: false, error: 'No encontré ' + req.carpeta + '/' + req.ruta + ' en tu Drive' };
      return { ok: true, mime: f.getMimeType(), base64: Utilities.base64Encode(f.getBlob().getBytes()) };
    }

    case 'bajarMinis': {
      const out = {};
      const cm = raiz.getFoldersByName(limpiar_(req.carpeta)).hasNext() ? sub_(sub_(raiz, limpiar_(req.carpeta)), '_miniaturas') : null;
      (req.meses || []).forEach(function (mes) {
        const f = cm && ultimo_(cm, limpiar_(mes) + '.json');
        if (f) { try { const d = JSON.parse(f.getBlob().getDataAsString('UTF-8')); Object.keys(d).forEach(function (k) { out[k] = d[k]; }); } catch (e) {} }
      });
      (req.rutas || []).forEach(function (r) {           // miniaturas sueltas de la v17
        const f = buscar_(raiz, req.carpeta, r);
        if (f) out[r] = Utilities.base64Encode(f.getBlob().getBytes());
      });
      return { ok: true, minis: out };
    }

    // ---------- .zip por mes ----------
    case 'agregarAZip': {
      const lock = LockService.getScriptLock(); lock.waitLock(60000);
      try {
        const c = sub_(raiz, limpiar_(req.carpeta));
        const blobs = (req.archivos || []).map(function (a) { return Utilities.newBlob(Utilities.base64Decode(a.base64), a.mime || 'image/jpeg', limpiar_(a.ruta)); });
        return { ok: true, zips: agregarAZip_(c, limpiar_(req.carpeta), req.mes, blobs) };
      } finally { lock.releaseLock(); }
    }
    case 'bajarDeZip': {
      const b = deZip_(raiz, req.carpeta, req.zip, [req.ruta])[limpiar_(req.ruta)];
      if (!b) return { ok: false, error: 'No encontré ' + req.ruta + ' dentro de ' + req.zip };
      return { ok: true, mime: b.getContentType() || 'image/jpeg', base64: Utilities.base64Encode(b.getBytes()) };
    }
    case 'bajarVariosDeZip': {
      const m = deZip_(raiz, req.carpeta, req.zip, req.rutas || []); const out = {};
      Object.keys(m).forEach(function (k) { out[k] = { mime: m[k].getContentType() || 'image/jpeg', base64: Utilities.base64Encode(m[k].getBytes()) }; });
      return { ok: true, archivos: out };
    }
    case 'quitarDeZip': {
      const lock = LockService.getScriptLock(); lock.waitLock(60000);
      try {
        const c = sub_(raiz, limpiar_(req.carpeta));
        const vol = archivos_(c, req.zip)[0];
        if (!vol) return { ok: true };
        const nombre = limpiar_(req.ruta);
        const blobs = Utilities.unzip(vol.getBlob());
        const queda = blobs.filter(function (b) { return b.getName() !== nombre; });
        const sale = blobs.filter(function (b) { return b.getName() === nombre; })[0];
        if (sale) sub_(c, '_papelera').createFile(sale);
        if (queda.length) c.createFile(Utilities.zip(queda, req.zip));
        borrar_(vol);
        return { ok: true };
      } finally { lock.releaseLock(); }
    }
    // Recomprimir: reemplaza fotos que ya estaban dentro de un .zip por su versión más liviana
    case 'reemplazarEnZip': {
      const lock = LockService.getScriptLock(); lock.waitLock(60000);
      try {
        const c = sub_(raiz, limpiar_(req.carpeta));
        const vol = archivos_(c, req.zip)[0];
        if (!vol) return { ok: false, error: 'No encontré ' + req.zip };
        const nuevos = {};
        (req.archivos || []).forEach(function (a) { nuevos[limpiar_(a.ruta)] = Utilities.newBlob(Utilities.base64Decode(a.base64), a.mime || 'image/jpeg', limpiar_(a.ruta)); });
        const blobs = Utilities.unzip(vol.getBlob()).map(function (b) { return nuevos[b.getName()] || b; });
        c.createFile(Utilities.zip(blobs, req.zip));
        borrar_(vol);
        return { ok: true };
      } finally { lock.releaseLock(); }
    }
    case 'guardarMinis': {
      const lock = LockService.getScriptLock(); lock.waitLock(30000);
      try {
        const cm = sub_(sub_(raiz, limpiar_(req.carpeta)), '_miniaturas');
        const nombre = limpiar_(req.mes) + '.json';
        const viejos = archivos_(cm, nombre);
        let datos = {};
        if (viejos.length) { try { datos = JSON.parse(ultimo_(cm, nombre).getBlob().getDataAsString('UTF-8')); } catch (e) {} }
        Object.keys(req.minis || {}).forEach(function (k) { datos[k] = req.minis[k]; });
        cm.createFile(Utilities.newBlob(JSON.stringify(datos), 'application/json', nombre));
        viejos.forEach(borrar_);
        return { ok: true };
      } finally { lock.releaseLock(); }
    }
    // Pasa fotos sueltas (de la v17) al .zip de su mes, y sus miniaturas al .json del mes
    case 'empaquetarSueltas': {
      const lock = LockService.getScriptLock(); lock.waitLock(60000);
      try {
        const carpeta = limpiar_(req.carpeta); const c = sub_(raiz, carpeta);
        const blobs = [], sueltas = [], minis = {};
        (req.items || []).forEach(function (x) {
          const f = buscar_(raiz, carpeta, x.ruta);
          if (f) { blobs.push(f.getBlob().setName(limpiar_(x.nuevaRuta))); sueltas.push(f); }
          const m = buscar_(raiz, carpeta, x.mini);
          if (m) { minis[x.id] = Utilities.base64Encode(m.getBlob().getBytes()); sueltas.push(m); }
        });
        const zips = blobs.length ? agregarAZip_(c, carpeta, req.mes, blobs) : {};
        if (Object.keys(minis).length) {
          const cm = sub_(c, '_miniaturas'); const nombre = limpiar_(req.mes) + '.json';
          const viejos = archivos_(cm, nombre); let datos = {};
          if (viejos.length) { try { datos = JSON.parse(ultimo_(cm, nombre).getBlob().getDataAsString('UTF-8')); } catch (e) {} }
          Object.keys(minis).forEach(function (k) { datos[k] = minis[k]; });
          cm.createFile(Utilities.newBlob(JSON.stringify(datos), 'application/json', nombre));
          viejos.forEach(borrar_);
        }
        sueltas.forEach(borrar_);
        return { ok: true, zips: zips };
      } finally { lock.releaseLock(); }
    }

    case 'papelera': {
      const f = buscar_(raiz, req.carpeta, req.ruta);
      if (f) f.moveTo(sub_(sub_(raiz, limpiar_(req.carpeta)), '_papelera'));
      return { ok: true };
    }

    // ---------- Google Fotos (opcional: ver guía, paso extra en Google Cloud) ----------
    case 'fotosSesion': {
      const j = JSON.parse(fotosFetch_(FOTOS_API + '/sessions', { method: 'post', contentType: 'application/json', payload: '{}' }).getContentText());
      const pc = j.pollingConfig || {};
      return { ok: true, id: j.id, pickerUri: j.pickerUri, pollMs: dur_(pc.pollInterval) || 4000, timeoutMs: dur_(pc.timeoutIn) || 1200000 };
    }
    case 'fotosEstado': {
      const j = JSON.parse(fotosFetch_(FOTOS_API + '/sessions/' + encodeURIComponent(req.sesion)).getContentText());
      return { ok: true, listo: !!j.mediaItemsSet };
    }
    case 'fotosItems': {
      const lista = [];
      let token = '';
      do {
        const url = FOTOS_API + '/mediaItems?sessionId=' + encodeURIComponent(req.sesion) + '&pageSize=100' + (token ? '&pageToken=' + encodeURIComponent(token) : '');
        const j = JSON.parse(fotosFetch_(url).getContentText());
        (j.mediaItems || []).forEach(function (m) {
          if (m.type && m.type !== 'PHOTO') return;
          const mf = m.mediaFile || {}; const md = mf.mediaFileMetadata || {};
          lista.push({ id: m.id, fecha: m.createTime, baseUrl: mf.baseUrl, mime: mf.mimeType, nombre: mf.filename || (m.id + '.jpg'), ancho: Number(md.width) || 0, alto: Number(md.height) || 0 });
        });
        token = j.nextPageToken || '';
      } while (token && lista.length < 500);
      const tok = ScriptApp.getOAuthToken();
      for (let i = 0; i < lista.length; i += 20) {
        const tanda = lista.slice(i, i + 20);
        const resp = UrlFetchApp.fetchAll(tanda.map(function (x) {
          return { url: x.baseUrl + '=w480-h480', headers: { Authorization: 'Bearer ' + tok }, muteHttpExceptions: true };
        }));
        resp.forEach(function (r, k) { tanda[k].thumb = r.getResponseCode() < 300 ? 'data:image/jpeg;base64,' + Utilities.base64Encode(r.getContent()) : ''; });
      }
      return { ok: true, items: lista.filter(function (x) { return x.thumb; }) };
    }
    case 'fotosAZip': {
      const lock = LockService.getScriptLock(); lock.waitLock(60000);
      try {
        const carpeta = limpiar_(req.carpeta);
        const blob = fotosFetch_(validarBase_(req.baseUrl) + '=d').getBlob().setName(limpiar_(req.ruta));
        return { ok: true, zips: agregarAZip_(sub_(raiz, carpeta), carpeta, req.mes, [blob]) };
      } finally { lock.releaseLock(); }
    }
    case 'fotosBajar': {
      const r = fotosFetch_(validarBase_(req.baseUrl) + '=d');
      return { ok: true, mime: r.getBlob().getContentType(), base64: Utilities.base64Encode(r.getContent()) };
    }
    case 'fotosCerrar': {
      try { fotosFetch_(FOTOS_API + '/sessions/' + encodeURIComponent(req.sesion), { method: 'delete' }); } catch (e) {}
      return { ok: true };
    }

    // ---------- Videos (uno por archivo, en Fotos/<Álbum>/videos/) ----------
    // Empieza una subida "reanudable" de Drive: el video llega en pedazos de 4 MB.
    case 'videoIniciar': {
      const c = sub_(sub_(raiz, limpiar_(req.carpeta)), 'videos');
      const nombre = limpiar_(req.nombre);
      const ya = archivos_(c, nombre).filter(function (f) { return !req.tam || f.getSize() === req.tam; })[0];
      if (ya) return { ok: true, existe: true, id: ya.getId() };
      const r = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
        method: 'post', contentType: 'application/json; charset=UTF-8', muteHttpExceptions: true, followRedirects: false,
        headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Type': req.mime || 'video/mp4', 'X-Upload-Content-Length': String(req.tam) },
        payload: JSON.stringify({ name: nombre, parents: [c.getId()] })
      });
      const h = r.getAllHeaders(); const sesion = h.Location || h.location;
      if (r.getResponseCode() >= 300 || !sesion) throw new Error('Drive no aceptó el video (' + r.getResponseCode() + '): ' + r.getContentText().slice(0, 200));
      return { ok: true, sesion: sesion };
    }
    case 'videoParte': {
      const datos = req.base64 ? Utilities.base64Decode(req.base64) : [];
      const rango = datos.length ? 'bytes ' + req.desde + '-' + (req.desde + datos.length - 1) + '/' + req.total : 'bytes */' + req.total;
      const opt = { method: 'put', muteHttpExceptions: true, followRedirects: false, headers: { 'Content-Range': rango }, contentType: 'application/octet-stream' };
      if (datos.length) opt.payload = datos;
      const r = UrlFetchApp.fetch(sesionVideo_(req.sesion), opt);
      const cod = r.getResponseCode();
      if (cod === 200 || cod === 201) { let id = ''; try { id = JSON.parse(r.getContentText()).id; } catch (e) {} return { ok: true, listo: true, id: id }; }
      if (cod === 308) { const h = r.getAllHeaders(); const m = String(h.Range || h.range || '').match(/-(\d+)$/); return { ok: true, recibido: m ? Number(m[1]) + 1 : 0 }; }
      if (cod === 404 || cod === 410) return { ok: true, vencida: true };
      throw new Error('Drive cortó la subida del video (' + cod + ')');
    }
    // Baja un pedazo del video (para verlo o guardarlo en el celu)
    case 'videoBajar': {
      const f = buscar_(raiz, req.carpeta, req.ruta);
      if (!f) return { ok: false, error: 'No encontré el video ' + req.ruta + ' en tu Drive' };
      const total = f.getSize(); const hasta = Math.min(total - 1, req.hasta);
      const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + f.getId() + '?alt=media', {
        muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=' + req.desde + '-' + hasta } });
      if (r.getResponseCode() >= 300) throw new Error('No se pudo bajar el video (' + r.getResponseCode() + ')');
      return { ok: true, total: total, mime: f.getMimeType(), base64: Utilities.base64Encode(r.getContent()) };
    }
    // Pasa un archivo suelto (ej. un video) a otro álbum, sin bajarlo
    case 'moverArchivo': {
      const f = buscar_(raiz, req.carpeta, req.ruta);
      if (!f) return { ok: true, noEstaba: true };
      f.moveTo(destino_(raiz, req.carpetaDestino, req.ruta).carpeta);
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Acción desconocida: ' + req.accion };
  }
}

// ---------- .zip por mes ----------
function nombreVol_(carpeta, mes, k) { return carpeta + ' ' + limpiar_(mes) + (k > 1 ? ' (' + k + ')' : '') + '.zip'; }
function volumenes_(c, carpeta, mes) {
  const out = [];
  for (let k = 1; k < 200; k++) { const f = archivos_(c, nombreVol_(carpeta, mes, k))[0]; if (!f) break; out.push(f); }
  return out;
}
// Agrega fotos al último .zip del mes; si pasa de LIMITE_ZIP abre el siguiente. Devuelve { nombreFoto: nombreZip }.
function agregarAZip_(c, carpeta, mes, nuevos) {
  const res = {};
  const vols = volumenes_(c, carpeta, mes);
  let k = Math.max(1, vols.length);
  let viejo = vols.length ? vols[vols.length - 1] : null;
  let blobs = viejo ? Utilities.unzip(viejo.getBlob()) : [];
  let tam = blobs.reduce(function (s, b) { return s + b.getBytes().length; }, 0);
  let nombres = {}; blobs.forEach(function (b) { nombres[b.getName()] = true; });
  // si la foto ya estaba en algún .zip del mes, no se repite
  const enOtros = {};
  vols.slice(0, -1).forEach(function (v, i) { Utilities.unzip(v.getBlob()).forEach(function (b) { enOtros[b.getName()] = nombreVol_(carpeta, mes, i + 1); }); });
  let cambio = false;
  const guardar = function () {
    if (!cambio) return;
    c.createFile(Utilities.zip(blobs, nombreVol_(carpeta, mes, k)));
    if (viejo) borrar_(viejo);
  };
  nuevos.forEach(function (b) {
    const n = b.getName();
    if (enOtros[n]) { res[n] = enOtros[n]; return; }
    if (nombres[n]) { res[n] = nombreVol_(carpeta, mes, k); return; }
    const t = b.getBytes().length;
    if (blobs.length && tam + t > LIMITE_ZIP) { guardar(); k++; viejo = null; blobs = []; tam = 0; nombres = {}; cambio = false; }
    blobs.push(b); tam += t; nombres[n] = true; cambio = true;
    res[n] = nombreVol_(carpeta, mes, k);
  });
  guardar();
  return res;
}
function deZip_(raiz, carpeta, zip, rutas) {
  const out = {};
  const it = raiz.getFoldersByName(limpiar_(carpeta)); if (!it.hasNext()) return out;
  const vol = archivos_(it.next(), zip)[0]; if (!vol) return out;
  const quiero = {}; rutas.forEach(function (r) { quiero[limpiar_(r)] = true; });
  Utilities.unzip(vol.getBlob()).forEach(function (b) { if (quiero[b.getName()]) out[b.getName()] = b; });
  return out;
}
// Borra de verdad si está activado el servicio avanzado "Drive API"; si no, manda a la papelera de Drive.
function borrar_(f) {
  try { Drive.Files.remove(f.getId()); } catch (e) { f.setTrashed(true); }
}

// Lista los archivos del álbum (fotos y .zip), sin _miniaturas ni _papelera
function listar_(c, pre) {
  let out = [];
  const fs = c.getFiles();
  while (fs.hasNext()) { const f = fs.next(); if (!f.isTrashed() && f.getName() !== ARCH_JSON) out.push(pre + f.getName()); }
  const ds = c.getFolders();
  while (ds.hasNext()) { const d = ds.next(); const n = d.getName(); if (d.isTrashed() || n === '_miniaturas' || n === '_papelera') continue; out = out.concat(listar_(d, pre + n + '/')); }
  return out;
}

// ---------- Ayudantes ----------
function carpetaRaiz_() {
  const it = DriveApp.getRootFolder().getFoldersByName(CARPETA_RAIZ);
  while (it.hasNext()) { const f = it.next(); if (!f.isTrashed()) return f; }
  return DriveApp.getRootFolder().createFolder(CARPETA_RAIZ);
}
function sub_(padre, nombre) {
  const it = padre.getFoldersByName(nombre);
  while (it.hasNext()) { const f = it.next(); if (!f.isTrashed()) return f; }
  return padre.createFolder(nombre);
}
function archivos_(carpeta, nombre) {
  const out = []; const it = carpeta.getFilesByName(nombre);
  while (it.hasNext()) { const f = it.next(); if (!f.isTrashed()) out.push(f); }
  return out;
}
function ultimo_(carpeta, nombre) {
  const l = archivos_(carpeta, nombre);
  l.sort(function (a, b) { return b.getLastUpdated() - a.getLastUpdated(); });
  return l[0] || null;
}
function limpiar_(s) { return String(s || 'Sin nombre').replace(/[\\:*?"<>|]+/g, '-').trim().slice(0, 120) || 'Sin nombre'; }
// Separa "Categoría/archivo.jpg" y crea las carpetas que falten dentro del álbum.
function destino_(raiz, carpeta, ruta) {
  const partes = String(ruta || '').split('/').map(limpiar_).filter(function (p) { return p && p !== '..' && p !== '.'; });
  if (!partes.length) throw new Error('Ruta vacía');
  let c = sub_(raiz, limpiar_(carpeta));
  for (let i = 0; i < partes.length - 1; i++) c = sub_(c, partes[i]);
  return { carpeta: c, nombre: partes[partes.length - 1] };
}
function buscar_(raiz, carpeta, ruta) {
  const partes = String(ruta || '').split('/').map(limpiar_).filter(function (p) { return p && p !== '..' && p !== '.'; });
  let it = raiz.getFoldersByName(limpiar_(carpeta));
  if (!it.hasNext()) return null;
  let c = it.next();
  for (let i = 0; i < partes.length - 1; i++) {
    it = c.getFoldersByName(partes[i]);
    if (!it.hasNext()) return null;
    c = it.next();
  }
  return archivos_(c, partes[partes.length - 1])[0] || null;
}
function fotosFetch_(url, opt) {
  opt = opt || {};
  opt.headers = Object.assign({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, opt.headers || {});
  opt.muteHttpExceptions = true;
  const r = UrlFetchApp.fetch(url, opt);
  if (r.getResponseCode() >= 300) throw new Error('Google Fotos ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 300));
  return r;
}
function validarBase_(u) {
  if (!/^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(String(u || ''))) throw new Error('Dirección de foto no válida');
  return u;
}
function sesionVideo_(u) {
  if (!/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/.test(String(u || ''))) throw new Error('Sesión de subida no válida');
  return u;
}
function dur_(s) { const m = String(s || '').match(/([\d.]+)s/); return m ? Math.round(parseFloat(m[1]) * 1000) : 0; }
