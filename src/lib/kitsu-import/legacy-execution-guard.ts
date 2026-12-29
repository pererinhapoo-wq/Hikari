export function assertLegacyRealExecutionDisabled(command: string, execute: boolean): void {
  if (!execute) return;

  throw new Error(
    `Execução real bloqueada: o caminho legado "${command}" foi desativado por segurança. Use somente o importador offline de quatro bancos após a auditoria e autorização específicas.`,
  );
}
