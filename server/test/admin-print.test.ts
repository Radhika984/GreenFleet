import { afterEach, describe, expect, it, vi } from 'vitest';
import { printAdminLink } from '../src/seed/admin.js';

/** CLAUDE.md §4: the admin set-password link goes to an interactive terminal only, never to logs or files. */
describe('printAdminLink (ADMIN_EMAIL)', () => {
  const link = { status: 'link' as const, url: 'http://localhost:5173/invite/secret-token-123', expiresAt: new Date('2030-03-20T00:00:00Z') };
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  afterEach(() => {
    vi.restoreAllMocks();
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });
  const capture = (isTTY: boolean) => {
    Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
    return out;
  };

  it('piped or redirected output (a file, a log collector): says a link exists, never prints it', () => {
    const out = capture(false);
    printAdminLink(link);
    expect(out.join('')).toContain('output is not a terminal');
    expect(out.join('')).toContain('npm run admin-link');
    expect(out.join('')).not.toContain('secret-token-123');
  });

  it('an interactive terminal: prints the link once, with its expiry', () => {
    const out = capture(true);
    printAdminLink(link);
    expect(out.join('')).toContain(link.url);
    expect(out.join('')).toContain('2030-03-20T00:00:00.000Z');
  });

  it('no link issued: prints nothing', () => {
    const out = capture(true);
    printAdminLink({ status: 'has-password' });
    expect(out).toEqual([]);
  });
});
