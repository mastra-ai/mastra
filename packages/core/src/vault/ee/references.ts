import type { VaultGrant } from './index';

const REFERENCE = /\{\{vault:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

type Reference = { grantId: string; field: string };

const find = (text: string): Reference[] =>
  [...text.matchAll(REFERENCE)].map(([, grantId, field]) => ({ grantId: grantId!, field: field! }));

const fill = (text: string, values: Record<string, string>, encode = (value: string) => value) =>
  text.replace(REFERENCE, (_match, _grantId, field: string) => encode(values[field]!));

function bodyType(headers: Headers) {
  const type = headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'application/json' || type.endsWith('+json')) return 'json';
  if (type === 'application/x-www-form-urlencoded') return 'form';
  return 'other';
}

/** A request whose headers or body hold `{{vault:<grantId>.<field>}}` references. */
export interface ReferencedRequest {
  /** Whether every reference may be filled in from `grant` and sits in a header that is sent upstream. */
  allowedBy(grant: VaultGrant, sendsHeader: (name: string) => boolean): boolean;
  /** Returns only the headers that held references. Throws, without the value, if a header would be invalid. */
  fill(values: Record<string, string>): { headers: Record<string, string>; body: ArrayBuffer | undefined };
}

/** Returns `undefined` when the request holds no references. */
export function findReferences(request: Request, body: ArrayBuffer | undefined): ReferencedRequest | undefined {
  const type = bodyType(request.headers);
  const text = body ? new TextDecoder().decode(body) : '';
  const form = type === 'form' ? [...new URLSearchParams(text)] : [];
  const bodyReferences = type === 'form' ? form.flat().flatMap(find) : find(text);
  const headers = [...request.headers].filter(([, value]) => find(value).length > 0);
  const url = request.url.replace(/%7b/gi, '{').replace(/%7d/gi, '}').replace(/%3a/gi, ':');
  // URLs end up in logs and browser history, so a reference there is refused, never filled in.
  const inUrl = find(url).length > 0;
  const references = [...bodyReferences, ...headers.flatMap(([, value]) => find(value))];
  if (!inUrl && references.length === 0) return undefined;

  return {
    allowedBy: ({ id, credential }, sendsHeader) =>
      !inUrl &&
      headers.every(([name]) => sendsHeader(name)) &&
      // Only these body types have a known way to escape the value.
      (bodyReferences.length === 0 || type !== 'other') &&
      credential.type === 'fields' &&
      references.every(r => r.grantId === id && credential.fields.includes(r.field)),
    fill: values => {
      // `__proto__` is a valid header name.
      const filled: Record<string, string> = Object.create(null);
      for (const [name, value] of headers) {
        const next = fill(value, values);
        try {
          new Headers([[name, next]]);
        } catch {
          throw new Error('Vault field cannot be used in a header');
        }
        filled[name] = next;
      }
      if (bodyReferences.length === 0) return { headers: filled, body };
      const next =
        type === 'form'
          ? new URLSearchParams(form.map(pair => pair.map(part => fill(part, values)))).toString()
          : fill(text, values, value => JSON.stringify(value).slice(1, -1));
      return { headers: filled, body: new TextEncoder().encode(next).buffer as ArrayBuffer };
    },
  };
}
