import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import test from 'node:test';
import { FitnessError } from '../src/contracts.ts';
import { createRuntime } from '../src/runtime.ts';
import {
  buildMimeMessage,
  dotStuff,
  encodeMimeHeader,
  isSmtpConfigured,
  parseAddressHeader,
  SmtpMailerPlugin,
} from '../src/plugins/smtp-mailer.ts';

const hasCode = (code: string) => (error: unknown) => error instanceof FitnessError && error.code === code;

interface CapturedSession {
  readonly commands: string[];
  data: string;
}

async function startMockSmtp(options: {
  readonly authMechanism?: 'PLAIN' | 'LOGIN';
  readonly rejectAuth?: boolean;
} = {}) {
  const sessions: CapturedSession[] = [];
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
    const session: CapturedSession = { commands: [], data: '' };
    sessions.push(session);
    let buffer = '';
    let inData = false;
    let authLoginStep = 0;

    socket.write('220 mock.smtp.local ESMTP Ready\r\n');

    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) break;
          session.data = buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        session.commands.push(line);

        if (authLoginStep === 1) {
          authLoginStep = 2;
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authLoginStep === 2) {
          authLoginStep = 0;
          if (options.rejectAuth) {
            socket.write('535 5.7.8 Authentication credentials invalid\r\n');
          } else {
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ')) {
          const mech = options.authMechanism ?? 'PLAIN';
          socket.write(`250-mock.smtp.local\r\n250-SIZE 10485760\r\n250 AUTH ${mech}\r\n`);
        } else if (upper.startsWith('AUTH PLAIN ')) {
          if (options.rejectAuth) {
            socket.write('535 5.7.8 Authentication credentials invalid\r\n');
          } else {
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
        } else if (upper === 'AUTH LOGIN') {
          authLoginStep = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          socket.write('250 2.1.0 Originator OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          socket.write('250 2.1.5 Recipient OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 Start mail input; end with <CRLF>.<CRLF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('500 Unrecognized command\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    sessions,
    close: () => new Promise<void>(resolve => {
      for (const s of activeSockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

test('SMTP helpers encode UTF-8 MIME headers, dot-stuff bodies, and reject header injection', () => {
  assert.equal(isSmtpConfigured({}), false);
  assert.equal(isSmtpConfigured({ FITNESS_SMTP_HOST: '   ' }), false);
  assert.equal(isSmtpConfigured({ FITNESS_SMTP_HOST: 'smtp.example.com' }), true);

  assert.equal(encodeMimeHeader('Plain Subject'), 'Plain Subject');
  const encoded = encodeMimeHeader('【体适能管家】注册验证码');
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  const decoded = Buffer.from(encoded.slice(10, -2), 'base64').toString('utf8');
  assert.equal(decoded, '【体适能管家】注册验证码');

  assert.deepEqual(parseAddressHeader('noreply@example.com'), { address: 'noreply@example.com' });
  assert.deepEqual(parseAddressHeader('体适能管家 <noreply@example.com>'), {
    address: 'noreply@example.com',
    displayName: '体适能管家',
  });
  assert.throws(() => parseAddressHeader('a@b.com\r\nBcc: evil@x.com'), hasCode('AUTH_EMAIL_UNAVAILABLE'));
  assert.throws(() => encodeMimeHeader('bad\r\nheader'), hasCode('INVALID_ARGUMENTS'));

  assert.equal(dotStuff('.first\nnormal\n.second'), '..first\r\nnormal\r\n..second');

  const mime = buildMimeMessage('=?UTF-8?B?5L2T6YCC6IO9?= <noreply@example.com>', 'noreply@example.com', {
    to: 'user@example.com',
    subject: '验证码',
    text: '您的验证码是 123456',
    html: '<p>您的验证码是 <b>123456</b></p>',
  });
  assert.match(mime, /Content-Type: multipart\/alternative/);
  assert.match(mime, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(mime, /Content-Type: text\/html; charset=utf-8/);
});

test('SmtpMailerPlugin delivers UTF-8 multipart mail via AUTH PLAIN and AUTH LOGIN against a local SMTP server', async () => {
  // 1. AUTH PLAIN flow
  const plainServer = await startMockSmtp({ authMechanism: 'PLAIN' });
  const ctx1 = createRuntime();
  try {
    await ctx1.plugin(SmtpMailerPlugin, {
      host: '127.0.0.1',
      port: plainServer.port,
      secure: false,
      user: 'sender@example.com',
      pass: 'test-smtp-pass',
      from: '体适能管家 <sender@example.com>',
      timeoutMs: 5_000,
    }).await();

    await ctx1.fitnessMailer.sendMail({
      to: 'student@hfut.edu.cn',
      subject: '【体适能管家】注册邮箱验证码',
      text: '验证码：654321\n.测试点填充',
      html: '<p>验证码：<strong>654321</strong></p>',
    });

    assert.equal(plainServer.sessions.length, 1);
    const session = plainServer.sessions[0]!;
    assert.ok(session.commands[0]!.startsWith('EHLO '));
    const expectedPlainToken = Buffer.from('\0sender@example.com\0test-smtp-pass', 'utf8').toString('base64');
    assert.equal(session.commands[1], `AUTH PLAIN ${expectedPlainToken}`);
    assert.equal(session.commands[2], 'MAIL FROM:<sender@example.com>');
    assert.equal(session.commands[3], 'RCPT TO:<student@hfut.edu.cn>');
    assert.equal(session.commands[4], 'DATA');
    assert.ok(session.commands.includes('QUIT'));
    assert.match(session.data, /Subject: =\?UTF-8\?B\?/);
    assert.match(session.data, /To: student@hfut\.edu\.cn/);
    assert.match(session.data, /multipart\/alternative/);
    // Decode base64 text/plain body and confirm Chinese text survived intact
    assert.ok(session.data.includes(Buffer.from('验证码：654321\n.测试点填充', 'utf8').toString('base64').slice(0, 24)));
  } finally {
    await ctx1.fiber.dispose();
    await plainServer.close();
  }

  // 2. AUTH LOGIN fallback + auth rejection handling
  const loginServer = await startMockSmtp({ authMechanism: 'LOGIN' });
  const ctx2 = createRuntime();
  try {
    await ctx2.plugin(SmtpMailerPlugin, {
      host: '127.0.0.1',
      port: loginServer.port,
      secure: false,
      user: 'login-user@example.com',
      pass: 'login-secret',
      from: 'login-user@example.com',
      timeoutMs: 5_000,
    }).await();
    await ctx2.fitnessMailer.sendMail({
      to: 'recipient@example.com',
      subject: 'Hello',
      text: 'Test body',
    });
    const session = loginServer.sessions[0]!;
    assert.equal(session.commands[1], 'AUTH LOGIN');
    assert.equal(session.commands[2], Buffer.from('login-user@example.com', 'utf8').toString('base64'));
    assert.equal(session.commands[3], Buffer.from('login-secret', 'utf8').toString('base64'));
  } finally {
    await ctx2.fiber.dispose();
    await loginServer.close();
  }

  // 3. Rejected SMTP auth maps cleanly to AUTH_EMAIL_UNAVAILABLE without leaking password
  const badAuthServer = await startMockSmtp({ authMechanism: 'PLAIN', rejectAuth: true });
  const ctx3 = createRuntime();
  try {
    await ctx3.plugin(SmtpMailerPlugin, {
      host: '127.0.0.1',
      port: badAuthServer.port,
      secure: false,
      user: 'user@example.com',
      pass: 'super-secret-password-do-not-leak',
      from: 'user@example.com',
      timeoutMs: 5_000,
    }).await();
    await assert.rejects(
      ctx3.fitnessMailer.sendMail({ to: 'a@b.com', subject: 'x', text: 'y' }),
      error => error instanceof FitnessError
        && error.code === 'AUTH_EMAIL_UNAVAILABLE'
        && !error.message.includes('super-secret-password-do-not-leak'),
    );
  } finally {
    await ctx3.fiber.dispose();
    await badAuthServer.close();
  }
});
