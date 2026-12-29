declare module "sql.js/dist/sql-wasm-inline.js" {
  interface SqlJsDatabase {
    exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
    close(): void;
  }

  interface SqlJsModule {
    Database: new (data?: Uint8Array) => SqlJsDatabase;
  }

  export default function initSqlJs(): Promise<SqlJsModule>;
}
