// renderer ↔ host 的本地 WebSocket 传输。
// 帧协议与 apps/desktop/src/shim/frame-protocol.js 逐字节同形：每帧一个 JSON 对象 + LF。
// 协议文档：docs/protocols/desktop-actions.md
import { WebSocketServer } from "ws";

export function createBroadcastHub() {
  let eventSink = null;
  let terminalSink = null;
  return {
    attach({ event, terminal }) {
      eventSink = event ?? eventSink;
      terminalSink = terminal ?? terminalSink;
    },
    broadcast(event) {
      eventSink?.(event);
    },
    broadcastTerminal(event) {
      terminalSink?.(event);
    },
  };
}

export async function startWsServer({ port, token, onCall, onFireAndForget, broadcastHub, onClientReady }) {
  const wss = new WebSocketServer({ port, host: "127.0.0.1", maxPayload: 8 * 1024 * 1024 });
  const clients = new Set();

  wss.on("connection", (socket, req) => {
    let urlToken = null;
    try {
      urlToken = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("token");
    } catch {
      socket.close(1002, "bad url");
      return;
    }
    // URL token is optional; the authoritative auth is the hello frame below.
    if (urlToken !== null && urlToken !== token) {
      socket.close(4001, "bad token");
      return;
    }
    let helloed = false;
    const helloTimer = setTimeout(() => {
      if (!helloed) socket.close(4001, "hello timeout");
    }, 5000);
    socket.on("error", () => {
      clients.delete(socket);
      socket.terminate();
    });
    socket.on("message", (data) => {
      for (const line of data.toString().split("\n")) {
        if (line.trim() === "") continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          socket.close(1007, "bad frame");
          return;
        }
        if (!helloed) {
          if (frame.type !== "hello" || frame.token !== token) {
            socket.close(4001, "bad hello");
            return;
          }
          helloed = true;
          clearTimeout(helloTimer);
          if (clients.size >= 8) {
            socket.close(1013, "too many clients");
            return;
          }
          clients.add(socket);
          socket.isAlive = true;
          socket.on("pong", () => {
            socket.isAlive = true;
          });
          onClientReady?.((event) => {
            if (socket.readyState === 1) socket.send(JSON.stringify({ event }) + "\n");
          });
          continue;
        }
        if (frame.id === 0) {
          onFireAndForget?.(frame.action, frame.params ?? {});
          continue;
        }
        if (typeof frame.id !== "number" && typeof frame.id !== "string") {
          socket.close(1008, "bad frame");
          return;
        }
        Promise.resolve()
          .then(() => onCall(frame.action, frame.params ?? {}))
          .then((result) => {
            if (socket.readyState === 1) socket.send(JSON.stringify({ id: frame.id, ok: true, result }) + "\n");
          })
          .catch((error) => {
            if (socket.readyState === 1) {
              const payload = { id: frame.id, ok: false, error: { code: error?.code ?? "INTERNAL", message: String(error?.message ?? error) } };
              socket.send(JSON.stringify(payload) + "\n");
            }
          });
      }
    });
    socket.on("close", () => {
      clearTimeout(helloTimer);
      clients.delete(socket);
    });
  });

  // 半开连接（睡眠/断网后）靠 ping/pong 心跳清理，否则 renderer 会永久卡在"等待"。
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30000);
  wss.on("close", () => clearInterval(heartbeat));

  broadcastHub.attach({
    event: (event) => sendAll(clients, { event }),
    terminal: (event) => sendAll(clients, { terminalEvent: event }),
  });

  await new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
  const address = wss.address();
  return {
    port: address && typeof address === "object" ? address.port : port,
    token,
    async close() {
      for (const client of clients) client.close();
      const force = setTimeout(() => {
        for (const client of clients) client.terminate();
      }, 1000);
      await new Promise((resolve) => wss.close(() => resolve()));
      clearTimeout(force);
    },
  };
}

function sendAll(clients, frame) {
  const line = JSON.stringify(frame) + "\n";
  for (const client of clients) {
    if (client.readyState === 1 && client.bufferedAmount < 8 * 1024 * 1024) client.send(line);
  }
}
