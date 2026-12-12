/**
 * Service worker de BiciFastness.
 *
 * La version anterior tenia un fallo grave de cache: interceptaba TODAS las
 * peticiones con estrategia cache-first (`caches.match(...) || fetch(...)`),
 * incluidas las de Firestore y las llamadas a las Cloud Functions. Eso
 * significaba servir rankings caducados indefinidamente y, peor aun, dejar
 * respuestas con datos de sesion guardadas en una cache compartida del origen.
 *
 * Ahora solo se cachean los recursos estaticos propios, y todo lo demas va
 * directo a la red.
 */

const CACHE = 'bicifastness-v10';

/**
 * Los recursos (modulos, CSS, imagenes, fuente), en una cache que NO se tira
 * con cada despliegue. Antes iban en `CACHE`, que cambia de nombre con cada
 * version y se borra entera al activarse: tras cada despliegue, quien volvia
 * se bajaba la web completa como la primera vez. Los modulos llevan la huella
 * de su contenido en la URL (scripts/construir-sitio.js), asi que lo que no ha
 * cambiado se sigue sirviendo de aqui.
 */
const ESTABLE = 'bicifastness-recursos-2';

/**
 * Las URLs con version del despliegue actual (las rellena
 * scripts/construir-sitio.js). Al activarse se borran de `ESTABLE` las que ya
 * no estan, para que la cache no crezca sin fin. Vacia en local: no se poda.
 */
const VIGENTES = [];

// Pagina que se sirve cuando no hay red y la ruta pedida no esta cacheada.
const OFFLINE = '/offline/';

const ESTATICOS = [
  /* MODULOS_INICIO */
  '/',
  OFFLINE,
  '/data/emt.geojson',
  '/assets/css/app.css',
  '/assets/fonts/archivo-latin.woff2',
  '/assets/img/iconos.svg',
  '/assets/js/firebase.js',
  '/assets/js/dom.js',
  '/assets/js/ui.js',
  '/assets/js/instalar.js',
  '/assets/js/dia.js',
  '/assets/js/paginas/offline.js',
  '/assets/data/estaciones.js',
  // La pagina de obras, para que tambien salga sin red.
  '/mantenimiento/',
  '/mantenimiento/obras.css',
  '/mantenimiento/obras.js',
  '/images/icono/icono.svg',
  '/images/icono/icono-192.png',
  '/manifest.webmanifest',
];

/**
 * Paginas cuyo armazon NO se guarda.
 *
 * El armazon de una pagina es HTML estatico y no lleva datos de nadie — los
 * datos llegan despues por Firestore —, pero la administracion no tiene ningun
 * sentido offline y prefiero que no quede ni su esqueleto en una cache del
 * origen.
 */
const SIN_CACHEAR = ['/admin/', '/statssss/'];

