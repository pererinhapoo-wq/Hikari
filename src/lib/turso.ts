export class TursoError extends Error {
  public readonly code?: string;
  public readonly detailCode?: string;
  public readonly statusCode?: number;

  constructor(message: string, code?: string, statusCode?: number, detailCode?: string) {
    super(message);
    this.name = 'TursoError';
    this.code = code;
    this.statusCode = statusCode;
    this.detailCode = detailCode;
  }
}
