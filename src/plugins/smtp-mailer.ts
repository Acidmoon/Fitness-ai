import { randomBytes } from 'node:crypto';
import net, { type Socket } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import { Service, type Context } from 'cordis';
import { FitnessError } from '../contracts.ts';
import type { FitnessMailer, MailMessage } from '../mail-contracts.ts';

/**
 * Pure Node.js SMTP mailer plugin (`fitnessMailer`).
 *
 * Uses only `node:net` and `node:tls` (zero external dependencies). Supports
 * implicit TLS (port 465) and STARTTLS (port 587/25), `AUTH PLAIN` and
 * `AUTH LOGIN`, UTF-8 Base64 RFC 2047 headers, multipart `text/plain` +
 * `text/html` MIME bodies, CRLF dot-stuffing, strict socket timeouts, and full
 * socket cleanup on plugin dispose.
 */

export interface SmtpMailerConfig {
  readonly host?: string;
  readonly port?: number;
  readonly secure?: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly from?: string;
  readonly timeoutMs?: number;
  /** Default true for non-loopback hosts when `secure: false` so credentials never travel in cleartext. */
  readonly requireTls?: boolean;
  /** Optional TLS override (intended solely for self-signed loopback test servers). */
  readonly rejectUnauthorized?: boolean;
  readonly ehloDomain?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const HEADER_BREAK = /[\r\n\0]/;
const EMAIL_ADDRESS = /^[^\s<>@,"]+@[^\s<>@,"]+\.[^\s<>@,"]+$/;

export function isSmtpConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env.FITNESS_SMTP_HOST === 'string' && env.FITNESS_SMTP_HOST.trim().length > 0;
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return fallback;
}

function parsePort(value: unknown, fallback: number): number {
  const raw = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', 'FITNESS_SMTP_PORT 必须是 1–65535 的整数');
  }
  return raw;
}

/** Extracts envelope email address from either `user@example.com` or `Display Name <user@example.com>`. */
export function parseAddressHeader(raw: string): { readonly address: string; readonly displayName?: string } {
  if (HEADER_BREAK.test(raw)) {
    throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '邮件地址包含非法换行符');
  }
  const trimmed = raw.trim();
  const angle = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (angle) {
    const name = angle[1]!.trim().replace(/^"(.*)"$/, '$1').trim();
    const address = angle[2]!.trim();
    if (!EMAIL_ADDRESS.test(address)) {
      throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '发件人邮箱地址格式无效');
    }
    return name ? { address, displayName: name } : { address };
  }
  if (!EMAIL_ADDRESS.test(trimmed)) {
    throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '发件人邮箱地址格式无效');
  }
  return { address: trimmed };
}