self.addEventListener('install', (evento) => {
  evento.waitUntil(
    caches.open(CACHE)
      // addAll falla entero si un solo recurso falla; con allSettled la
      // instalacion no se cae porque un fichero no este todavia publicado.
      // Lo que lleva version y ya esta en la cache estable no se vuelve a bajar.
      .then((cache) => Promise.allSettled([...new Set(ESTATICOS)].map(async (url) => {
        if (!url.includes('?v=')) return cache.add(url);
        if (await caches.match(url)) return undefined;
        return (await caches.open(ESTABLE)).add(url);
      })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(
    caches.keys()
      .then((nombres) => Promise.all(
        nombres.filter((n) => n.startsWith('bicifastness-') && n !== CACHE && n !== ESTABLE).map((n) => caches.delete(n))
      ))
      .then(podarEstable)
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (evento) => {
  let peticion = evento.request;
  const url = new URL(peticion.url);

  // Fotos -> Compartir -> bicifastness (`share_target` del manifiesto). La
  // imagen llega aqui como un POST que NO va a ningun servidor: se deja en
  // IndexedDB y se abre /subir/, que la recoge y la lee en el movil.
  if (peticion.method === 'POST' && url.origin === self.location.origin
    && url.pathname === '/subir/compartir') {
    evento.respondWith(recibirCompartida(peticion));
    return;
  }

  // Solo código público con versión fija. Nunca endpoints de autenticación ni Firestore.
  if (peticion.method !== 'GET') return;
  if (url.origin === 'https://www.gstatic.com' && !url.search &&
      /^\/firebasejs\/10\.14\.1\/firebase-(app|auth|firestore|app-check)\.js$/.test(url.pathname)
      && peticion.mode === 'cors' && peticion.credentials !== 'include') {
    evento.respondWith(cachePrimero(peticion));
    return;
  }
  if (url.origin !== self.location.origin) return;

  // El motor y el modelo del OCR (#8) NO pasan por aqui. Son casi seis megas, y
  // la estrategia de abajo es stale-while-revalidate: responderia rapido, si,
  // pero volveria a bajarselos por detras en cada subida. De su cache se ocupa
  // la cache HTTP del navegador.
  if (url.pathname.startsWith('/assets/ocr/')) return;

  // Las navegaciones incluyen credenciales por defecto. Guardar solo la
  // plantilla estática, sin parámetros (enlaces de acceso, tokens, etc.).
  if (peticion.mode === 'navigate') {
    if (SIN_CACHEAR.some((ruta) => url.pathname.startsWith(ruta))) return;
    if (/^\/(?:clasificacion\/|territorio\/|yo\/|subir\/)?$/.test(url.pathname)) {
      const plantilla = new Request(url.origin + url.pathname, { credentials: 'omit' });
      const red = navegar(plantilla);
      evento.waitUntil(red.then(() => undefined));
      // Al pedir una actualización explícita esperar el HTML revalidado.
      evento.respondWith(peticion.cache === 'reload' || peticion.cache === 'no-cache'
        ? red : caches.match(plantilla).then((copia) => copia || red));
    } else evento.respondWith(navegar(peticion, false));
    return;
  }
  // Las etiquetas <link>, <img> y <script> clásicas también envían
  // credenciales. Para estos directorios públicos pedir una copia anónima.
  if (peticion.credentials === 'include') {
    if (!/^\/(assets|images|data)\//.test(url.pathname)) return;
    peticion = new Request(peticion, { credentials: 'omit' });
  }

  const esEstatico = /\.(css|js|png|jpg|jpeg|svg|webp|woff2?|json|geojson|mp3|webmanifest)$/i.test(url.pathname);
  if (!esEstatico) return;

  // Dos estrategias.
  //
  // El CODIGO (js, css) no lleva hash en el nombre, asi que el navegador tiene
  // que comprobar SIEMPRE si hay una version nueva. GitHub Pages lo sirve con
  // diez minutos de cache y no deja cambiarlo: por eso `redPrimero` pide con
  // `cache: 'no-cache'`, que revalida (un 304 si no ha cambiado). Servirlo stale-while-revalidate se
  // saltaba esa decision — respondia con la copia guardada y bajaba la nueva
  // por detras — asi que la primera carga despues de un despliegue mezclaba
  // HTML nuevo, que llega por red, con modulos viejos. Un armazon que importa
  // algo que ya no esta, o al reves, y que se arregla solo al recargar: el peor
  // tipo de fallo, porque no se reproduce cuando vas a mirarlo.
  //
  // Lo DEMAS (imagenes, fuentes, sonidos, datos generados) va con `immutable` a
  // un año: si cambia, cambia de nombre. Ahi la copia guardada nunca esta
  // equivocada y responder al instante es justo lo que se quiere.
  const esCodigo = /\.(css|js)$/i.test(url.pathname);

  // Lo publicado lleva la version en la URL (`?v=…`, lo pone
  // scripts/construir-sitio.js en cada despliegue): esa URL no cambia nunca de
  // contenido, asi que se sirve de la cache sin preguntar. Es lo que hace que
  // volver a abrir la app no espere a la red por cada modulo. Sin version (en
  // local), red primero.
  if (esCodigo && url.searchParams.has('v')) {
    evento.respondWith(cachePrimero(peticion));
    return;
  }

  evento.respondWith(esCodigo ? redPrimero(peticion) : cacheRapido(peticion));
});

/** Cache primero: para URLs con version, que no cambian de contenido. */
async function cachePrimero(peticion) {
  const cacheada = await caches.match(peticion);
  if (cacheada) return cacheada;
  return guardar(peticion, await fetch(peticion), ESTABLE);
}

/** Quita de la cache estable las URLs con version que ya no usa nadie. */
async function podarEstable() {
  if (!VIGENTES.length) return;
  const vigentes = new Set(VIGENTES);
  const cache = await caches.open(ESTABLE);
  for (const peticion of await cache.keys()) {
    const url = new URL(peticion.url);
    const codigo = /\.(?:js|css)$/i.test(url.pathname);
    if (codigo && url.searchParams.has('v') && !vigentes.has(url.pathname + url.search)) await cache.delete(peticion);
  }
}

/**
 * Guarda la captura compartida para /subir/.
 *
 * La MISMA base y el mismo almacen que `assets/js/captura-pendiente.js`: un
 * service worker no puede importar los modulos de la pagina, asi que va copiado.
 * Si cambia alli, hay que cambiarlo aqui.
 */
async function recibirCompartida(peticion) {
  try {
    const datos = await peticion.formData();
    const imagenes = datos.getAll('captura').filter((f) => f && /^image\//.test(f.type));
    if (imagenes.length) {
      const bd = await new Promise((resolver, rechazar) => {
        const abrir = indexedDB.open('bf-capturas', 1);
        abrir.onupgradeneeded = () => abrir.result.createObjectStore('pendiente');
        abrir.onsuccess = () => resolver(abrir.result);
        abrir.onerror = () => rechazar(abrir.error);
      });
      await new Promise((resolver, rechazar) => {
        const tx = bd.transaction('pendiente', 'readwrite');
        tx.objectStore('pendiente').put(imagenes, 'actual');
        tx.oncomplete = resolver;
        tx.onerror = () => rechazar(tx.error);
      });
      bd.close();
    }
  } catch (error) {
    // Si no se ha podido guardar, /subir/ se abre igual y se elige a mano.
    console.warn('No se ha podido recibir la captura compartida', error);
  }
  return Response.redirect('/subir/?pendiente=1', 303);
}

/** Guarda una respuesta si vale la pena. */
function guardar(peticion, respuesta, nombre = CACHE) {
  if (!respuesta.ok || !['basic', 'cors'].includes(respuesta.type)) return respuesta;
  const copia = respuesta.clone();
  caches.open(nombre).then((cache) => cache.put(peticion, copia));
  return respuesta;
}

/**
 * Red primero, cache como red de seguridad.
 *
 * Sin conexion sigue habiendo app: se responde con lo ultimo que se guardo, que
 * es lo que hace que `/offline/` pueda pintar algo en vez de un error.
 */
async function redPrimero(peticion) {
  try {
    // `no-cache` = preguntar siempre al servidor, aunque la cache HTTP diga que
    // la copia vale diez minutos mas (GitHub Pages).
    return guardar(peticion, await fetch(peticion, { cache: 'no-cache' }));
  } catch (error) {
    const cacheada = await caches.match(peticion);
    if (cacheada) return cacheada;
    throw error;
  }
}

/** Stale-while-revalidate: responde ya y actualiza por detras. */
function cacheRapido(peticion) {
  return caches.match(peticion).then((cacheada) => {
    const red = fetch(peticion)
      .then((respuesta) => guardar(peticion, respuesta, ESTABLE))
      .catch(() => cacheada);

    return cacheada || red;
  });
}

/**
 * Responde a una navegacion.
 *
 * Orden: red -> el armazon cacheado de esa misma pagina -> la pagina offline.
 * Lo ultimo es lo que convierte "no hay internet" en algo que se puede leer.
 */
async function navegar(peticion, guardarHTML = true) {
  try {
    // Igual que el codigo: el HTML nuevo, no el de hace diez minutos.
    const respuesta = await fetch(peticion, { cache: 'no-cache' });
    if (guardarHTML && respuesta.ok && respuesta.type === 'basic') {
      const cache = await caches.open(CACHE);
      await cache.put(peticion, respuesta.clone()).catch(() => { /* Sin cuota, servir la respuesta de red. */ });
    }
    return respuesta;
  } catch {
    const cache = await caches.open(CACHE);
    return (await cache.match(peticion))
      || (await cache.match(OFFLINE))
      || Response.error();
  }
}

// --- Avisos push (#33) ---------------------------------------------------------

/**
 * Un aviso que llega.
 *
 * `userVisibleOnly: true` obliga a enseñar SIEMPRE algo: si este manejador no
 * muestra notificacion, el navegador enseña una generica ("Este sitio se ha
 * actualizado en segundo plano") y, si se repite, revoca el permiso.
 */
self.addEventListener('push', (evento) => {
  let datos = {};
  try {
    datos = evento.data ? evento.data.json() : {};
  } catch {
    // Un aviso con carga ilegible no puede quedarse sin enseñar nada, por lo de
    // arriba: se enseña el texto por defecto.
  }

  const titulo = datos.titulo || 'BiciFastness';

  evento.waitUntil(self.registration.showNotification(titulo, {
    body: datos.cuerpo || '',
    icon: '/images/icono/icono-192.png',
    // El icono pequeño monocromo de la barra de estado en Android.
    badge: '/images/icono/insignia-96.png',
    // Agrupa por tipo: dos avisos de racha el mismo dia se sustituyen en vez de
    // apilarse. Sin esto, volver tras un rato es encontrarse ocho.
    tag: datos.tag || datos.tipo || 'general',
    renotify: false,
    data: { url: datos.url || '/' },
  }));
});

/**
 * Al pulsar el aviso.
 *
 * Si ya hay una pestaña del sitio abierta se le lleva ahi en vez de abrir otra:
 * acabar con cuatro pestañas de la misma web es lo que hace que la gente deje
 * de pulsar los avisos.
 */
self.addEventListener('notificationclick', (evento) => {
  evento.notification.close();
  const destino = evento.notification.data?.url || '/';

  evento.waitUntil((async () => {
    const abiertas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });

    for (const cliente of abiertas) {
      if (new URL(cliente.url).origin === self.location.origin) {
        await cliente.focus();
        if ('navigate' in cliente) await cliente.navigate(destino);
        return;
      }
    }

    await self.clients.openWindow(destino);
  })());
});
