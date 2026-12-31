export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiResponseShape {
  kind: 'array' | 'record' | 'object-property' | 'single' | 'unknown';
  listProperty?: string;
  paginationProperty?: string;
}

export interface ApiCommandExample {
  description: string;
  command: string;
  /** Printed as a comment above the command in `--help`, for restrictions users must see. */
  note?: string;
}

export type ApiRoutePlacement = 'api-prefix' | 'origin';

export interface ApiCommandDescriptor {
  key: string;
  name: string;
  description: string;
  method: HttpMethod;
  path: string;
  positionals: string[];
  acceptsInput: boolean;
  inputRequired: boolean;
  list: boolean;
  responseShape: ApiResponseShape;
  queryParams: string[];
  bodyParams: string[];
  routePlacement?: ApiRoutePlacement;
  defaultTimeoutMs?: number;
  examples?: ApiCommandExample[];
  verbose?: Pick<ApiCommandDescriptor, 'path' | 'responseShape' | 'queryParams' | 'bodyParams'>;
}

export type ApiCommandInputMode = 'none' | 'optional' | 'required';

export interface ApiCommandActionOptions {
  description: string;
  input?: ApiCommandInputMode;
  list?: boolean;
  positionals?: string[];
  pathParamsFromInput?: string[];
  routePlacement?: ApiRoutePlacement;
  defaultTimeoutMs?: number;
  examples?: ApiCommandExample[];
  verboseRouteKey?: string;
}
