-- HIKARI Selos independentes de perfil (H, ADMIN visual, HIKARI NEXUS)
-- Preserva integralmente "role" (permissões administrativas reais) e "isVerified" (histórico de verificação).

ALTER TABLE "profile"
  ADD COLUMN IF NOT EXISTS "badgeH" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "badgeAdmin" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "badgeNexus" boolean NOT NULL DEFAULT false;