/** Encodes a header value as RFC 2047 UTF-8 Base64 when non-ASCII characters are present. */
export function encodeMimeHeader(value: string): string {
  if (HEADER_BREAK.test(value)) {
    throw new FitnessError('INVALID_ARGUMENTS', '邮件头不得包含换行符');
  }
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function wrapBase64(text: string): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

/** RFC 5321 Section 4.5.2 transparency: prefix lines starting with `.` by an extra `.`. */
export function dotStuff(message: string): string {
  return message.replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
}

export function buildMimeMessage(
  fromHeader: string,
  fromAddress: string,
  message: MailMessage,
): string {
  if (HEADER_BREAK.test(message.to) || !EMAIL_ADDRESS.test(message.to.trim())) {
    throw new FitnessError('INVALID_ARGUMENTS', '收件人邮箱格式无效');
  }
  const to = message.to.trim();
  const domain = fromAddress.split('@')[1] ?? 'localhost';
  const messageId = `<${randomBytes(12).toString('hex')}@${domain}>`;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: ${encodeMimeHeader(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
  ];

  if (message.html) {
    const boundary = `----=_FitnessAI_${randomBytes(12).toString('hex')}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(message.text),
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(message.html),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return `${headers.join('\r\n')}\r\n\r\n${body}`;
  }

  headers.push('Content-Type: text/plain; charset=utf-8');
  headers.push('Content-Transfer-Encoding: base64');
  return `${headers.join('\r\n')}\r\n\r\n${wrapBase64(message.text)}\r\n`;
}

interface SmtpResponse {
  readonly code: number;
  readonly lines: readonly string[];
}

class SmtpLineReader {
  private socket: Socket | TLSSocket;
  private buffer = '';
  private readonly queued: SmtpResponse[] = [];
  private pendingLines: string[] = [];
  private waiter: { resolve: (res: SmtpResponse) => void; reject: (err: Error) => void } | undefined;
  private closedError: Error | undefined;

  private readonly onData = (chunk: Buffer | string) => {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue;
      const code = Number(match[1]);
      const sep = match[2];
      this.pendingLines.push(match[3] ?? '');
      if (sep === ' ') {
        const response: SmtpResponse = { code, lines: this.pendingLines };
        this.pendingLines = [];
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = undefined;
          w.resolve(response);
        } else {
          this.queued.push(response);
        }
      }
    }
  };

  private readonly onError = (err: Error) => this.fail(err);
  private readonly onClose = () => this.fail(new Error('SMTP connection closed unexpectedly'));

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    this.attach(socket);
  }

  private attach(socket: Socket | TLSSocket): void {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }

  replaceSocket(nextSocket: TLSSocket): void {
    this.detach();
    this.socket = nextSocket;
    this.buffer = '';
    this.pendingLines = [];
    this.attach(nextSocket);
  }

  private fail(err: Error): void {
    if (this.closedError) return;
    this.closedError = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.reject(err);
    }
  }

  nextResponse(): Promise<SmtpResponse> {
    if (this.queued.length > 0) return Promise.resolve(this.queued.shift()!);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  async command(line: string, expectedCodes: readonly number[]): Promise<SmtpResponse> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${line}\r\n`, 'utf8', err => (err ? reject(err) : resolve()));
    });
    const res = await this.nextResponse();
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP rejected command with code ${res.code}`);
    }
    return res;
  }

  async writeRaw(payload: string, expectedCodes: readonly number[]): Promise<SmtpResponse> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(payload, 'utf8', err => (err ? reject(err) : resolve()));
    });
    const res = await this.nextResponse();
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP rejected DATA with code ${res.code}`);
    }
    return res;
  }
}

interface ResolvedSmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user: string;
  readonly pass: string;
  readonly fromAddress: string;
  readonly fromHeader: string;
  readonly timeoutMs: number;
  readonly requireTls: boolean;
  readonly rejectUnauthorized: boolean;
  readonly ehloDomain: string;
}

function resolveConfig(config: SmtpMailerConfig): ResolvedSmtpConfig {
  const host = (config.host ?? process.env.FITNESS_SMTP_HOST ?? '').trim();
  if (!host || HEADER_BREAK.test(host)) {
    throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '未配置有效的 FITNESS_SMTP_HOST');
  }
  const secure = parseBool(config.secure ?? process.env.FITNESS_SMTP_SECURE, true);
  const port = parsePort(config.port ?? process.env.FITNESS_SMTP_PORT, secure ? 465 : 587);
  const user = (config.user ?? process.env.FITNESS_SMTP_USER ?? '').trim();
  const pass = config.pass ?? process.env.FITNESS_SMTP_PASS ?? '';
  const rawFrom = (config.from ?? process.env.FITNESS_SMTP_FROM ?? user).trim();
  if (!rawFrom) {
    throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '未配置发件人地址 FITNESS_SMTP_FROM');
  }
  const parsedFrom = parseAddressHeader(rawFrom);
  const fromHeader = parsedFrom.displayName
    ? `${encodeMimeHeader(parsedFrom.displayName)} <${parsedFrom.address}>`
    : parsedFrom.address;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 120_000) {
    throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', 'SMTP timeoutMs 无效');
  }
  const requireTls = config.requireTls ?? !isLoopbackHost(host);
  const rejectUnauthorized = config.rejectUnauthorized ?? true;
  const ehloDomain = config.ehloDomain ?? (parsedFrom.address.split('@')[1] || 'localhost');
  return Object.freeze({
    host,
    port,
    secure,
    user,
    pass,
    fromAddress: parsedFrom.address,
    fromHeader,
    timeoutMs,
    requireTls,
    rejectUnauthorized,
    ehloDomain,
  });
}

export class SmtpMailerPlugin extends Service implements FitnessMailer {
  static provide = 'fitnessMailer';

  private readonly config: ResolvedSmtpConfig;
  private readonly sockets = new Set<Socket | TLSSocket>();
  private closed = false;

