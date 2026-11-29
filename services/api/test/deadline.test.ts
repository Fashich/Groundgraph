import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { installRequestDeadline, isDatabaseUnavailable } from '../src/deadline';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function app(deadlineMs: number) {
  const a = Fastify({ logger: false });
  installRequestDeadline(a, deadlineMs);
  a.get('/slow', async () => {
    await sleep(300);
    return { ok: true };
  });
  a.get('/fast', async () => ({ ok: true }));
  await a.ready();
  return a;
}

describe('request deadline', () => {
  it('answers 503 server_busy with Retry-After when a handler outlives the deadline', async () => {
    const a = await app(50);
    const r = await a.inject({ url: '/slow' });
    expect(r.statusCode).toBe(503);
    expect(r.headers['retry-after']).toBe('30');
    expect(r.json()).toMatchObject({ error: { code: 'server_busy' } });
    await sleep(350); // the late handler finishing must not crash anything
    await a.close();
  });

  it('leaves fast requests, WebSocket upgrades and a disabled deadline alone', async () => {
    const a = await app(50);
    expect((await a.inject({ url: '/fast' })).statusCode).toBe(200);
    expect((await a.inject({ url: '/slow', headers: { upgrade: 'websocket', connection: 'upgrade' } })).statusCode).toBe(200);
    await a.close();
    const off = await app(0);
    expect((await off.inject({ url: '/slow' })).statusCode).toBe(200);
    await off.close();
  });
});

describe('isDatabaseUnavailable', () => {
  it('recognises connection failures, not query errors', () => {
    expect(isDatabaseUnavailable({ code: 'CONNECT_TIMEOUT', message: 'write CONNECT_TIMEOUT postgres:5432' })).toBe(true);
    expect(isDatabaseUnavailable({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isDatabaseUnavailable({ code: '57P03', message: 'the database system is starting up' })).toBe(true);
    expect(isDatabaseUnavailable({ message: 'write CONNECT_TIMEOUT postgres:5432' })).toBe(true);
    expect(isDatabaseUnavailable({ code: '23505', message: 'duplicate key value violates unique constraint' })).toBe(false);
    expect(isDatabaseUnavailable({ code: '42P01', message: 'relation "x" does not exist' })).toBe(false);
    expect(isDatabaseUnavailable(null)).toBe(false);
  });
});
