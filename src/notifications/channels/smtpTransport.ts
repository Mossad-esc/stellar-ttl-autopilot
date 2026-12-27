import net from "node:net";
import tls from "node:tls";
import type { EmailMessage, EmailTransport } from "./email";

export interface SmtpTransportConfig {
  host: string;
  port: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  timeoutMs?: number;
}

/**
 * Minimal zero-dependency SMTP transport supporting plain/TLS sockets and AUTH PLAIN.
 */
export class SmtpEmailTransport implements EmailTransport {
  constructor(private readonly config: SmtpTransportConfig) {}

  async sendMail(message: EmailMessage): Promise<void> {
    const socket = await this.connect();
    try {
      await this.readResponse(socket, 220);
      await this.command(socket, `EHLO stellar-ttl-autopilot`, 250);

      if (this.config.user && this.config.pass) {
        const token = Buffer.from(`\0${this.config.user}\0${this.config.pass}`).toString("base64");
        await this.command(socket, `AUTH PLAIN ${token}`, 235);
      }

      await this.command(socket, `MAIL FROM:<${message.from}>`, 250);
      for (const recipient of message.to) {
        await this.command(socket, `RCPT TO:<${recipient}>`, 250);
      }
      await this.command(socket, "DATA", 354);

      const payload = [
        `From: ${message.from}`,
        `To: ${message.to.join(", ")}`,
        `Subject: ${message.subject}`,
        `MIME-Version: 1.0`,
        `Content-Type: text/plain; charset=utf-8`,
        "",
        message.text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, ".."),
        ".",
      ].join("\r\n");

      await this.command(socket, payload, 250);
      await this.command(socket, "QUIT", 221);
    } finally {
      socket.destroy();
    }
  }

  private connect(): Promise<net.Socket | tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const timeout = this.config.timeoutMs ?? 10_000;
      const socket = this.config.secure
        ? tls.connect({ host: this.config.host, port: this.config.port })
        : net.connect({ host: this.config.host, port: this.config.port });

      socket.setTimeout(timeout);
      const onError = (err: Error) => reject(err);
      socket.once("error", onError);
      socket.once("timeout", () => reject(new Error("SMTP connection timed out")));
      socket.once(this.config.secure ? "secureConnect" : "connect", () => {
        socket.removeListener("error", onError);
        resolve(socket);
      });
    });
  }

  private async command(
    socket: net.Socket | tls.TLSSocket,
    cmd: string,
    expectedCode: number,
  ): Promise<string> {
    socket.write(`${cmd}\r\n`);
    return this.readResponse(socket, expectedCode);
  }

  private readResponse(socket: net.Socket | tls.TLSSocket, expectedCode: number): Promise<string> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\r\n").filter(Boolean);
        const last = lines[lines.length - 1];
        // Complete SMTP response ends with "<3-digit-code> <text>"
        if (last && /^\d{3} /.test(last)) {
          socket.removeListener("data", onData);
          const code = Number(last.slice(0, 3));
          if (code !== expectedCode) {
            reject(new Error(`SMTP error: expected ${expectedCode}, got "${last}"`));
            return;
          }
          resolve(buffer);
        }
      };
      socket.on("data", onData);
      socket.once("error", reject);
    });
  }
}
