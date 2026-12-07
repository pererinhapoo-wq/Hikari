# Hikari Principal — Backfill Seguro de `profile` (CORE -> PROFILE)

Documentação operacional para transferência controlada e idempotente da tabela `"profile"` do Neon **CORE** (`DATABASE_URL`) para o Neon **PROFILE** (`DATABASE_URL_PROFILE`).

## Pré-requisitos

1. Migração `migrations/profile/0001_profile_base.sql` aplicada e validada no Neon **PROFILE**.
2. Secrets configurados no GitHub Actions (sem fallback entre si):
   - `DATABASE_URL` (Neon **CORE**)
   - `DATABASE_URL_PROFILE` (Neon **PROFILE**)
3. Janela controlada sem escrita concorrente no `"profile"` do CORE durante o `--apply`.

## Escopo de Dados

- **Colunas transferidas (21)**: `userId`, `nick`, `displayName`, `bio`, `favorites`, `avatarUrl`, `bannerUrl`, `accountType`, `allowFollowers`, `privacyLists`, `privacyFavorites`, `privacyHistory`, `privacyComments`, `privacyFollowers`, `isVerified`, `verifiedBlue`, `badgeH`, `badgeAdmin`, `badgeNexus`, `createdAt`, `updatedAt`.
- **Excluídos explicitamente**: `role`, `profile_report`, `user_favorite`, `user_custom_list`, `user_custom_list_item`, `user_anime_tracking`, `user_episode_progress`, `user_watched_episode` e `progress`.

## Comandos CLI

```bash
# 1. Auditoria somente leitura (padrão; zero escritas em CORE e PROFILE)
node scripts/backfill-profile.mjs --dry-run

# 2. Transferência transacional idempotente (com advisory lock e validação pré-commit)
node scripts/backfill-profile.mjs --apply
```

## Execução pelo GitHub Actions

1. Acesse **Actions** → **Backfill PROFILE Database (CORE -> PROFILE)** (`.github/workflows/backfill-profile-db.yml`).
2. Clique em **Run workflow**:
   - `mode`: escolha `dry-run` (auditoria prévia) ou `apply` (auditoria + transferência transacional).
   - `confirm_backfill`: digite exatamente `BACKFILL_PROFILE`.

## Garantias de Segurança

- Não sobrescreve registros divergentes já existentes no destino; aborta com `ROLLBACK` e relatório completo de divergências.
- Detecta IDs duplicados/ausentes, conflitos de `nick` (case-insensitive via `lower("nick")`) e divergências de contagem/campos antes do `COMMIT`.
- Redige credenciais e strings de conexão de todos os logs e erros.
