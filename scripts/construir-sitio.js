#!/usr/bin/env node
/**
 * Monta en `_site/` la web tal cual se publica en GitHub Pages.
 *
 * El repositorio tiene mas cosas que la web: el worker, los scripts de
 * administracion, las reglas de Firestore, la documentacion. Nada de eso tiene
 * que acabar servido por URL (el backend y las reglas cuentan como funciona el
 * antifraude y a quien deja entrar donde). Aqui se copia solo lo publicable.
 *
 * Tres cosas que antes hacia `vercel.json` y que Pages no sabe hacer:
 *
 *   1. REDIRIGIR las rutas viejas (/ranking, /mapa...), que estan enlazadas
 *      desde fuera. Se genera una pagina minima por cada una que salta a la
 *      nueva.
 *   2. CERRAR LA WEB por obras. Con la web cerrada se publica SOLO la pagina de
 *      obras, como portada y como 404: cualquier URL, exista o no, la enseña.
 *      Se abre con la variable del repositorio `WEB_ABIERTA` = `si` (Settings →
 *      Secrets and variables → Actions → Variables) y volviendo a lanzar el
 *      workflow. Sin la variable, la web esta CERRADA: es el lado seguro por el
 *      que equivocarse.
 *   3. La version desplegada la escribe antes `build-version.js`, con el SHA
 *      que pone GitHub Actions.
 *
 * Uso:
 *   node scripts/construir-sitio.js              # segun WEB_ABIERTA
 *   node scripts/construir-sitio.js --abierta    # forzar abierta (pruebas)
 *   node scripts/construir-sitio.js --cerrada    # forzar obras (pruebas)
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');

/**
 * Lo que NO se publica. Ademas de esto, nada que empiece por punto (.git,
 * .github, .claude), por guion bajo (_site) ni que acabe en .md o .log.
 */
const NO_SE_PUBLICA = new Set([
  'backend', 'scripts', 'shared', 'node_modules', 'docs', 'test-reglas',
  'firestore.rules', 'firestore.indexes.json', 'firebase.json',
  'package.json', 'package-lock.json', 'eslint.config.mjs',
]);

/** Las rutas de la v1 y a donde van ahora. */
const REDIRECCIONES = {
  home: '/',
  ranking: '/clasificacion/',
  bicirating: '/clasificacion/?tab=pilotos',
  mapa: '/territorio/',
  clanes: '/territorio/?tab=clanes',
  profile: '/yo/',
};

const publicable = (nombre) => !nombre.startsWith('.')
  && !nombre.startsWith('_')
  && !/\.(md|log)$/i.test(nombre)
  && !NO_SE_PUBLICA.has(nombre);

