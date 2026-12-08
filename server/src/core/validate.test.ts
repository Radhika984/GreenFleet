import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { errorHandler } from './http.js';
import { createMemoryLogger } from './log.js';
import { findOperatorKey, validate } from './validate.js';

function app() {
  const a = express();
  a.use(express.json());
  a.post(
    '/things/:id',
    validate({
      body: z.strictObject({ name: z.string().min(1).max(10), n: z.number().int().optional() }),
      params: z.strictObject({ id: z.string().regex(/^EV-\d{2}$/) }),
    }),
    (_req, res) => {
      res.json(res.locals.valid);
    },
  );
  a.use(errorHandler(createMemoryLogger()));
  return a;
}

describe('validate', () => {
  it('passes parsed values through', async () => {
    const res = await request(app()).post('/things/EV-07').send({ name: 'van' });
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ name: 'van' });
    expect(res.body.params).toEqual({ id: 'EV-07' });
  });

  it('rejects unknown fields and bad values with VALIDATION and field messages', async () => {
    const res = await request(app()).post('/things/EV-07').send({ name: '', extra: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
    expect(Object.keys(res.body.error.fields)).toEqual(expect.arrayContaining(['name']));
  });

  it('rejects bad params', async () => {
    const res = await request(app()).post('/things/nope').send({ name: 'van' });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toHaveProperty('id');
  });

  it('rejects MongoDB operator keys anywhere in the input', async () => {
    const res = await request(app()).post('/things/EV-07').send({ name: { $gt: '' } });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual({ $gt: 'not allowed' });
    expect(findOperatorKey({ a: [{ 'b.c': 1 }] })).toBe('b.c');
    expect(findOperatorKey({ a: [{ b: 1 }] })).toBeNull();
  });
});
