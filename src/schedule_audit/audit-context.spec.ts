import * as jwt from 'jsonwebtoken';

import { decodeActor } from './audit-context';

describe('decodeActor', () => {
  const SECRET = 'test-secret';
  const original = process.env.SECRET_KEY_TOKEN;

  beforeEach(() => {
    process.env.SECRET_KEY_TOKEN = SECRET;
  });

  afterAll(() => {
    if (original === undefined) delete process.env.SECRET_KEY_TOKEN;
    else process.env.SECRET_KEY_TOKEN = original;
  });

  const sign = (payload: object, secret = SECRET) => jwt.sign(payload, secret, { algorithm: 'HS256' });

  it('extrae employee_number y nombre completo de un JWT valido', () => {
    const token = sign({ employee_number: 1001, name: 'Ana', last_name: 'Perez' });
    expect(decodeActor(`Bearer ${token}`)).toEqual({ employee_number: '1001', name: 'Ana Perez' });
  });

  it('usa el employee_number como nombre si el token no trae nombre', () => {
    const token = sign({ employee_number: '1002' });
    expect(decodeActor(`Bearer ${token}`)).toEqual({ employee_number: '1002', name: '1002' });
  });

  it('devuelve null sin header, con esquema distinto o token roto', () => {
    expect(decodeActor(undefined)).toBeNull();
    expect(decodeActor('')).toBeNull();
    expect(decodeActor('Basic abc')).toBeNull();
    expect(decodeActor('Bearer not-a-jwt')).toBeNull();
  });

  it('devuelve null si la firma no coincide (no confia en tokens falsificados)', () => {
    const forged = sign({ employee_number: '1' }, 'otro-secreto');
    expect(decodeActor(`Bearer ${forged}`)).toBeNull();
  });

  it('devuelve null si el token no trae employee_number', () => {
    expect(decodeActor(`Bearer ${sign({ name: 'Sin Numero' })}`)).toBeNull();
  });

  it('devuelve null si SECRET_KEY_TOKEN no esta configurado', () => {
    const token = sign({ employee_number: '1' });
    delete process.env.SECRET_KEY_TOKEN;
    expect(decodeActor(`Bearer ${token}`)).toBeNull();
  });
});
