import { vaciarCache } from './cache.js';

// Solo un gesto nuevo en el borde superior. El desplazamiento normal, la
// inercia del trackpad y las hojas con desplazamiento propio se conservan.
export function activarActualizacion() {
  const umbral = 94;
  const aviso = document.createElement('div');
  aviso.className = 'tirar-actualizar';
  aviso.setAttribute('role', 'status');
  aviso.hidden = true;
  document.body.append(aviso);
  document.documentElement.classList.add('con-actualizacion');

  let inicio, distancia = 0, cargando = false, espera;
  let ultimoScroll = -Infinity;
  window.addEventListener('scroll', () => { ultimoScroll = performance.now(); }, { passive: true });

  function disponible(objetivo) {
    return !cargando && scrollY <= 0 && navigator.onLine
      && !document.body.classList.contains('en-paso')
      && !document.querySelector('[role="dialog"]:not(.oculto), dialog[open], .pantalla-veredicto')
      && !objetivo.closest('input,textarea,select,form,[contenteditable],.hoja,.hoja-mapa,#mapa,.nav-inf,.lateral,.capa-ficha-clan')
      && !document.querySelector('textarea:focus, input:focus, [contenteditable]:focus, #recuperar-perfil:not(.oculto)');
  }

  function pintar(d) {
    distancia = Math.max(0, d);
    aviso.hidden = distancia < 10;
    const texto = distancia >= umbral ? 'Suelta para actualizar' : 'Tira para actualizar';
    if (aviso.textContent !== texto) aviso.textContent = texto;
    aviso.style.setProperty('--avance', Math.min(1, distancia / umbral));
  }

  function terminar(cancelar = false) {
    clearTimeout(espera);
    inicio = null;
    if (cargando) return;
    if (cancelar || distancia < umbral || scrollY > 0 || !navigator.onLine) {
      distancia = 0;
      aviso.hidden = true;
      return;
    }
    cargando = true;
    aviso.textContent = 'Actualizando…';
    aviso.classList.add('en-curso');
    // La copia offline permanece disponible si la red falla durante la recarga.
    vaciarCache();
    location.reload();
  }

  document.addEventListener('touchstart', (e) => {
    terminar(true);
    if (e.touches.length !== 1 || !disponible(e.target)) return;
    const { clientX: x, clientY: y } = e.touches[0];
    if (x > 24 && x < innerWidth - 24) inicio = { x, y };
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!inicio) return;
    if (e.touches.length !== 1 || scrollY > 0) return terminar(true);
    const dx = Math.abs(e.touches[0].clientX - inicio.x);
    const dy = e.touches[0].clientY - inicio.y;
    if (dy < -5 || (dx > 10 && dx > dy)) return terminar(true);
    pintar(dy);
  }, { passive: true });
  document.addEventListener('touchend', () => { if (inicio) terminar(); });
  document.addEventListener('touchcancel', () => terminar(true));
  window.addEventListener('blur', () => terminar(true));
  window.addEventListener('offline', () => terminar(true));

  document.addEventListener('wheel', (e) => {
    if (inicio || cargando) return;
    if (e.ctrlKey || e.deltaY >= 0 || Math.abs(e.deltaX) > -e.deltaY
        || !disponible(e.target) || performance.now() - ultimoScroll < 300) return terminar(true);
    clearTimeout(espera);
    const pixeles = -e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1);
    pintar(distancia + Math.min(42, pixeles / 3));
    if (distancia >= umbral) terminar();
    else espera = setTimeout(() => terminar(true), 350);
  }, { passive: true });
}