  constructor(ctx: Context, config: SmtpMailerConfig = {}) {
    super(ctx, 'fitnessMailer');
    this.config = resolveConfig(config);
    ctx.effect(() => () => {
      this.closed = true;
      for (const socket of this.sockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      this.sockets.clear();
    });
  }

  async sendMail(message: MailMessage): Promise<void> {
    if (this.closed) throw new FitnessError('CANCELLED', '邮件发送插件已卸载');
    const mime = buildMimeMessage(this.config.fromHeader, this.config.fromAddress, message);
    const recipient = message.to.trim();

    let socket: Socket | TLSSocket | undefined;
    let reader: SmtpLineReader | undefined;
    let timer: NodeJS.Timeout | undefined;

    try {
      const connected = await this.connect();
      socket = connected;
      this.sockets.add(socket);

      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try { socket?.destroy(); } catch { /* ignore */ }
          reject(new Error('SMTP operation timed out'));
        }, this.config.timeoutMs);
      });

      const execute = async () => {
        reader = new SmtpLineReader(socket!);
        const greeting = await reader.nextResponse();
        if (greeting.code !== 220) throw new Error(`Unexpected SMTP greeting ${greeting.code}`);

        let ehlo = await reader.command(`EHLO ${this.config.ehloDomain}`, [250]);
        let capabilities = ehlo.lines.map(line => line.toUpperCase());

        if (!this.config.secure) {
          const supportsStartTls = capabilities.some(line => line === 'STARTTLS' || line.startsWith('STARTTLS '));
          if (supportsStartTls) {
            await reader.command('STARTTLS', [220]);
            const upgraded = await this.upgradeToTls(socket!);
            this.sockets.delete(socket!);
            socket = upgraded;
            this.sockets.add(socket);
            reader.replaceSocket(upgraded);
            ehlo = await reader.command(`EHLO ${this.config.ehloDomain}`, [250]);
            capabilities = ehlo.lines.map(line => line.toUpperCase());
          } else if (this.config.requireTls) {
            throw new Error('SMTP server does not support STARTTLS');
          }
        }

        if (this.config.user) {
          const authLine = capabilities.find(line => line.startsWith('AUTH ')) ?? '';
          const supportsLogin = authLine.includes('LOGIN');
          const supportsPlain = authLine.includes('PLAIN') || !supportsLogin;
          if (supportsPlain) {
            const token = Buffer.from(`\0${this.config.user}\0${this.config.pass}`, 'utf8').toString('base64');
            await reader.command(`AUTH PLAIN ${token}`, [235]);
          } else {
            await reader.command('AUTH LOGIN', [334]);
            await reader.command(Buffer.from(this.config.user, 'utf8').toString('base64'), [334]);
            await reader.command(Buffer.from(this.config.pass, 'utf8').toString('base64'), [235]);
          }
        }

        await reader.command(`MAIL FROM:<${this.config.fromAddress}>`, [250]);
        await reader.command(`RCPT TO:<${recipient}>`, [250, 251]);
        await reader.command('DATA', [354]);
        await reader.writeRaw(`${dotStuff(mime)}\r\n.\r\n`, [250]);
        await reader.command('QUIT', [221]).catch(() => { /* ignore quit close races */ });
      };

      await Promise.race([execute(), deadline]);
    } catch (error) {
      if (error instanceof FitnessError) throw error;
      throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '邮件服务暂时不可用，请稍后重试');
    } finally {
      if (timer) clearTimeout(timer);
      reader?.detach();
      if (socket) {
        this.sockets.delete(socket);
        try { socket.destroy(); } catch { /* ignore */ }
      }
    }
  }

  private connect(): Promise<Socket | TLSSocket> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      const socket: Socket | TLSSocket = this.config.secure
        ? tls.connect({
            host: this.config.host,
            port: this.config.port,
            servername: this.config.host,
            rejectUnauthorized: this.config.rejectUnauthorized,
          }, () => {
            clearTimeout(timer);
            socket.off('error', onError);
            resolve(socket);
          })
        : net.connect({ host: this.config.host, port: this.config.port }, () => {
            clearTimeout(timer);
            socket.off('error', onError);
            resolve(socket);
          });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('SMTP connect timed out'));
      }, this.config.timeoutMs);
      socket.once('error', onError);
    });
  }

  private upgradeToTls(rawSocket: Socket): Promise<TLSSocket> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      const tlsSocket = tls.connect({
        socket: rawSocket,
        servername: this.config.host,
        rejectUnauthorized: this.config.rejectUnauthorized,
      }, () => {
        tlsSocket.off('error', onError);
        resolve(tlsSocket);
      });
      tlsSocket.once('error', onError);
    });
  }
}
