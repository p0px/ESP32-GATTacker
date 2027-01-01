import assert from "node:assert/strict";
import test from "node:test";
import { startBoardSocket } from "../src/components/BLE/boardSocket.js";

test("remounts replace closing sockets and ignore stale events and retry timers", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [], received = [];
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    close() { this.readyState = 2; }
  }
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { globalThis.WebSocket = previousSocket; });
  const target = { location: { href: "http://1.3.3.7/remote" } };
  const handlers = { onOpen: () => received.push("open"), onMessage: () => received.push("message"),
    onClose: () => received.push("close"), onError: () => received.push("error") };

  const firstCleanup = startBoardSocket(handlers, target);
  firstCleanup();
  const secondCleanup = startBoardSocket(handlers, target);
  assert.equal(sockets.length, 2);
  assert.equal(target.socket, sockets[1]);
  assert.equal(sockets[1].url, "ws://1.3.3.7/ws");
  sockets[0].onopen(); sockets[0].onmessage({}); sockets[0].onclose(); sockets[0].onerror();
  assert.deepEqual(received, []);
  sockets[1].onopen();
  sockets[1].onclose();
  t.mock.timers.tick(500);
  assert.equal(sockets.length, 3);
  assert.equal(target.socket, sockets[2]);
  secondCleanup();
  sockets[2].onclose();
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 3);
  assert.equal(target.socket, undefined);
  assert.deepEqual(received, ["open", "close"]);

  const thirdCleanup = startBoardSocket(handlers, target);
  sockets[3].onclose();
  thirdCleanup();
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 4);
});