/** Una pagina que solo salta a otra. Sin scripts: el meta refresh basta. */
function paginaQueSalta(destino) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${destino}">
<link rel="canonical" href="${destino}">
<title>BiciFastness</title>
</head>
<body>
<p>Esta página se ha movido. <a href="${destino}">Ir a la nueva</a>.</p>
</body>
</html>
`;
}

function abiertaSegunEntorno() {
  if (process.argv.includes('--abierta')) return true;
  if (process.argv.includes('--cerrada')) return false;
  return /^(si|sí|true|1)$/i.test(String(process.env.WEB_ABIERTA || '').trim());
}

/**
 * @param {{destino?: string, abierta?: boolean}} opciones
 * @returns {{abierta: boolean, ficheros: number}}
 */
function construir({ destino = path.join(RAIZ, '_site'), abierta = abiertaSegunEntorno() } = {}) {
  fs.rmSync(destino, { recursive: true, force: true });
  fs.mkdirSync(destino, { recursive: true });

  const cname = path.join(RAIZ, 'CNAME');
  if (fs.existsSync(cname)) fs.copyFileSync(cname, path.join(destino, 'CNAME'));

  if (!abierta) {
    // Solo la pagina de obras, con lo poco que usa: su CSS y su JS, el icono, la
    // fuente y las estaciones del mapa de fondo.
    const obras = fs.readFileSync(path.join(RAIZ, 'mantenimiento', 'index.html'));
    fs.cpSync(path.join(RAIZ, 'mantenimiento'), path.join(destino, 'mantenimiento'), { recursive: true });
    for (const f of ['index.html', '404.html']) {
      fs.writeFileSync(path.join(destino, f), obras);
    }
    fs.cpSync(path.join(RAIZ, 'images'), path.join(destino, 'images'), { recursive: true });
    for (const f of ['assets/fonts/archivo-latin.woff2', 'assets/data/estaciones.js']) {
      fs.mkdirSync(path.dirname(path.join(destino, f)), { recursive: true });
      fs.copyFileSync(path.join(RAIZ, f), path.join(destino, f));
    }
    return { abierta, ficheros: contar(destino) };
  }

  for (const entrada of fs.readdirSync(RAIZ)) {
    if (!publicable(entrada)) continue;
    fs.cpSync(path.join(RAIZ, entrada), path.join(destino, entrada), { recursive: true });
  }

  optimizar(destino, leerVersion());
  aligerarCss(destino);
  minificarJs(destino);

  for (const [vieja, nueva] of Object.entries(REDIRECCIONES)) {
    const carpeta = path.join(destino, vieja);
    // Si algun dia vuelve a existir una pagina con ese nombre, manda la pagina.
    if (fs.existsSync(carpeta)) continue;
    fs.mkdirSync(carpeta, { recursive: true });
    fs.writeFileSync(path.join(carpeta, 'index.html'), paginaQueSalta(nueva));
  }

  return { abierta, ficheros: contar(destino) };
}

// --- Velocidad -------------------------------------------------------------------
//
// El sitio son modulos ES sin empaquetar: cada pagina importa otros, que
// importan otros. Sin ayuda, el navegador los descubre por niveles —pide uno,
// lo lee, ve sus imports, pide esos— y en GitHub Pages cada nivel son cientos
// de milisegundos. Tres o cuatro niveles eran segundos de pantalla en blanco.
//
// Aqui se arreglan dos cosas, solo en lo publicado (el repositorio no cambia):
//
//   1. Cada pagina declara en <head> TODOS los modulos que va a necesitar
//      (`modulepreload`), asi que se piden a la vez desde el principio.
//   2. Cada modulo y el CSS llevan una version en la URL (`?v=<huella>`). Una
//      URL con version nunca cambia de contenido, y el service worker la sirve
//      de su cache sin preguntar: volver a abrir la app no espera a la red.
//
//      La huella sale del CONTENIDO del modulo y de todo lo que importa, no
//      del commit. Con el commit, cada despliegue cambiaba todas las URLs a la
//      vez y quien volvia se bajaba la web entera como la primera vez; con diez
//      despliegues al dia, la web siempre iba como recien abierta. Ahora solo
//      cambia lo tocado y lo que lo importa. Y como la huella de un modulo
//      incluye la de sus imports, sigue sin mezclarse codigo de dos versiones.

const ORIGEN_FIREBASE = 'https://www.gstatic.com';

/** La clave de reCAPTCHA de App Check, leida de firebase.js (es publica). */
const CLAVE_RECAPTCHA = (() => {
  try {
    const m = fs.readFileSync(path.join(RAIZ, 'assets', 'js', 'firebase.js'), 'utf8').match(/RECAPTCHA_SITE_KEY = '([A-Za-z0-9_-]{20,})'/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
})();

// `from '…'`, `import '…'` e `import('…')`, con rutas propias (absolutas en
// /assets/ o relativas).
const IMPORTS_PROPIOS = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])((?:\.{1,2}\/|\/assets\/)[^'"?]+?\.js)\2/g;
// Solo los estaticos, para saber que precargar (los dinamicos se piden cuando
// hacen falta, y precargarlos es justo lo que no se quiere).
const IMPORTS_ESTATICOS = /(?:\bfrom\s*|\bimport\s+)(['"])([^'"]+?)\1/g;

function leerVersion() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 8);
  try {
    const m = fs.readFileSync(path.join(RAIZ, 'assets/data/version.js'), 'utf8').match(/VERSION_APP = '([^']+)'/);
    if (m && m[1] !== 'desconocida') return m[1];
  } catch { /* sin version.js */ }
  return String(Date.now().toString(36));
}

/** Todos los modulos que carga una pagina, sin repetir y en orden de descubrimiento. */
function grafoDeModulos(destino, entradas) {
  const propios = new Set();
  const externos = new Set();
  const pendientes = [...entradas];
  while (pendientes.length) {
    const ruta = pendientes.shift();
    if (propios.has(ruta)) continue;
    const fichero = path.join(destino, ruta);
    if (!fs.existsSync(fichero)) continue;
    propios.add(ruta);
    const codigo = fs.readFileSync(fichero, 'utf8');
    for (const [, , especificador] of codigo.matchAll(IMPORTS_ESTATICOS)) {
      if (especificador.startsWith(ORIGEN_FIREBASE)) externos.add(especificador);
      else if (especificador.startsWith('/')) pendientes.push(especificador);
      else if (especificador.startsWith('.')) {
        pendientes.push(path.posix.normalize(path.posix.join(path.posix.dirname(ruta), especificador)));
      }
    }
  }
  return { propios: [...propios], externos: [...externos] };
}

function ficheros(dir, extension, lista = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const completo = path.join(dir, e.name);
    if (e.isDirectory()) ficheros(completo, extension, lista);
    else if (e.name.endsWith(extension)) lista.push(completo);
  }
  return lista;
}

/**
 * La huella de cada modulo y de cada CSS publicados: su contenido mas el de
 * todo lo que importa (estatico o dinamico), recorrido entero. Con ciclos
 * tambien vale: el conjunto alcanzable es el mismo empiece donde empiece.
 */
const VERSION_JS = '/assets/data/version.js';

// Se cambia si alguna vez se publica un modulo mal construido con una huella
// que ya esta en las caches: cambia todas las URLs de golpe. La 2 es por el
// despliegue que dejo imports relativos con la version del commit.
const SAL_HUELLAS = 'huellas-2';

function huellas(destino) {
  const raiz = path.join(destino, 'assets');
  const contenido = new Map();
  const deps = new Map();
  // Tambien vendor: su codigo no se reescribe, pero se importa con huella.
  for (const js of ficheros(raiz, '.js')) {
    const ruta = `/${path.relative(destino, js).split(path.sep).join('/')}`;
    const codigo = fs.readFileSync(js, 'utf8');
    contenido.set(ruta, crypto.createHash('sha1').update(codigo).digest('hex'));
    const lista = [];
    for (const [, , , especificador] of codigo.matchAll(IMPORTS_PROPIOS)) {
      lista.push(especificador.startsWith('/')
        ? especificador
        : path.posix.normalize(path.posix.join(path.posix.dirname(ruta), especificador)));
    }
    deps.set(ruta, lista);
  }
  const resultado = new Map();
  for (const ruta of contenido.keys()) {
    const vistos = new Set();
    const pila = [ruta];
    while (pila.length) {
      const r = pila.pop();
      if (vistos.has(r) || !contenido.has(r)) continue;
      vistos.add(r);
      // version.js cambia en CADA despliegue (scripts/build-version.js) y lo
      // importan errores.js y metricas.js, que van en todas las paginas: si
      // contara, volveriamos a cambiar todas las URLs cada vez. Es solo una
      // etiqueta para los errores; que vaya una version atrasada no rompe nada.
      pila.push(...deps.get(r).filter((d) => d !== VERSION_JS));
    }
    const h = crypto.createHash('sha1').update(SAL_HUELLAS);
    for (const r of [...vistos].sort()) h.update(`${r}:${contenido.get(r)}\n`);
    resultado.set(ruta, h.digest('hex').slice(0, 10));
  }
  for (const css of ficheros(raiz, '.css')) {
    const ruta = `/${path.relative(destino, css).split(path.sep).join('/')}`;
    resultado.set(ruta, crypto.createHash('sha1').update(SAL_HUELLAS).update(fs.readFileSync(css)).digest('hex').slice(0, 10));
  }
  return resultado;
}

function optimizar(destino, version) {
  const mapa = huellas(destino);
  // `ruta` es absoluta (/assets/...). Un modulo SIN huella es un error de
  // construccion, no algo que arreglar con otra version: si el mismo fichero
  // se pidiera con dos versiones distintas, el navegador lo ejecutaria dos
  // veces (dos Firebase, dos caches de Firestore peleando por IndexedDB) y la
  // web se quedaria colgada. Ya paso con los imports relativos.
  const conVersion = (ruta) => {
    if (!mapa.has(ruta)) throw new Error(`Sin huella: ${ruta}`);
    return `${ruta}?v=${mapa.get(ruta)}`;
  };

  // 1. Las precargas, calculadas sobre el codigo tal cual (antes de versionar).
  const precargas = new Map();
  for (const html of ficheros(destino, '.html')) {
    const texto = fs.readFileSync(html, 'utf8');
    const entradas = [...texto.matchAll(/<script type="module" src="(\/assets\/[^"?]+\.js)"/g)].map((m) => m[1]);
    if (entradas.length) precargas.set(html, grafoDeModulos(destino, entradas));
  }

  // 2. La version en cada import del codigo publicado.
  for (const js of ficheros(path.join(destino, 'assets'), '.js')) {
    if (js.includes(`${path.sep}vendor${path.sep}`)) continue;
    const codigo = fs.readFileSync(js, 'utf8');
    const propia = `/${path.relative(destino, js).split(path.sep).join('/')}`;
    // El especificador se deja como esta (relativo o absoluto); la huella se
    // busca por la ruta absoluta, que es la misma que usan el HTML y las
    // precargas. Asi cada modulo tiene UNA sola URL en todo el sitio.
    const nuevo = codigo.replace(IMPORTS_PROPIOS, (_, antes, comilla, ruta) => {
      const absoluta = ruta.startsWith('/') ? ruta : path.posix.normalize(path.posix.join(path.posix.dirname(propia), ruta));
      return `${antes}${comilla}${ruta}?v=${conVersion(absoluta).split('?v=')[1]}${comilla}`;
    });
    if (nuevo !== codigo) fs.writeFileSync(js, nuevo);
  }

  // 3. Cada pagina: version en sus modulos y su CSS, y las precargas en <head>.
  for (const html of ficheros(destino, '.html')) {
    let texto = fs.readFileSync(html, 'utf8');
    texto = texto
      .replace(/(<script type="module" src=")(\/assets\/[^"?]+\.js)(")/g, (_, a, ruta, b) => `${a}${conVersion(ruta)}${b}`)
      .replace(/(<link rel="stylesheet" href=")(\/assets\/css\/[^"?]+\.css)(")/g, (_, a, ruta, b) => `${a}${conVersion(ruta)}${b}`);

    const grafo = precargas.get(html);
    const lineas = ['<link rel="preload" href="/assets/fonts/archivo-latin.woff2" as="font" type="font/woff2" crossorigin>'];
    if (grafo) {
      if (grafo.externos.length) {
        lineas.push(`<link rel="preconnect" href="${ORIGEN_FIREBASE}" crossorigin>`);
        lineas.push('<link rel="preconnect" href="https://firestore.googleapis.com" crossorigin>');
        // App Check: Firestore no lee nada hasta tener su token, y el token
        // sale de reCAPTCHA, que la pagina no pedia hasta haber bajado y
        // ejecutado todos los modulos. Asi se conecta y se descarga ya.
        lineas.push('<link rel="preconnect" href="https://www.google.com">');
        lineas.push('<link rel="preconnect" href="https://content-firebaseappcheck.googleapis.com" crossorigin>');
        if (CLAVE_RECAPTCHA) lineas.push(`<link rel="preload" as="script" href="https://www.google.com/recaptcha/enterprise.js?render=${CLAVE_RECAPTCHA}">`);
      }
      for (const url of grafo.externos) lineas.push(`<link rel="modulepreload" href="${url}">`);
      for (const ruta of grafo.propios) lineas.push(`<link rel="modulepreload" href="${conVersion(ruta)}">`);
    }
    texto = texto.replace('</head>', `${lineas.join('\n')}\n</head>`);
    fs.writeFileSync(html, texto);
  }

  // 4. El service worker: una cache por version (al activarse borra las
  //    anteriores) y lo que precarga, con las mismas URLs que pedira la pagina.
  const sw = path.join(destino, 'sw.js');
  if (fs.existsSync(sw)) {
    // Al instalar por primera vez la portada ya se descargó sin controlador.
    // Incluir su grafo estático para poder reabrirla sin otra visita en línea.
    const portada = precargas.get(path.join(destino, 'index.html'));
    const inicio = portada ? [...portada.propios.map(conVersion), ...portada.externos] : [];
    const codigo = fs.readFileSync(sw, 'utf8')
      .replace('/* MODULOS_INICIO */', inicio.map((url) => JSON.stringify(url) + ',').join('\n  '))
      .replace(/const CACHE = '([^']+)';/, (_, nombre) => `const CACHE = '${nombre}-${version}';`)
      // Las URLs con version de este despliegue: al activarse, el service
      // worker borra de su cache estable las que ya no se usan.
      .replace(/const VIGENTES = \[\];/, `const VIGENTES = ${JSON.stringify([...mapa].map(([r]) => conVersion(r)))};`)
      .replace(/'(\/assets\/[^'?]+\.(?:js|css))'/g, (_, ruta) => `'${conVersion(ruta)}'`);
    fs.writeFileSync(sw, codigo);
  }
}

/**
 * El CSS publicado sin comentarios, sangrias ni lineas en blanco: app.css baja
 * de 66 a 48 KB comprimido, y es lo que bloquea el primer pintado de cada
 * pagina. Sin minificador: solo lo que se puede quitar sin entender el CSS.
 * Va despues de las huellas, que salen del fuente.
 */
function aligerarCss(destino) {
  for (const css of ficheros(path.join(destino, 'assets'), '.css')) {
    // Leaflet se verifica con SRI. Sus bytes deben coincidir con el original.
    if (css.includes(path.sep + 'vendor' + path.sep)) continue;
    fs.writeFileSync(css, cssLigero(fs.readFileSync(css, 'utf8')));
  }
}

/**
 * Quita los comentarios recorriendo el CSS: lo que va entre comillas es texto
 * (un "/*" en un `content` no es un comentario) y se copia tal cual. Despues,
 * sangrias, espacios al final y lineas en blanco. Pura.
 */
function cssLigero(codigo) {
  let salida = '';
  let i = 0;
  while (i < codigo.length) {
    const c = codigo[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < codigo.length && codigo[j] !== c && codigo[j] !== '\n') j += codigo[j] === '\\' ? 2 : 1;
      salida += codigo.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && codigo[i + 1] === '*') {
      const fin = codigo.indexOf('*/', i + 2);
      i = fin < 0 ? codigo.length : fin + 2;
    } else {
      salida += c;
      i += 1;
    }
  }
  return salida.replace(/^[ \t]+/gm, '').replace(/[ \t]+$/gm, '').replace(/\n{2,}/g, '\n');
}

/**
 * El JS publicado, minificado con esbuild fichero a fichero: sin empaquetar,
 * asi que cada modulo sigue en su URL con su huella (las precargas, el service
 * worker y los import() no cambian). Sin `format`, esbuild no renombra lo de
 * nivel superior ni toca los import/export: solo comentarios, espacios y
 * nombres locales. Va al final, cuando los imports ya llevan su version.
 *
 * Fuera: vendor y ocr (ya vienen minificados) y lo que no sea de assets (el
 * service worker se queda legible: es pequeño y se comprueba como texto). Sin esbuild instalado (una copia local sin `npm ci`) se
 * avisa y se publica sin minificar: la web funciona igual.
 */
function minificarJs(destino) {
  let esbuild;
  try { esbuild = require('esbuild'); } catch {
    console.warn('Sin esbuild: el JS se publica sin minificar (npm ci para tenerlo).');
    return 0;
  }
  const lista = ficheros(path.join(destino, 'assets'), '.js')
    .filter((f) => !f.includes(`${path.sep}vendor${path.sep}`) && !f.includes(`${path.sep}ocr${path.sep}`));
  for (const js of lista) {
    const { code } = esbuild.transformSync(fs.readFileSync(js, 'utf8'), {
      loader: 'js', minify: true, legalComments: 'none', charset: 'utf8', target: 'es2020',
    });
    fs.writeFileSync(js, code);
  }
  return lista.length;
}

function contar(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .reduce((n, e) => n + (e.isDirectory() ? contar(path.join(dir, e.name)) : 1), 0);
}

if (require.main === module) {
  const { abierta, ficheros } = construir();
  console.log(abierta
    ? `Web ABIERTA: ${ficheros} ficheros en _site/.`
    : `Web CERRADA por obras (WEB_ABIERTA no es "si"): ${ficheros} ficheros en _site/.`);
}

module.exports = { construir, grafoDeModulos, aligerarCss, cssLigero, minificarJs, REDIRECCIONES, NO_SE_PUBLICA, publicable };
