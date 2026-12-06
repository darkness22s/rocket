// Live screen viewer for desktop VMs. Streams the VM's X display through the daemon's WebSocket relay
// and drives it with noVNC's client (vendor/novnc, MPL-2.0 / MIT, see vendor/novnc/LICENSE.txt).
//
// Cursor lock: clicking the view requests the browser's Pointer Lock. While locked, the real mouse only
// reports relative movement, so this module keeps a virtual cursor inside the VM screen and feeds noVNC
// synthetic mouse events at that position. Esc releases the lock (the browser handles it).
import RFB from './vendor/novnc/core/rfb.js';

let rfb = null;
let container = null;
let virtual = { x: 0, y: 0 };
let locked = false;

function canvas() {
  // noVNC keeps its drawing canvas on the instance. Its mouse handlers listen on it.
  return rfb && rfb._canvas;
}

function clamp(v, max) {
  return Math.max(0, Math.min(max, v));
}

function dispatchMouse(type, init) {
  const c = canvas();
  if (!c) return;
  const r = c.getBoundingClientRect();
  c.dispatchEvent(new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: r.left + virtual.x,
    clientY: r.top + virtual.y,
    button: init.button || 0,
    buttons: init.buttons || 0,
  }));
}

function onMouseMove(e) {
  if (!locked) return;
  const c = canvas();
  if (!c) return;
  const r = c.getBoundingClientRect();
  virtual.x = clamp(virtual.x + e.movementX, r.width);
  virtual.y = clamp(virtual.y + e.movementY, r.height);
  dispatchMouse('mousemove', { buttons: e.buttons });
}

function onMouseButton(e) {
  if (!locked) return;
  dispatchMouse(e.type, { button: e.button, buttons: e.buttons });
}

function onWheel(e) {
  if (!locked) return;
  const c = canvas();
  if (!c) return;
  e.preventDefault();
  c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: e.deltaX, deltaY: e.deltaY }));
}

function onLockChange() {
  locked = !!container && document.pointerLockElement === container;
  if (container) container.classList.toggle('locked', locked);
  if (locked && canvas()) {
    const r = canvas().getBoundingClientRect();
    virtual = { x: r.width / 2, y: r.height / 2 };
  }
}

function onContainerClick() {
  if (!locked && container) container.requestPointerLock();
}

function attachListeners() {
  container.addEventListener('click', onContainerClick);
  document.addEventListener('pointerlockchange', onLockChange);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mousedown', onMouseButton, true);
  document.addEventListener('mouseup', onMouseButton, true);
  document.addEventListener('wheel', onWheel, { passive: false });
}

function detachListeners() {
  if (container) container.removeEventListener('click', onContainerClick);
  document.removeEventListener('pointerlockchange', onLockChange);
  document.removeEventListener('mousemove', onMouseMove);
  document.removeEventListener('mousedown', onMouseButton, true);
  document.removeEventListener('mouseup', onMouseButton, true);
  document.removeEventListener('wheel', onWheel);
}

// Opens the live view inside `target`. `wsUrl` is the daemon's /vms/{name}/screen WebSocket,
// `password` is the per-VM VNC password from /vms/{name}/screen-info. Calls onStatus(text, isError).
function open(target, { wsUrl, password, onStatus }) {
  close();
  container = target;
  container.hidden = false;
  container.tabIndex = 0;
  onStatus && onStatus('Connecting to the screen…', false);

  rfb = new RFB(container, wsUrl, { credentials: { password } });
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.viewOnly = false;
  rfb.addEventListener('connect', () => onStatus && onStatus('Live. Click the screen to take control; Esc to release.', false));
  rfb.addEventListener('disconnect', (e) => {
    onStatus && onStatus(e.detail.clean ? 'Screen stream ended.' : 'Screen stream lost.', !e.detail.clean);
  });
  rfb.addEventListener('securityfailure', (e) => onStatus && onStatus(`Screen refused the connection (${e.detail.reason}).`, true));
  attachListeners();
}

function close() {
  detachListeners();
  if (document.pointerLockElement && container && document.pointerLockElement === container) {
    document.exitPointerLock();
  }
  if (rfb) {
    rfb.disconnect();
    rfb = null;
  }
  if (container) {
    container.hidden = true;
    container.classList.remove('locked');
    container.innerHTML = '';
    container = null;
  }
  locked = false;
}

window.VmScreen = { open, close };
export { open, close };
