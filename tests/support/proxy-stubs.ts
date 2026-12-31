/**
 * 本地回环代理/目标测试桩（T1 §4.5；仅测试用，不访问外网、不使用真实代理凭据）。
 * 自签证书 fixture 位于 `tests/fixtures/proxy/`，仅用于 TLS 校验与 SNI 行为验证。
 */
import * as net from "node:net";
import * as tls from "node:tls";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type TargetRequestRecord = {
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyLen: number;
  sha256: string;
};

export type ProxyRequestRecord = { line: string; headers: Record<string, string> };
export type ConnectTargetRecord = { raw: string; host: string; port: number; headers: Record<string, string> };

export type SocksRecord = {
  greetings: number[][];
  auths: Array<{ user: string; pass: string }>;
  cmds: Array<{ cmd: number; atyp: number; host: string; port: number }>;
  replies: number[];
};

export type Recorded = {
  proxyConnections: number;
  openConnections: number;
  proxyRequests: ProxyRequestRecord[];
  connectTargets: ConnectTargetRecord[];
  socks: SocksRecord[];
  targetRequests: TargetRequestRecord[];
  tlsServernames: Array<string | undefined>;
};

export function makeRecorded(): Recorded {
  return {
    proxyConnections: 0,
    openConnections: 0,
    proxyRequests: [],
    connectTargets: [],
    socks: [],
    targetRequests: [],
    tlsServernames: [],
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function binaryPatternByte(index: number): number {
  return (index * 31 + 7) & 0xff;
}

export function binaryPayload(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = binaryPatternByte(index);
  return bytes;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function byteAt(buffer: Buffer, index: number): number {
  return buffer[index] ?? 0;
}

export type TargetStub = { url: string; close: () => Promise<void> };

async function handleTargetRequest(rec: Recorded, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/slow") {
    const ms = Number(url.searchParams.get("ms") ?? "300");
    await Bun.sleep(ms);
  }
  const method = request.method;
  if (url.pathname === "/stream") {
    const count = Number(url.searchParams.get("n") ?? "4");
    const delay = Number(url.searchParams.get("delay") ?? "15");
    rec.targetRequests.push({
      method,
      url: `${url.pathname}${url.search}`,
      headers: headersToRecord(request.headers),
      bodyLen: 0,
      sha256: "",
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let index = 0; index < count; index += 1) {
          controller.enqueue(encoder.encode(`chunk-${index};`));
          await Bun.sleep(delay);
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/plain", "x-stream": "1" } });
  }
  if (url.pathname === "/binary") {
    const size = Number(url.searchParams.get("size") ?? "65536");
    const bytes = binaryPayload(size);
    rec.targetRequests.push({
      method,
      url: `${url.pathname}${url.search}`,
      headers: headersToRecord(request.headers),
      bodyLen: 0,
      sha256: sha256Hex(bytes),
    });
    return new Response(new Blob([new Uint8Array(bytes)]), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-length": String(size) },
    });
  }
  if (url.pathname === "/status") {
    const code = Number(url.searchParams.get("code") ?? "500");
    rec.targetRequests.push({
      method,
      url: `${url.pathname}${url.search}`,
      headers: headersToRecord(request.headers),
      bodyLen: 0,
      sha256: "",
    });
    return new Response(JSON.stringify({ code }), { status: code, headers: { "content-type": "application/json" } });
  }
  if (url.pathname === "/cookies") {
    rec.targetRequests.push({
      method,
      url: `${url.pathname}${url.search}`,
      headers: headersToRecord(request.headers),
      bodyLen: 0,
      sha256: "",
    });
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  const body = new Uint8Array(await request.arrayBuffer());
  const entry: TargetRequestRecord = {
    method,
    url: `${url.pathname}${url.search}`,
    headers: headersToRecord(request.headers),
    bodyLen: body.byteLength,
    sha256: sha256Hex(body),
  };
  rec.targetRequests.push(entry);
  return Response.json(entry);
}

export function startHttpTarget(rec: Recorded): TargetStub {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => handleTargetRequest(rec, request),
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.stop(true);
    },
  };
}

export type HttpsTargetFiles = { cert: string; key: string };
export type HttpsTargetStub = { port: number; close: () => Promise<void> };

export async function startHttpsTarget(
  rec: Recorded,
  files: HttpsTargetFiles = { cert: "test-cert.pem", key: "test-key.pem" },
): Promise<HttpsTargetStub> {
  const cert = readFileSync(new URL(`../fixtures/proxy/${files.cert}`, import.meta.url), "utf8");
  const key = readFileSync(new URL(`../fixtures/proxy/${files.key}`, import.meta.url), "utf8");
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const tlsSocket = new tls.TLSSocket(socket, {
      isServer: true,
      key,
      cert,
      SNICallback: (servername, callback) => {
        rec.tlsServernames.push(servername);
        callback(null, undefined);
      },
    });
    tlsSocket.on("error", () => undefined);
    let buf = Buffer.alloc(0);
    let handled = false;
    tlsSocket.on("data", (chunk: Buffer) => {
      if (handled) return;
      buf = Buffer.concat([buf, chunk]);
      const headEnd = buf.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const lines = buf.subarray(0, headEnd).toString("utf8").split("\r\n");
      const [method = "GET", url = "/"] = (lines[0] ?? "").split(" ");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      const contentLength = Number(headers["content-length"] ?? "0");
      if (buf.length < headEnd + 4 + contentLength) return;
      handled = true;
      const body = buf.subarray(headEnd + 4, headEnd + 4 + contentLength);
      const entry: TargetRequestRecord = {
        method,
        url,
        headers,
        bodyLen: body.byteLength,
        sha256: sha256Hex(body),
      };
      rec.targetRequests.push(entry);
      const payload = Buffer.from(JSON.stringify(entry), "utf8");
      const response = Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`, "latin1"),
        payload,
      ]);
      tlsSocket.write(response);
      tlsSocket.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type ProxyStub = { port: number; rec: Recorded; close: () => Promise<void> };

export type SocksMode =
  | "ok"
  | "reject-auth"
  | "reject-connect"
  | "stall"
  | "malformed"
  | "malformed-auth-reply"
  | "malformed-reply"
  | "malformed-atyp"
  | "close"
  | "greet-0xff"
  | "select-auth";

export type SocksOptions = { auth?: { username: string; password: string }; mode?: SocksMode };

function resolveLoopbackHost(host: string): string {
  return host === "localhost" ? "127.0.0.1" : host;
}

export function startSocks5(options: SocksOptions = {}): Promise<ProxyStub> {
  const rec = makeRecorded();
  const mode = options.mode ?? "ok";
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    rec.proxyConnections += 1;
    rec.openConnections += 1;
    client.on("error", () => undefined);
    const entry: SocksRecord = { greetings: [], auths: [], cmds: [], replies: [] };
    rec.socks.push(entry);
    let buf = Buffer.alloc(0);
    let state: "greeting" | "auth" | "request" | "pipe" = "greeting";
    let remote: net.Socket | null = null;
    const send = (data: Buffer | string): void => {
      if (!client.destroyed) client.write(data);
    };
    const fail = (rep: number): void => {
      entry.replies.push(rep);
      send(Buffer.from([5, rep, 0, 1, 0, 0, 0, 0, 0, 0]));
      client.end();
    };
    client.on("close", () => {
      rec.openConnections -= 1;
      sockets.delete(client);
      if (remote !== null) remote.destroy();
    });

    const handleGreeting = (): boolean => {
      if (buf.length < 2) return false;
      const count = byteAt(buf, 1);
      if (buf.length < 2 + count) return false;
      const methods: number[] = [];
      for (let index = 0; index < count; index += 1) methods.push(byteAt(buf, 2 + index));
      entry.greetings.push(methods);
      buf = buf.subarray(2 + count);
      if (mode === "close") {
        client.destroy();
        return false;
      }
      if (mode === "stall") return false;
      if (mode === "malformed") {
        send(Buffer.from("GARBAGE\r\n"));
        client.end();
        return false;
      }
      if (mode === "greet-0xff") {
        send(Buffer.from([5, 0xff]));
        client.end();
        return false;
      }
      if (mode === "select-auth") {
        send(Buffer.from([5, 0x02]));
        state = "auth";
        return true;
      }
      const want = options.auth !== undefined ? 0x02 : 0x00;
      if (!methods.includes(want)) {
        send(Buffer.from([5, 0xff]));
        client.end();
        return false;
      }
      send(Buffer.from([5, want]));
      state = want === 0x02 ? "auth" : "request";
      return true;
    };

    const handleAuth = (): boolean => {
      if (buf.length < 2) return false;
      const userLength = byteAt(buf, 1);
      if (buf.length < 2 + userLength + 1) return false;
      const passLength = byteAt(buf, 2 + userLength);
      if (buf.length < 2 + userLength + 1 + passLength) return false;
      const user = buf.subarray(2, 2 + userLength).toString("utf8");
      const pass = buf.subarray(2 + userLength + 1, 2 + userLength + 1 + passLength).toString("utf8");
      buf = buf.subarray(2 + userLength + 1 + passLength);
      entry.auths.push({ user, pass });
      const expected = options.auth;
      const mismatch = expected !== undefined && (user !== expected.username || pass !== expected.password);
      if (mode === "reject-auth" || mismatch) {
        send(Buffer.from([1, 1]));
        client.end();
        return false;
      }
      if (mode === "malformed-auth-reply") {
        send(Buffer.from([2, 0]));
        client.end();
        return false;
      }
      send(Buffer.from([1, 0]));
      state = "request";
      return true;
    };

    const handleRequest = (): boolean => {
      if (buf.length < 4) return false;
      const cmd = byteAt(buf, 1);
      const atyp = byteAt(buf, 3);
      let host = "";
      let offset = 4;
      if (atyp === 1) {
        if (buf.length < 10) return false;
        host = [...buf.subarray(4, 8)].map((item) => String(item)).join(".");
        offset = 8;
      } else if (atyp === 3) {
        const length = byteAt(buf, 4);
        if (buf.length < 5 + length + 2) return false;
        host = buf.subarray(5, 5 + length).toString("utf8");
        offset = 5 + length;
      } else if (atyp === 4) {
        if (buf.length < 22) return false;
        const parts: string[] = [];
        for (let index = 0; index < 16; index += 2) parts.push(buf.readUInt16BE(4 + index).toString(16));
        host = parts.join(":");
        offset = 20;
      } else {
        client.destroy();
        return false;
      }
      const port = buf.readUInt16BE(offset);
      buf = buf.subarray(offset + 2);
      entry.cmds.push({ cmd, atyp, host, port });
      if (mode === "reject-connect") {
        fail(0x02);
        return false;
      }
      if (mode === "malformed-reply") {
        send(Buffer.from([4, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        client.end();
        return false;
      }
      if (mode === "malformed-atyp") {
        send(Buffer.from([5, 0, 0, 9, 0, 0, 0, 0, 0, 0]));
        client.end();
        return false;
      }
      if (cmd !== 1) {
        fail(0x07);
        return false;
      }
      const target = net.connect(port, resolveLoopbackHost(host), () => {
        entry.replies.push(0);
        send(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (buf.length > 0) target.write(buf);
        buf = Buffer.alloc(0);
        state = "pipe";
      });
      remote = target;
      sockets.add(target);
      target.on("error", () => {
        sockets.delete(target);
        if (!client.destroyed) fail(0x05);
      });
      target.on("data", (chunk) => send(chunk));
      target.on("end", () => {
        if (!client.destroyed) client.end();
      });
      target.on("close", () => {
        sockets.delete(target);
        if (!client.destroyed) client.end();
      });
      return true;
    };

    client.on("data", (chunk: Buffer) => {
      if (state === "pipe") {
        if (remote !== null) remote.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (state === "greeting" && !handleGreeting()) return;
      if (state === "auth" && !handleAuth()) return;
      if (state === "request") handleRequest();
    });
  });
  return new Promise<ProxyStub>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        rec,
        close: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

export type HttpProxyMode =
  | "ok"
  | "reject-407"
  | "reject-403"
  | "reject-502"
  | "stall"
  | "malformed"
  | "close"
  | "partial-close";

export type HttpProxyOptions = { auth?: { username: string; password: string }; mode?: HttpProxyMode };

function parseAuthority(raw: string): { host: string; port: number } {
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return { host: raw.slice(1, end), port: Number(raw.slice(end + 2)) };
  }
  const index = raw.lastIndexOf(":");
  return { host: raw.slice(0, index), port: Number(raw.slice(index + 1)) };
}

function parseHeaderLines(lines: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return headers;
}

export function startHttpProxy(options: HttpProxyOptions = {}): Promise<ProxyStub> {
  const rec = makeRecorded();
  const mode = options.mode ?? "ok";
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    rec.proxyConnections += 1;
    rec.openConnections += 1;
    client.on("error", () => undefined);
    let buf = Buffer.alloc(0);
    let state: "head" | "body" | "pipe" = "head";
    let remote: net.Socket | null = null;
    let pending: { method: string; url: URL; headers: Record<string, string>; bodyLength: number } | null = null;
    const send = (data: Buffer | string): void => {
      if (!client.destroyed) client.write(data);
    };
    const reply = (status: number, text: string, extraHeaders = ""): void => {
      send(Buffer.from(`HTTP/1.1 ${status} ${text}\r\n${extraHeaders}content-length: 0\r\nconnection: close\r\n\r\n`, "latin1"));
      client.end();
    };
    const attachRemote = (target: net.Socket, leftover: Buffer): void => {
      remote = target;
      sockets.add(target);
      target.on("data", (chunk) => send(chunk));
      target.on("end", () => {
        if (!client.destroyed) client.end();
      });
      target.on("close", () => {
        sockets.delete(target);
        if (!client.destroyed) client.end();
      });
      target.on("error", () => {
        sockets.delete(target);
        if (!client.destroyed) reply(502, "Bad Gateway");
      });
      state = "pipe";
      if (leftover.length > 0) target.write(leftover);
    };
    const forwardPlain = (body: Buffer): void => {
      const request = pending;
      if (request === null) return;
      state = "pipe";
      const target = net.connect(request.url.port === "" ? 80 : Number(request.url.port), resolveLoopbackHost(request.url.hostname.replace(/^\[|\]$/g, "")), () => {
        const headerLines = Object.entries(request.headers)
          .filter(([key]) => key !== "proxy-authorization" && key !== "proxy-connection")
          .map(([key, value]) => `${key}: ${value}`);
        const head = [`${request.method} ${request.url.pathname}${request.url.search} HTTP/1.1`, ...headerLines, "", ""].join("\r\n");
        target.write(head);
        if (body.length > 0) target.write(body);
        if (buf.length > 0) target.write(buf);
        buf = Buffer.alloc(0);
      });
      remote = target;
      sockets.add(target);
      target.on("data", (chunk) => send(chunk));
      target.on("end", () => {
        if (!client.destroyed) client.end();
      });
      target.on("close", () => {
        sockets.delete(target);
        if (!client.destroyed) client.end();
      });
      target.on("error", () => {
        sockets.delete(target);
        if (!client.destroyed) reply(502, "Bad Gateway");
      });
    };
    const handleHead = (rawHead: string): void => {
      const lines = rawHead.split("\r\n");
      const requestLine = lines[0] ?? "";
      const [method = "", target = "", version = "HTTP/1.1"] = requestLine.split(" ");
      const headers = parseHeaderLines(lines.slice(1));
      if (mode === "close") {
        client.destroy();
        return;
      }
      if (mode === "stall") return;
      if (mode === "malformed") {
        send(Buffer.from("NOT HTTP\r\n\r\n", "latin1"));
        client.end();
        return;
      }
      if (mode === "partial-close") {
        send(Buffer.from("HTTP/1.1 200 ", "latin1"));
        client.destroy();
        return;
      }
      const authHeader = headers["proxy-authorization"];
      let authorized = true;
      if (options.auth !== undefined) {
        const expected = `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`, "utf8").toString("base64")}`;
        authorized = authHeader === expected;
      }
      if (mode === "reject-407" || !authorized) {
        rec.proxyRequests.push({ line: requestLine, headers });
        reply(407, "Proxy Authentication Required", 'proxy-authenticate: Basic realm="test"\r\n');
        return;
      }
      const connectAuthority = method === "CONNECT" ? parseAuthority(target) : null;
      if (connectAuthority !== null) {
        rec.connectTargets.push({ raw: target, host: connectAuthority.host, port: connectAuthority.port, headers });
      }
      if (mode === "reject-403") {
        rec.proxyRequests.push({ line: requestLine, headers });
        reply(403, "Forbidden");
        return;
      }
      if (mode === "reject-502") {
        rec.proxyRequests.push({ line: requestLine, headers });
        reply(502, "Bad Gateway");
        return;
      }
      if (connectAuthority !== null) {
        const upstream = net.connect(connectAuthority.port, resolveLoopbackHost(connectAuthority.host));
        const onEarlyError = (): void => {
          sockets.delete(upstream);
          if (!client.destroyed) reply(502, "Bad Gateway");
        };
        upstream.on("error", onEarlyError);
        upstream.once("connect", () => {
          upstream.off("error", onEarlyError);
          send(Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "latin1"));
          if (buf.length > 0) upstream.write(buf);
          buf = Buffer.alloc(0);
          attachRemote(upstream, Buffer.alloc(0));
        });
        remote = upstream;
        sockets.add(upstream);
        state = "pipe";
        return;
      }
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        reply(400, "Bad Request");
        return;
      }
      rec.proxyRequests.push({ line: requestLine, headers });
      const contentLength = Number(headers["content-length"] ?? "0");
      pending = { method, url, headers, bodyLength: contentLength };
      if (contentLength > 0) {
        state = "body";
        return;
      }
      forwardPlain(Buffer.alloc(0));
    };
    client.on("data", (chunk: Buffer) => {
      if (state === "pipe") {
        if (remote !== null) remote.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (state === "head") {
          const headEnd = buf.indexOf("\r\n\r\n");
          if (headEnd < 0) return;
          const rawHead = buf.subarray(0, headEnd).toString("utf8");
          buf = buf.subarray(headEnd + 4);
          handleHead(rawHead);
          if (state === "head") return;
          if (state === "body" && pending !== null) {
            if (buf.length < pending.bodyLength) return;
            const body = buf.subarray(0, pending.bodyLength);
            buf = buf.subarray(pending.bodyLength);
            forwardPlain(body);
            return;
          }
          if (state === "pipe") return;
          continue;
        }
        if (state === "body" && pending !== null) {
          if (buf.length < pending.bodyLength) return;
          const body = buf.subarray(0, pending.bodyLength);
          buf = buf.subarray(pending.bodyLength);
          forwardPlain(body);
          return;
        }
        return;
      }
    });
    client.on("close", () => {
      rec.openConnections -= 1;
      sockets.delete(client);
      if (remote !== null) remote.destroy();
    });
  });
  return new Promise<ProxyStub>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        rec,
        close: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

/** 取一个已释放的本地端口，用于“代理不可达”反例。 */
export async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
