export type ImportErrorCode =
  | 'invalid_url'
  | 'blocked_url'
  | 'fetch_failed'
  | 'too_large'
  | 'no_recipe'
  | 'unsupported_type'
  | 'model_failed'
  | 'invalid_model_response';

export class ImportError extends Error {
  code: ImportErrorCode;

  constructor(code: ImportErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ImportError';
    this.code = code;
  }
}
