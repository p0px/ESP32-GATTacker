// Each mount owns its socket and retry timer, including StrictMode remounts.
export function startBoardSocket(handlers, target = window) {
  let disposed = false, socket, reconnectTimer;
  const connect = () => {
    if (disposed) return;
    const url = new URL("/ws", target.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const current = new WebSocket(url.href);
    socket = target.socket = current;
    const active = () => !disposed && socket === current && target.socket === current;
    current.onopen = event => { if (active()) handlers.onOpen(event); };
    current.onmessage = event => { if (active()) handlers.onMessage(event); };
    current.onerror = event => { if (active()) handlers.onError(event); };
    current.onclose = event => {
      if (!active()) return;
      handlers.onClose(event);
      reconnectTimer = setTimeout(connect, 500);
    };
  };
  connect();
  return () => {
    disposed = true;
    clearTimeout(reconnectTimer);
    if (target.socket === socket) delete target.socket;
    socket?.close();
  };
}
