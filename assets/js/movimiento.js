const reducido = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function deslizar(panel, direccion) {
  if (!direccion || reducido()) return;
  panel.getAnimations().filter((a) => a.id === 'entrada').forEach((a) => a.cancel());
  panel.animate([{ translate: `${direccion * 22}px 0`, opacity: .65 }, { translate: '0', opacity: 1 }],
    { id: 'entrada', duration: 185, easing: 'ease-out' });
}

// El desplazamiento vertical sigue siendo nativo. Solo se estira la lista en los extremos.
export function gestos(lista, cambiar) {
  let inicio;
  const soltar = () => {
    inicio = null;
    lista.style.translate = '';
    lista.classList.remove('arrastrando');
  };
  lista.addEventListener('touchstart', (e) => {
    soltar();
    if (e.touches.length !== 1 || e.target.closest('input,select,textarea,.chips-ranking,[role="dialog"]')) return;
    const { clientX: x, clientY: y } = e.touches[0];
    if (x > 28 && x < innerWidth - 28) inicio = { x, y, scroll: scrollY };
  }, { passive: true });
  lista.addEventListener('touchmove', (e) => {
    if (!inicio || e.touches.length !== 1) return soltar();
    const dy = e.touches[0].clientY - inicio.y;
    const borde = dy > 0 ? inicio.scroll <= 0 : inicio.scroll + innerHeight >= document.documentElement.scrollHeight - 1;
    if (!reducido() && borde && Math.abs(dy) > Math.abs(e.touches[0].clientX - inicio.x)) {
      lista.classList.add('arrastrando');
      lista.style.translate = `0 ${18 * Math.tanh(dy / 100)}px`;
    }
  }, { passive: true });
  lista.addEventListener('touchcancel', soltar);
  lista.addEventListener('touchend', (e) => {
    if (!inicio) return;
    const dx = e.changedTouches[0].clientX - inicio.x;
    const dy = e.changedTouches[0].clientY - inicio.y;
    soltar();
    if (Math.abs(dx) > Math.max(60, Math.abs(dy) * 2)) cambiar(-Math.sign(dx));
  });
}

export function animarOrden(lista) {
  if (reducido()) return () => {};
  const anteriores = new Map();
  for (const fila of lista.querySelectorAll('.fila-ranking[data-piloto]')) {
    const y = fila.getBoundingClientRect().top;
    if (y > -80 && y < innerHeight) anteriores.set(fila.dataset.piloto, y);
  }
  return () => {
    if (!anteriores.size) return;
    for (const fila of lista.querySelectorAll('.fila-ranking[data-piloto]')) {
      const y = anteriores.get(fila.dataset.piloto);
      if (y === undefined) continue;
      const delta = y - fila.getBoundingClientRect().top;
      if (delta && Math.abs(delta) < innerHeight) fila.animate(
        [{ translate: `0 ${delta}px` }, { translate: '0' }], { duration: 240, easing: 'ease-out' });
    }
  };
}

const frames = new WeakMap();
export function contar(nodo, desde, hasta) {
  if (!nodo || reducido() || desde === hasta) return;
  cancelAnimationFrame(frames.get(nodo));
  const inicio = performance.now();
  function paso(t) {
    if (!nodo.isConnected) return;
    const resto = Math.max(0, 1 - (t - inicio) / 360);
    nodo.textContent = String(Math.round(hasta + (desde - hasta) * resto ** 3));
    if (resto) frames.set(nodo, requestAnimationFrame(paso));
  }
  frames.set(nodo, requestAnimationFrame(paso));
}

export function particulas(nodo) {
  if (reducido() || !nodo?.isConnected) return;
  const r = nodo.getBoundingClientRect();
  for (let i = 0; i < 12; i++) {
    const punto = document.createElement('i');
    punto.className = 'particula';
    punto.style.left = r.left + r.width / 2 + 'px';
    punto.style.top = r.top + r.height / 2 + 'px';
    document.body.append(punto);
    const a = i * Math.PI / 6;
    const d = 48 + (i % 3) * 14;
    const anim = punto.animate([{ opacity: 1 }, {
      translate: `${d * Math.cos(a)}px ${d * Math.sin(a)}px`, opacity: 0,
    }], { duration: 480, easing: 'ease-out' });
    anim.oncancel = anim.onfinish = () => punto.remove();
  }
}

// La confirmación por teclado o lector de pantalla conserva la comprobación escrita.
export function mantener(boton, confirmar) {
  let inicio = null;
  const cancelar = () => {
    inicio = null;
    boton.classList.remove('manteniendo');
  };
  boton.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0 || boton.disabled) return;
    inicio = performance.now();
    boton.classList.add('manteniendo');
  });
  for (const evento of ['pointerleave', 'pointercancel', 'blur']) boton.addEventListener(evento, cancelar);
  boton.addEventListener('pointerup', (e) => {
    const r = boton.getBoundingClientRect();
    const completo = inicio !== null && performance.now() - inicio >= 1000;
    cancelar();
    if (completo && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) confirmar();
  });
  boton.addEventListener('click', (e) => {
    if (e.detail === 0 && !boton.disabled) confirmar();
  });
}
