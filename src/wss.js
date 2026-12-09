// 最小 WebSocket 客户端（只为语音合成服务服务：文本/二进制收发 + 不协商压缩）
//
// 为什么不直接用 Node 自带的 WebSocket：微软这个接口要看 Origin / Cookie(muid) / UA，
// 原生实现不允许自定义握手头，连上去就被 403。这里自己发 Upgrade 请求，完全可控。
import https from "node:https";
import crypto from "node:crypto";

export function connectWs(urlStr, headers = {}, timeoutMs = 10000) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: u.hostname,
      port: 443,
      path: u.pathname + u.search,
      method: "GET",
      headers: {
        Host: u.hostname,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    const timer = setTimeout(() => {
      req.destroy(new Error("ws handshake timeout"));
    }, timeoutMs);
    req.on("upgrade", (res, socket) => {
      clearTimeout(timer);
      resolve({ ...makeSocket(socket), status: 101, headers: res.headers });
    });
    req.on("response", (res) => {
      clearTimeout(timer);
      res.resume();
      reject(Object.assign(new Error(`handshake ${res.statusCode}`), { status: res.statusCode }));
    });
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

function makeSocket(socket) {
  let buf = Buffer.alloc(0);
  let pending = Buffer.alloc(0);

  const handlers = {};
  const emit = (type, payload) => handlers[type] && handlers[type](payload);

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      if (masked) offset += 4;
      if (buf.length < offset + len) return;

      let payload = buf.subarray(offset, offset + len);
      if (maskKey) {
        const copy = Buffer.from(payload);
        for (let i = 0; i < copy.length; i += 1) copy[i] ^= maskKey[i % 4];
        payload = copy;
      }
      buf = buf.subarray(offset + len);

      if (opcode === 0x8) {
        emit("close", { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005 });
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        sendFrame(socket, 0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;

      // 注意：微软这个接口的音频帧是一条条独立的非终结帧（FIN 位一直是 0），
      // 不能按标准 WebSocket 分片去等最后一个 FIN，否则一句都收不到。
      if (opcode === 0x2) {
        emit("binary", payload);
        continue;
      }
      pending = Buffer.concat([pending, payload]);
      if (fin) {
        const data = pending;
        pending = Buffer.alloc(0);
        emit("text", data);
      }
    }
  });

  socket.on("close", () => emit("close", { code: 0 }));
  socket.on("error", (e) => emit("error", e));

  return {
    on: (type, fn) => {
      handlers[type] = fn;
    },
    sendText: (s) => sendFrame(socket, 0x1, Buffer.from(s, "utf8")),
    close: () => {
      try {
        sendFrame(socket, 0x8, Buffer.alloc(0));
      } catch {}
      socket.end();
    },
  };
}

function sendFrame(socket, opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  const mask = crypto.randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
  socket.write(Buffer.concat([header, mask, body]));
}
